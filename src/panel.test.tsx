import { afterEach, assert, test } from 'orca/testing'
import { renderPanel, syncPanelInputState, type RenderDocument } from './panel/render.ts'
import { PANEL_SCENARIOS, SCENARIO_NOW } from './panel/scenarios.ts'
import {
  createPanelController,
  NEW_AGENT,
  type PanelBridge,
  type PanelController,
  type PluginRequestMap
} from './panel/state.ts'
import type { Overview } from './protocol.ts'

// 轻量假 DOM：零依赖验证真实渲染结构、交互事件、文本转义和表单清空。
class FakeElement {
  readonly tagName: string
  readonly children: FakeElement[] = []
  readonly attributes = new Map<string, string>()
  readonly listeners = new Map<string, Array<(e: unknown) => void>>()
  parentNode: FakeElement | null = null
  private _textContent = ''
  value = ''
  type = ''
  placeholder = ''
  disabled = false
  title = ''

  constructor(tag: string) {
    this.tagName = tag.toUpperCase()
  }

  get className(): string {
    return this.attributes.get('class') ?? ''
  }

  set className(val: string) {
    this.attributes.set('class', val)
  }

  get firstChild(): FakeElement | null {
    return this.children[0] ?? null
  }

  get textContent(): string {
    if (this.children.length === 0) return this._textContent
    return this._textContent + this.children.map((c) => c.textContent).join('')
  }

  set textContent(val: string) {
    this.children.length = 0
    this._textContent = val
  }

  get innerHTML(): never {
    throw new Error('innerHTML must never be accessed')
  }

  set innerHTML(_val: string) {
    throw new Error('innerHTML must never be assigned')
  }

  appendChild<T extends FakeElement>(child: T): T {
    child.parentNode = this
    this.children.push(child)
    return child
  }

  removeChild<T extends FakeElement>(child: T): T {
    const idx = this.children.indexOf(child)
    if (idx >= 0) {
      this.children.splice(idx, 1)
      child.parentNode = null
    }
    return child
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value)
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null
  }

  addEventListener(event: string, fn: (e: unknown) => void): void {
    const list = this.listeners.get(event) ?? []
    list.push(fn)
    this.listeners.set(event, list)
  }

  dispatch(event: string, payload: Record<string, unknown> = {}): void {
    if (this.disabled && (event === 'click' || event === 'change' || event === 'input')) return
    for (const fn of this.listeners.get(event) ?? []) {
      fn({ target: this, ...payload })
    }
  }

  findAll(predicate: (el: FakeElement) => boolean): FakeElement[] {
    const found: FakeElement[] = []
    const walk = (node: FakeElement) => {
      if (predicate(node)) found.push(node)
      for (const child of node.children) walk(child)
    }
    walk(this)
    return found
  }

  find(predicate: (el: FakeElement) => boolean): FakeElement | null {
    return this.findAll(predicate)[0] ?? null
  }

  querySelector(selector: string): FakeElement | null {
    const match = /^\[([^=]+)="([^"]+)"\]$/.exec(selector)
    if (!match) return null
    const [, attr, val] = match
    return this.find((n) => n.getAttribute(attr) === val)
  }

  querySelectorAll(selector: string): FakeElement[] {
    const match = /^\[([^=\]]+)\]$/.exec(selector)
    if (!match) return []
    const [, attr] = match
    return this.findAll((n) => n.getAttribute(attr) !== null)
  }
}

function createFakeDoc(): RenderDocument {
  return {
    createElement(tag: string) {
      return new FakeElement(tag) as unknown as HTMLElement
    },
    createElementNS(_ns: string, tag: string) {
      return new FakeElement(tag) as unknown as Element
    }
  }
}

type RequestHandlers = {
  [K in keyof PluginRequestMap]?:
    | PluginRequestMap[K]['output']
    | ((input: PluginRequestMap[K]['input']) => PluginRequestMap[K]['output'] | Promise<PluginRequestMap[K]['output']>)
}

interface MountedPanel {
  root: FakeElement
  controller: PanelController
  postChanged(runs?: number): Promise<void>
  flush(): Promise<void>
  unmount(): void
}

let active: MountedPanel | undefined
afterEach(() => {
  active?.unmount()
  active = undefined
})

async function flushMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

async function mountPanel(handlers: RequestHandlers): Promise<MountedPanel> {
  const listeners = new Set<(payload: { runs: number }) => void>()
  const bridge: PanelBridge = {
    async request(name, input) {
      const handler = handlers[name]
      if (handler === undefined) throw new Error(`unexpected request: ${String(name)}`)
      if (typeof handler === 'function') {
        return await (handler as (arg: unknown) => unknown)(input) as never
      }
      return handler as never
    },
    on(_event, handler) {
      listeners.add(handler)
      return { dispose: () => listeners.delete(handler) }
    }
  }
  const doc = createFakeDoc()
  const root = new FakeElement('div')
  const controller = createPanelController(bridge, (reason) => {
    if (reason === 'input') {
      syncPanelInputState(root as unknown as Element, controller.state)
      return
    }
    renderPanel(doc, root as unknown as HTMLElement, controller, { now: () => SCENARIO_NOW })
  })
  renderPanel(doc, root as unknown as HTMLElement, controller, { now: () => SCENARIO_NOW })
  await controller.start()
  const mounted: MountedPanel = {
    root,
    controller,
    async postChanged(runs = 0) {
      for (const fn of listeners) fn({ runs })
      await flushMicrotasks()
    },
    flush: flushMicrotasks,
    unmount() {
      controller.dispose()
    }
  }
  active = mounted
  return mounted
}

const space = (id: string, name: string) => ({
  id,
  name,
  slug: id,
  serverUrl: 'https://multica.example.test',
  enabled: true,
  daemon: { state: 'online' as const }
})

const base: Overview = {
  orca: { ok: true, bots: [{ id: 'b1', name: '开发 bot', paused: false }] },
  workspaces: [space('w1', '甲'), space('w2', '乙')],
  available: [],
  bindings: [],
  runs: []
}

test('首次使用只呈现聚焦登录页，不出现三个空分区；手动登录提交后立即清空凭证', async () => {
  const logins: unknown[] = []
  let view: Overview = { ...base, workspaces: [] }
  const panel = await mountPanel({
    overview: () => view,
    login: (input) => {
      logins.push(input)
      view = { ...view, available: [{ id: 'w1', name: '甲工作区', slug: 'jia', serverUrl: 'https://multica.example.test' }] }
      return { ok: true, value: 1 }
    }
  })

  // 未登录时不应该出现空的工作区列表、Agent 与 Bot 或正在运行分区
  assert.equal(panel.root.find((n) => n.tagName === 'H2'), null)
  assert.ok(panel.root.find((n) => n.getAttribute('data-action') === 'login-local'))

  // 展开手动填写
  const manualToggle = panel.root.find((n) => n.getAttribute('data-action') === 'toggle-manual')!
  manualToggle.dispatch('click')

  const urlInput = panel.root.find((n) => n.getAttribute('aria-label') === '服务器地址')!
  const tokenInput = panel.root.find((n) => n.getAttribute('aria-label') === '访问凭证')!
  const submitBtn = panel.root.find((n) => n.getAttribute('data-action') === 'login-manual')!
  assert.equal(submitBtn.disabled, true)

  urlInput.value = 'https://multica.example.test'
  urlInput.dispatch('input')
  tokenInput.value = 'secret-token-123'
  tokenInput.dispatch('input')
  assert.equal(submitBtn.disabled, false)

  submitBtn.dispatch('click')
  await panel.flush()

  assert.deepEqual(logins, [{ serverUrl: 'https://multica.example.test', token: 'secret-token-123' }])
  assert.equal(panel.controller.state.token, '')
  assert.ok(panel.root.textContent.includes('甲工作区'))
})

test('任务有变化时面板跟着实时更新', async () => {
  let view = base
  const panel = await mountPanel({ overview: () => view })
  assert.ok(panel.root.textContent.includes('没有正在跑的任务'))

  view = {
    ...base,
    runs: [
      {
        taskId: 't1',
        issueKey: 'FAKE-1',
        agentName: '写代码',
        botName: '开发 bot',
        workspaceName: '甲',
        step: '在等 2 个 agent',
        startedAt: SCENARIO_NOW - 120_000
      }
    ]
  }
  await panel.postChanged(1)

  const runRow = panel.root.find((n) => n.getAttribute('data-run-id') === 't1')
  assert.ok(runRow)
  assert.ok(runRow!.textContent.includes('FAKE-1'))
  assert.ok(runRow!.textContent.includes('在等 2 个 agent'))
  assert.ok(runRow!.textContent.includes('2 分钟前'))
})

test('后台没有回答时显示错误，点击重试可恢复', async () => {
  let ok = false
  const panel = await mountPanel({
    overview: () => {
      if (!ok) throw new Error('boom')
      return base
    }
  })

  const alert = panel.root.find((n) => n.getAttribute('role') === 'alert')
  assert.ok(alert)
  assert.ok(alert!.textContent.includes('boom'))

  ok = true
  const retry = panel.root.find((n) => n.getAttribute('data-action') === 'retry')!
  retry.dispatch('click')
  await panel.flush()

  assert.equal(panel.root.find((n) => n.getAttribute('role') === 'alert'), null)
  assert.ok(panel.root.textContent.includes('工作区'))
})

test('登录后列出工作区，一个个连接；连接失败时显示原因且可关闭', async () => {
  let view: Overview = { ...base, workspaces: [] }
  const connected: string[] = []
  const panel = await mountPanel({
    overview: () => view,
    login: () => {
      view = {
        ...view,
        available: [
          { id: 'w1', name: '甲', slug: 'w1', serverUrl: 'https://multica.example.test' },
          { id: 'w2', name: '乙', slug: 'w2', serverUrl: 'https://multica.example.test' }
        ]
      }
      return { ok: true, value: 2 }
    },
    'workspace.connect': ({ workspaceId }) => {
      connected.push(workspaceId)
      return { ok: false, error: '连不上 Multica 服务器' }
    }
  })

  panel.root.find((n) => n.getAttribute('data-action') === 'login-local')!.dispatch('click')
  await panel.flush()

  const connectButtons = panel.root.findAll((n) => n.getAttribute('data-action') === 'workspace-connect')
  assert.equal(connectButtons.length, 2)
  connectButtons[1].dispatch('click')
  await panel.flush()

  assert.deepEqual(connected, ['w2'])
  const alert = panel.root.find((n) => n.getAttribute('role') === 'alert')
  assert.ok(alert)
  assert.ok(alert!.textContent.includes('连不上 Multica 服务器'))

  const dismiss = alert!.find((n) => n.getAttribute('aria-label') === '关闭提示')!
  dismiss.dispatch('click')
  assert.equal(panel.root.find((n) => n.getAttribute('role') === 'alert'), null)
})

test('添加对应关系：先选工作区，再选已有或新建 agent，最后选 bot', async () => {
  const added: unknown[] = []
  const asked: string[] = []
  const panel = await mountPanel({
    overview: base,
    agents: ({ workspaceId }) => {
      asked.push(workspaceId)
      return { ok: true, value: workspaceId === 'w2' ? [{ id: 'a2', name: '查资料' }] : [] }
    },
    'binding.add': (input) => {
      added.push(input)
      return { ok: true, value: null }
    }
  })

  // 还没选工作区时，不显示 Multica Agent 下拉框
  assert.equal(panel.root.find((n) => n.tagName === 'SELECT' && n.getAttribute('aria-label') === 'Multica Agent'), null)

  // 选已有 agent
  const wsSelect = panel.root.find((n) => n.tagName === 'SELECT' && n.getAttribute('aria-label') === '工作区')!
  wsSelect.value = 'w2'
  wsSelect.dispatch('change')
  await panel.flush()

  const agentSelect = panel.root.find((n) => n.tagName === 'SELECT' && n.getAttribute('aria-label') === 'Multica Agent')!
  agentSelect.value = 'a2'
  agentSelect.dispatch('change')

  // 还没选 bot 时添加按钮禁用
  assert.equal(panel.root.find((n) => n.getAttribute('data-action') === 'binding-add')!.disabled, true)

  const botSelect = panel.root.find((n) => n.tagName === 'SELECT' && n.getAttribute('aria-label') === 'Orca Bot')!
  botSelect.value = 'b1'
  botSelect.dispatch('change')

  const addBtn = panel.root.find((n) => n.getAttribute('data-action') === 'binding-add')!
  assert.equal(addBtn.disabled, false)
  addBtn.dispatch('click')
  await panel.flush()

  // 再次展开表单（addBinding 成功后自动收起），测试没有已有 agent 时自动切到新建
  panel.controller.toggleAdd(true)
  const wsSelect2 = panel.root.find((n) => n.tagName === 'SELECT' && n.getAttribute('aria-label') === '工作区')!
  wsSelect2.value = 'w1'
  wsSelect2.dispatch('change')
  await panel.flush()

  assert.equal(panel.controller.state.agent, NEW_AGENT)
  const nameInput = panel.root.find((n) => n.tagName === 'INPUT' && n.getAttribute('aria-label') === '新 Agent 名称')!
  nameInput.value = '写代码'
  nameInput.dispatch('input')

  const botSelect2 = panel.root.find((n) => n.tagName === 'SELECT' && n.getAttribute('aria-label') === 'Orca Bot')!
  botSelect2.value = 'b1'
  botSelect2.dispatch('change')

  panel.root.find((n) => n.getAttribute('data-action') === 'binding-add')!.dispatch('click')
  await panel.flush()

  assert.deepEqual(asked, ['w2', 'w1'])
  assert.deepEqual(added, [
    { workspaceId: 'w2', agent: { id: 'a2' }, botId: 'b1' },
    { workspaceId: 'w1', agent: { name: '写代码' }, botId: 'b1' }
  ])
})

test('开关和删除对应关系会调用后台接口并刷新状态', async () => {
  const toggled: Array<{ workspaceId: string; agentId: string; enabled: boolean }> = []
  const removed: string[] = []
  let view: Overview = {
    ...base,
    bindings: [
      {
        agentId: 'a1',
        agentName: '写代码',
        workspaceId: 'w1',
        workspaceName: '甲',
        botName: '开发 bot',
        enabled: true,
        problem: null
      }
    ]
  }
  const panel = await mountPanel({
    overview: () => view,
    'binding.enable': (input) => {
      toggled.push(input)
      view = { ...view, bindings: view.bindings.map((b) => (b.agentId === input.agentId ? { ...b, enabled: input.enabled } : b)) }
      return { ok: true, value: null }
    },
    'binding.remove': ({ agentId }) => {
      removed.push(agentId)
      view = { ...view, bindings: view.bindings.filter((b) => b.agentId !== agentId) }
      return { ok: true, value: null }
    }
  })

  const toggle = panel.root.find((n) => n.getAttribute('data-action') === 'binding-toggle')!
  assert.equal(toggle.getAttribute('aria-checked'), 'true')
  toggle.dispatch('click')
  await panel.flush()

  assert.deepEqual(toggled, [{ workspaceId: 'w1', agentId: 'a1', enabled: false }])
  assert.equal(panel.root.find((n) => n.getAttribute('data-action') === 'binding-toggle')!.getAttribute('aria-checked'), 'false')

  panel.root.find((n) => n.getAttribute('data-action') === 'binding-remove')!.dispatch('click')
  await panel.flush()
  assert.deepEqual(removed, ['a1'])
  assert.equal(panel.root.find((n) => n.getAttribute('data-binding-id') === 'a1'), null)
})

test('外部文本只作纯文本写入，绝不解析 HTML，且所有预设场景均可正常渲染', async () => {
  const xss = '<img src=x onerror=alert(1)>'
  const panel = await mountPanel({
    overview: {
      orca: { ok: false, error: xss },
      workspaces: [{ ...space('w1', xss), daemon: { state: 'offline', error: xss } }],
      available: [],
      bindings: [
        {
          agentId: 'a1',
          agentName: xss,
          workspaceId: 'w1',
          workspaceName: xss,
          botName: xss,
          enabled: true,
          problem: xss
        }
      ],
      runs: []
    }
  })

  // 确认没有创建任何 <img> 节点，恶意字符串被原样当成文本内容
  assert.equal(panel.root.find((n) => n.tagName === 'IMG'), null)
  assert.ok(panel.root.textContent.includes(xss))

  // 验证每个预设场景都能无异常渲染
  const doc = createFakeDoc()
  for (const scenario of Object.values(PANEL_SCENARIOS)) {
    const root = new FakeElement('div')
    const ctrl = createPanelController(
      {
        request: async () => {
          throw new Error('not called')
        },
        on: () => ({ dispose() {} })
      },
      () => {},
      { overview: scenario.overview, ...scenario.ui }
    )
    renderPanel(doc, root as unknown as HTMLElement, ctrl, { now: () => SCENARIO_NOW })
    assert.ok(root.children.length > 0, `scenario ${scenario.id} should render content`)
  }
})
