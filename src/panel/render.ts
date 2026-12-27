// 面板 DOM 渲染：所有外部文本严格通过 textContent 写入，绝不使用 innerHTML。
import type { BindingView, Overview, RunView, WorkspaceView } from '../protocol.ts'
import { createIcon, type IconDocument, type IconName } from './icons.ts'
import {
  bindingProblemTone,
  connectionStatus,
  formatHost,
  formatRelativeTime,
  isAddBindingReady,
  isFirstUse,
  isManualLoginReady,
  NEW_AGENT,
  onlineWorkspaces,
  sites,
  workspaceLabel,
  type PanelController,
  type PanelState
} from './state.ts'

export interface RenderDocument extends IconDocument {
  createElement(tag: string): HTMLElement
}

export interface RenderOptions {
  now?: () => number
}

function clearNode(node: Element): void {
  while (node.firstChild) {
    node.removeChild(node.firstChild)
  }
}

function el<K extends keyof HTMLElementTagNameMap>(
  doc: RenderDocument,
  tag: K,
  className?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag) as HTMLElementTagNameMap[K]
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function makeButton(
  doc: RenderDocument,
  opts: {
    label: string
    className: string
    icon?: IconName
    disabled?: boolean
    title?: string
    ariaLabel?: string
    action?: string
    onClick: () => void
  }
): HTMLButtonElement {
  const btn = el(doc, 'button', opts.className)
  btn.type = 'button'
  if (opts.disabled) btn.disabled = true
  if (opts.title) btn.title = opts.title
  if (opts.ariaLabel) btn.setAttribute('aria-label', opts.ariaLabel)
  if (opts.action) btn.setAttribute('data-action', opts.action)
  if (opts.icon) btn.appendChild(createIcon(doc, opts.icon, 14))
  if (opts.label) btn.appendChild(el(doc, 'span', '', opts.label))
  btn.addEventListener('click', opts.onClick)
  return btn
}

function makeIconButton(
  doc: RenderDocument,
  opts: {
    icon: IconName
    ariaLabel: string
    title?: string
    className?: string
    disabled?: boolean
    action?: string
    onClick: () => void
  }
): HTMLButtonElement {
  const btn = el(doc, 'button', opts.className ? `icon-btn ${opts.className}` : 'icon-btn')
  btn.type = 'button'
  btn.setAttribute('aria-label', opts.ariaLabel)
  btn.title = opts.title ?? opts.ariaLabel
  if (opts.disabled) btn.disabled = true
  if (opts.action) btn.setAttribute('data-action', opts.action)
  btn.appendChild(createIcon(doc, opts.icon, 14))
  btn.addEventListener('click', opts.onClick)
  return btn
}

function makeBrandMark(doc: RenderDocument, size: 'sm' | 'lg'): HTMLElement {
  const box = el(doc, 'span', `brand-mark brand-mark--${size}`)
  box.setAttribute('aria-hidden', 'true')
  box.appendChild(createIcon(doc, 'brand', size === 'lg' ? 22 : 13))
  return box
}

function makeBanner(
  doc: RenderDocument,
  opts: {
    tone: 'danger' | 'warning'
    title: string
    text: string
    dismiss?: () => void
    action?: { label: string; onClick: () => void; disabled?: boolean }
  }
): HTMLElement {
  const box = el(doc, 'div', `banner banner--${opts.tone}`)
  box.setAttribute('role', 'alert')
  box.appendChild(
    createIcon(doc, opts.tone === 'danger' ? 'alert' : 'warning', 14, 'banner-icon')
  )
  const body = el(doc, 'div', 'banner-body')
  body.appendChild(el(doc, 'div', 'banner-title', opts.title))
  body.appendChild(el(doc, 'div', 'banner-text', opts.text))
  if (opts.action) {
    const actions = el(doc, 'div', 'banner-actions')
    actions.appendChild(
      makeButton(doc, {
        label: opts.action.label,
        className: 'btn btn--outline btn--xs',
        disabled: opts.action.disabled,
        onClick: opts.action.onClick
      })
    )
    body.appendChild(actions)
  }
  box.appendChild(body)
  if (opts.dismiss) {
    const close = makeIconButton(doc, {
      icon: 'close',
      ariaLabel: '关闭提示',
      onClick: opts.dismiss
    })
    box.appendChild(close)
  }
  return box
}

function makeBusyBar(doc: RenderDocument, label: string): HTMLElement {
  const bar = el(doc, 'div', 'busy-bar')
  bar.setAttribute('role', 'status')
  bar.setAttribute('aria-live', 'polite')
  bar.appendChild(el(doc, 'span', 'spinner'))
  bar.appendChild(el(doc, 'span', '', label))
  return bar
}

function makeManualLoginFields(
  doc: RenderDocument,
  controller: PanelController,
  working: boolean
): HTMLElement {
  const { state } = controller
  const wrap = el(doc, 'div', 'disclosure-body')

  const urlField = el(doc, 'label', 'field')
  urlField.appendChild(el(doc, 'span', 'field-label', '服务器地址'))
  const urlInput = el(doc, 'input', 'input input--mono')
  urlInput.type = 'url'
  urlInput.placeholder = 'https://multica.example.com'
  urlInput.value = state.serverUrl
  urlInput.disabled = working
  urlInput.setAttribute('aria-label', '服务器地址')
  urlInput.setAttribute('autocomplete', 'url')
  urlInput.addEventListener('input', () => controller.setServerUrl(urlInput.value))
  urlInput.addEventListener('keydown', (e: Event) => {
    if ((e as KeyboardEvent).key === 'Enter' && isManualLoginReady(controller.state)) {
      void controller.loginManual()
    }
  })
  urlField.appendChild(urlInput)
  wrap.appendChild(urlField)

  const tokenField = el(doc, 'label', 'field')
  tokenField.appendChild(el(doc, 'span', 'field-label', '访问凭证'))
  const tokenInput = el(doc, 'input', 'input input--mono')
  tokenInput.type = 'password'
  tokenInput.placeholder = '输入 Token'
  tokenInput.value = state.token
  tokenInput.disabled = working
  tokenInput.setAttribute('aria-label', '访问凭证')
  tokenInput.setAttribute('autocomplete', 'off')
  tokenInput.addEventListener('input', () => controller.setToken(tokenInput.value))
  tokenInput.addEventListener('keydown', (e: Event) => {
    if ((e as KeyboardEvent).key === 'Enter' && isManualLoginReady(controller.state)) {
      void controller.loginManual()
    }
  })
  tokenField.appendChild(tokenInput)
  wrap.appendChild(tokenField)

  wrap.appendChild(
    makeButton(doc, {
      label: '登录',
      className: 'btn btn--outline btn--full',
      disabled: !isManualLoginReady(state),
      action: 'login-manual',
      onClick: () => void controller.loginManual()
    })
  )
  return wrap
}

function makeLoginControls(
  doc: RenderDocument,
  controller: PanelController,
  primary: boolean
): HTMLElement {
  const { state } = controller
  const working = state.busy !== null
  const container = el(doc, 'div', 'banner-stack')

  container.appendChild(
    makeButton(doc, {
      label: '用本机 Multica 登录',
      className: primary ? 'btn btn--primary btn--full' : 'btn btn--outline btn--full',
      icon: 'link',
      disabled: working,
      action: 'login-local',
      onClick: () => void controller.loginLocal()
    })
  )

  if (primary) {
    container.appendChild(el(doc, 'div', 'or-divider', '或'))
  }

  const trigger = el(doc, 'button', 'disclosure-trigger')
  trigger.type = 'button'
  trigger.disabled = working
  trigger.setAttribute('aria-expanded', state.manualOpen ? 'true' : 'false')
  trigger.setAttribute('data-action', 'toggle-manual')
  trigger.appendChild(el(doc, 'span', '', '手动填写地址与凭证'))
  trigger.appendChild(createIcon(doc, 'chevron', 13, 'disclosure-chevron'))
  trigger.addEventListener('click', () => controller.toggleManual())
  container.appendChild(trigger)

  if (state.manualOpen) {
    container.appendChild(makeManualLoginFields(doc, controller, working))
  }

  return container
}

function makeAlertStack(doc: RenderDocument, view: Overview, controller: PanelController): HTMLElement | null {
  const { state } = controller
  const items: HTMLElement[] = []

  if (!view.orca.ok) {
    items.push(
      makeBanner(doc, {
        tone: 'danger',
        title: '连不上 Orca',
        text: view.orca.error
      })
    )
  }

  if (state.problem) {
    items.push(
      makeBanner(doc, {
        tone: 'danger',
        title: '操作未完成',
        text: state.problem,
        dismiss: () => controller.dismissProblem()
      })
    )
  }

  if (state.busy) {
    items.push(makeBusyBar(doc, state.busy))
  }

  if (items.length === 0) return null
  const stack = el(doc, 'div', 'banner-stack')
  for (const item of items) stack.appendChild(item)
  return stack
}

function makeTopbar(
  doc: RenderDocument,
  controller: PanelController,
  accountLabel: string
): HTMLElement {
  const { state } = controller
  const working = state.busy !== null
  const bar = el(doc, 'header', 'topbar')

  const brand = el(doc, 'div', 'brand-inline')
  brand.appendChild(makeBrandMark(doc, 'sm'))
  brand.appendChild(el(doc, 'span', 'brand-title', 'Multica'))
  bar.appendChild(brand)

  const toggle = makeButton(doc, {
    label: state.accountOpen ? '收起' : accountLabel,
    className: state.accountOpen ? 'btn btn--outline btn--xs' : 'btn btn--ghost btn--xs',
    icon: state.accountOpen ? undefined : 'plus',
    disabled: working,
    action: 'toggle-account',
    onClick: () => controller.toggleAccount()
  })
  toggle.setAttribute('aria-expanded', state.accountOpen ? 'true' : 'false')
  bar.appendChild(toggle)

  return bar
}

function makeAccountDrawer(doc: RenderDocument, controller: PanelController): HTMLElement {
  const drawer = el(doc, 'section', 'account-drawer')
  drawer.setAttribute('aria-label', '登录 Multica')
  drawer.addEventListener('keydown', (e: Event) => {
    if ((e as KeyboardEvent).key === 'Escape') controller.toggleAccount(false)
  })
  drawer.appendChild(makeLoginControls(doc, controller, false))
  return drawer
}

function makeSectionHead(
  doc: RenderDocument,
  title: string,
  opts?: { count?: number; countTone?: 'run'; action?: HTMLElement }
): HTMLElement {
  const head = el(doc, 'div', 'section-head')
  const left = el(doc, 'div', 'section-title-group')
  left.appendChild(el(doc, 'h2', 'section-title', title))
  if (opts?.count !== undefined) {
    const pill = el(
      doc,
      'span',
      opts.countTone === 'run' ? 'count-pill count-pill--run' : 'count-pill',
      String(opts.count)
    )
    left.appendChild(pill)
  }
  head.appendChild(left)
  if (opts?.action) head.appendChild(opts.action)
  return head
}

function makeRunsSection(
  doc: RenderDocument,
  runs: RunView[],
  now: number,
  compactEmpty: boolean
): HTMLElement {
  const section = el(doc, 'section', 'section')
  section.setAttribute('aria-label', '正在运行')
  section.appendChild(
    makeSectionHead(doc, '正在运行', runs.length > 0 ? { count: runs.length, countTone: 'run' } : undefined)
  )

  if (runs.length === 0) {
    if (compactEmpty) {
      section.appendChild(el(doc, 'div', 'quiet-empty', '没有正在跑的任务'))
    }
    return section
  }

  const card = el(doc, 'div', 'card')
  const list = el(doc, 'ul', 'list')
  list.setAttribute('aria-label', '正在跑的任务')

  for (const run of runs) {
    const item = el(doc, 'li', 'row')
    item.setAttribute('data-run-id', run.taskId)

    const top = el(doc, 'div', 'row-top')
    const primary = el(doc, 'div', 'row-primary')
    primary.appendChild(el(doc, 'span', 'dot dot--run dot--pulse'))
    primary.appendChild(el(doc, 'span', 'badge badge--mono', run.issueKey || '任务'))
    const step = el(doc, 'span', 'run-step', run.step)
    step.title = run.step
    primary.appendChild(step)
    top.appendChild(primary)

    const rel = el(doc, 'span', 'run-time', formatRelativeTime(run.startedAt, now))
    rel.setAttribute('data-started-at', String(run.startedAt))
    top.appendChild(rel)
    item.appendChild(top)

    const route = el(doc, 'div', 'run-route')
    const botLabel = run.botName || '未找到 Bot'
    const routeText = `${run.workspaceName ? `${run.workspaceName} · ` : ''}${run.agentName} → ${botLabel}`
    const routeSpan = el(doc, 'span', 'run-route-text', routeText)
    routeSpan.title = routeText
    route.appendChild(routeSpan)
    item.appendChild(route)

    list.appendChild(item)
  }

  card.appendChild(list)
  section.appendChild(card)
  return section
}

function makeWorkspaceRow(
  doc: RenderDocument,
  w: WorkspaceView,
  controller: PanelController,
  working: boolean,
  grouped: boolean
): HTMLLIElement {
  const status = connectionStatus(w)
  const rowClass =
    w.enabled && w.daemon.state === 'unauthorized'
      ? 'row row--danger'
      : w.enabled && w.daemon.state === 'offline'
        ? 'row row--warning'
        : !w.enabled
          ? 'row row--muted'
          : 'row'
  const item = el(doc, 'li', rowClass)
  item.setAttribute('data-workspace-id', w.id)

  const top = el(doc, 'div', 'row-top')
  const primary = el(doc, 'div', 'row-primary')
  const dotClass = `dot dot--${status.tone}${status.pulse ? ' dot--pulse' : ''}`
  primary.appendChild(el(doc, 'span', dotClass))
  const name = el(doc, 'span', 'row-title', w.name)
  name.title = w.name
  primary.appendChild(name)
  top.appendChild(primary)

  const badge = el(doc, 'span', `badge badge--${status.tone}`, status.label)
  top.appendChild(badge)
  item.appendChild(top)

  const bottom = el(doc, 'div', 'row-bottom row-bottom--indent')
  const hostText = grouped ? w.slug : formatHost(w.serverUrl) || w.slug
  const meta = el(doc, 'span', 'row-meta row-meta--mono', hostText)
  meta.title = w.serverUrl || w.slug
  bottom.appendChild(meta)

  const actions = el(doc, 'div', 'row-actions')
  if (w.enabled && w.daemon.state === 'unauthorized') {
    actions.appendChild(
      makeButton(doc, {
        label: '重连',
        className: 'btn btn--outline btn--xs',
        disabled: working,
        action: 'workspace-reconnect',
        onClick: () => void controller.connectWorkspace(w.id)
      })
    )
  }
  if (w.enabled) {
    actions.appendChild(
      makeButton(doc, {
        label: '断开',
        className: 'btn btn--ghost btn--xs',
        disabled: working,
        action: 'workspace-disconnect',
        onClick: () => void controller.disconnectWorkspace(w.id)
      })
    )
  } else {
    actions.appendChild(
      makeButton(doc, {
        label: '连接',
        className: 'btn btn--outline btn--xs',
        disabled: working,
        action: 'workspace-connect',
        onClick: () => void controller.connectWorkspace(w.id)
      })
    )
  }
  bottom.appendChild(actions)
  item.appendChild(bottom)

  if (w.enabled && w.daemon.state === 'offline' && w.daemon.error) {
    item.appendChild(el(doc, 'div', 'row-error row-error--warning', w.daemon.error))
  }

  return item
}

function makeAvailableRow(
  doc: RenderDocument,
  w: { id: string; name: string; slug: string },
  controller: PanelController,
  working: boolean
): HTMLLIElement {
  const item = el(doc, 'li', 'row')
  item.setAttribute('data-available-id', w.id)

  const top = el(doc, 'div', 'row-top')
  const primary = el(doc, 'div', 'row-primary')
  primary.appendChild(el(doc, 'span', 'dot'))
  const name = el(doc, 'span', 'row-title', w.name)
  name.title = w.name
  primary.appendChild(name)
  top.appendChild(primary)

  top.appendChild(
    makeButton(doc, {
      label: '连接',
      className: 'btn btn--outline btn--xs',
      disabled: working,
      action: 'workspace-connect',
      onClick: () => void controller.connectWorkspace(w.id)
    })
  )
  item.appendChild(top)

  if (w.slug) {
    const slug = el(doc, 'span', 'row-meta row-meta--mono row-meta--indent', w.slug)
    slug.title = w.slug
    item.appendChild(slug)
  }
  return item
}

function makeWorkspacesSection(
  doc: RenderDocument,
  view: Overview,
  controller: PanelController
): HTMLElement {
  const working = controller.state.busy !== null
  const onlyAvailable = view.workspaces.length === 0 && view.available.length > 0
  const totalCount = onlyAvailable ? view.available.length : view.workspaces.length
  const section = el(doc, 'section', 'section')
  section.setAttribute('aria-label', '工作区')
  section.appendChild(
    makeSectionHead(doc, onlyAvailable ? '可连接的工作区' : '工作区', { count: totalCount })
  )

  const card = el(doc, 'div', 'card')
  const list = el(doc, 'ul', 'list')
  list.setAttribute('aria-label', '工作区')

  const groups = sites(view)
  const divide = (text: string) => list.appendChild(el(doc, 'li', 'list-divider', text))
  for (const site of groups) {
    if (groups.length > 1) divide(formatHost(site.serverUrl))
    for (const w of site.workspaces) list.appendChild(makeWorkspaceRow(doc, w, controller, working, groups.length > 1))
    if (groups.length === 1 && site.workspaces.length > 0 && site.available.length > 0) divide('其他可连接')
    for (const w of site.available) list.appendChild(makeAvailableRow(doc, w, controller, working))
  }

  card.appendChild(list)

  const hasExpired = view.workspaces.some((w) => w.enabled && w.daemon.state === 'unauthorized')
  if (hasExpired) {
    const notice = el(doc, 'div', 'inline-notice')
    notice.setAttribute('role', 'alert')
    notice.appendChild(el(doc, 'span', 'inline-notice-text', '凭证已失效，重新登录后再重连'))
    notice.appendChild(
      makeButton(doc, {
        label: '重新登录',
        className: 'btn btn--outline btn--xs',
        disabled: working,
        action: 'relogin-shortcut',
        onClick: () => controller.toggleAccount(true)
      })
    )
    card.appendChild(notice)
  }

  section.appendChild(card)
  return section
}

function makeAddBindingForm(
  doc: RenderDocument,
  view: Overview,
  controller: PanelController,
  closable: boolean
): HTMLElement {
  const { state } = controller
  const working = state.busy !== null
  const online = onlineWorkspaces(view)
  const bots = view.orca.ok ? view.orca.bots : []

  const card = el(doc, 'div', 'card card-form')
  card.setAttribute('data-form', 'add-binding')

  if (closable) {
    const head = el(doc, 'div', 'card-form-head')
    head.appendChild(el(doc, 'span', 'card-form-title', '添加对应关系'))
    head.appendChild(
      makeIconButton(doc, {
        icon: 'close',
        ariaLabel: '收起表单',
        disabled: working,
        onClick: () => controller.toggleAdd(false)
      })
    )
    card.appendChild(head)
  }

  // 1. 选择工作区
  const wsField = el(doc, 'label', 'field')
  wsField.appendChild(el(doc, 'span', 'field-label', '工作区'))
  const wsSelect = el(doc, 'select', 'select')
  wsSelect.disabled = working
  wsSelect.setAttribute('aria-label', '工作区')
  const wsEmpty = el(doc, 'option', '', '选择工作区')
  wsEmpty.value = ''
  wsSelect.appendChild(wsEmpty)
  for (const w of online) {
    const opt = el(doc, 'option', '', workspaceLabel(view, w.id, w.name))
    opt.value = w.id
    wsSelect.appendChild(opt)
  }
  wsSelect.value = state.workspace
  wsSelect.addEventListener('change', () => void controller.pickWorkspace(wsSelect.value))
  wsField.appendChild(wsSelect)
  card.appendChild(wsField)

  // 2. 选择或新建 Multica Agent
  if (state.loadingAgents) {
    const field = el(doc, 'div', 'field')
    field.appendChild(el(doc, 'span', 'field-label', 'Multica Agent'))
    const box = el(doc, 'div', 'field-loading')
    box.appendChild(el(doc, 'span', 'spinner'))
    box.appendChild(el(doc, 'span', '', '正在读取 Agent'))
    field.appendChild(box)
    card.appendChild(field)
  } else if (state.agents !== null) {
    const agentField = el(doc, 'label', 'field')
    agentField.appendChild(el(doc, 'span', 'field-label', 'Multica Agent'))
    const agentSelect = el(doc, 'select', 'select')
    agentSelect.disabled = working
    agentSelect.setAttribute('aria-label', 'Multica Agent')
    const emptyOpt = el(doc, 'option', '', '选择 Agent')
    emptyOpt.value = ''
    agentSelect.appendChild(emptyOpt)
    for (const a of state.agents) {
      const opt = el(doc, 'option', '', a.name)
      opt.value = a.id
      agentSelect.appendChild(opt)
    }
    const newOpt = el(doc, 'option', '', '新建 Agent')
    newOpt.value = NEW_AGENT
    agentSelect.appendChild(newOpt)
    agentSelect.value = state.agent
    agentSelect.addEventListener('change', () => controller.setAgent(agentSelect.value))
    agentField.appendChild(agentSelect)
    card.appendChild(agentField)

    if (state.agent === NEW_AGENT) {
      const nameField = el(doc, 'label', 'field')
      nameField.appendChild(el(doc, 'span', 'field-label', '新 Agent 名称'))
      const nameInput = el(doc, 'input', 'input')
      nameInput.type = 'text'
      nameInput.placeholder = '输入名称'
      nameInput.value = state.agentName
      nameInput.disabled = working
      nameInput.setAttribute('aria-label', '新 Agent 名称')
      nameInput.addEventListener('input', () => controller.setAgentName(nameInput.value))
      nameInput.addEventListener('keydown', (e: Event) => {
        if ((e as KeyboardEvent).key === 'Enter' && isAddBindingReady(controller.state)) {
          void controller.addBinding()
        }
      })
      nameField.appendChild(nameInput)
      card.appendChild(nameField)
    }
  }

  // 3. 选择 Orca Bot
  const botField = el(doc, 'label', 'field')
  botField.appendChild(el(doc, 'span', 'field-label', 'Orca Bot'))
  const botSelect = el(doc, 'select', 'select')
  botSelect.disabled = working || !view.orca.ok || bots.length === 0
  botSelect.setAttribute('aria-label', 'Orca Bot')
  const botEmpty = el(
    doc,
    'option',
    '',
    !view.orca.ok ? 'Orca 不可用' : bots.length === 0 ? '暂无可用 Bot' : '选择 Bot'
  )
  botEmpty.value = ''
  botSelect.appendChild(botEmpty)
  for (const b of bots) {
    const opt = el(doc, 'option', '', b.paused ? `${b.name}（已暂停）` : b.name)
    opt.value = b.id
    botSelect.appendChild(opt)
  }
  botSelect.value = state.bot
  botSelect.addEventListener('change', () => controller.setBot(botSelect.value))
  botField.appendChild(botSelect)
  card.appendChild(botField)

  card.appendChild(
    makeButton(doc, {
      label: '添加',
      className: 'btn btn--primary btn--full',
      disabled: !isAddBindingReady(state),
      action: 'binding-add',
      onClick: () => void controller.addBinding()
    })
  )

  return card
}

function makeBindingRow(
  doc: RenderDocument,
  b: BindingView,
  controller: PanelController,
  working: boolean,
  place: string
): HTMLLIElement {
  const problemTone = bindingProblemTone(b.problem)
  const classes = ['row']
  if (!b.enabled) classes.push('row--muted')
  if (b.problem) classes.push(`row--${problemTone}`)

  const item = el(doc, 'li', classes.join(' '))
  item.setAttribute('data-binding-id', `${b.workspaceId}:${b.agentId}`)

  const top = el(doc, 'div', 'row-top')
  const pair = el(doc, 'div', 'row-primary mapping-pair')
  const agentSpan = el(doc, 'span', 'mapping-name', b.agentName)
  agentSpan.title = b.agentName
  const arrow = createIcon(doc, 'arrow', 12, 'mapping-arrow')
  const botSpan = el(doc, 'span', 'mapping-name', b.botName)
  botSpan.title = b.botName
  pair.appendChild(agentSpan)
  pair.appendChild(arrow)
  pair.appendChild(botSpan)
  top.appendChild(pair)

  const actions = el(doc, 'div', 'row-actions')
  const toggle = el(doc, 'button', 'switch')
  toggle.type = 'button'
  toggle.disabled = working
  toggle.setAttribute('role', 'switch')
  toggle.setAttribute('aria-checked', b.enabled ? 'true' : 'false')
  toggle.setAttribute('aria-label', `启用 ${b.agentName}`)
  toggle.setAttribute('data-action', 'binding-toggle')
  toggle.appendChild(el(doc, 'span', 'switch-thumb'))
  toggle.addEventListener('click', () => void controller.toggleBinding(b.workspaceId, b.agentId, !b.enabled))
  actions.appendChild(toggle)

  actions.appendChild(
    makeIconButton(doc, {
      icon: 'trash',
      ariaLabel: `删除 ${b.agentName} 对应关系`,
      title: '只删对应关系，Multica 里的 Agent 还在',
      className: 'icon-btn--danger',
      disabled: working,
      action: 'binding-remove',
      onClick: () => void controller.removeBinding(b.workspaceId, b.agentId)
    })
  )
  top.appendChild(actions)
  item.appendChild(top)

  const bottom = el(doc, 'div', 'row-bottom')
  const tags = el(doc, 'div', 'mapping-tags')
  if (place) {
    const ws = el(doc, 'span', 'ws-tag', place)
    ws.title = place
    tags.appendChild(ws)
  }
  if (b.problem) {
    tags.appendChild(el(doc, 'span', `badge badge--${problemTone}`, b.problem))
  }
  bottom.appendChild(tags)
  item.appendChild(bottom)

  return item
}

function makeBindingsSection(
  doc: RenderDocument,
  view: Overview,
  controller: PanelController
): HTMLElement {
  const { state } = controller
  const working = state.busy !== null
  const online = onlineWorkspaces(view)
  const canAdd = online.length > 0
  const hasBindings = view.bindings.length > 0

  const section = el(doc, 'section', 'section')
  section.setAttribute('aria-label', 'Agent 与 Bot')

  const addToggle =
    canAdd && hasBindings
      ? makeButton(doc, {
          label: state.addOpen ? '收起' : '添加',
          className: state.addOpen ? 'btn btn--outline btn--xs' : 'btn btn--ghost btn--xs',
          icon: state.addOpen ? undefined : 'plus',
          disabled: working,
          action: 'toggle-add',
          onClick: () => controller.toggleAdd()
        })
      : undefined

  section.appendChild(
    makeSectionHead(doc, 'Agent 与 Bot', {
      count: hasBindings ? view.bindings.length : undefined,
      action: addToggle
    })
  )

  if (canAdd && (state.addOpen || !hasBindings)) {
    section.appendChild(makeAddBindingForm(doc, view, controller, hasBindings))
  }

  if (hasBindings) {
    const card = el(doc, 'div', 'card')
    const list = el(doc, 'ul', 'list')
    list.setAttribute('aria-label', 'Agent 与 Bot')
    for (const b of view.bindings) {
      list.appendChild(makeBindingRow(doc, b, controller, working, workspaceLabel(view, b.workspaceId, b.workspaceName)))
    }
    card.appendChild(list)
    section.appendChild(card)
  } else if (!canAdd) {
    section.appendChild(el(doc, 'div', 'quiet-empty', '工作区连接后可添加对应关系'))
  }

  return section
}

export function syncPanelInputState(root: Element, state: PanelState): void {
  const manualBtn = root.querySelector?.('[data-action="login-manual"]') as HTMLButtonElement | null
  if (manualBtn) manualBtn.disabled = !isManualLoginReady(state)
  const addBtn = root.querySelector?.('[data-action="binding-add"]') as HTMLButtonElement | null
  if (addBtn) addBtn.disabled = !isAddBindingReady(state)
}

export function updateRelativeTimes(root: Element, now = Date.now()): void {
  const nodes = root.querySelectorAll?.('[data-started-at]') ?? []
  for (const node of nodes) {
    const raw = Number(node.getAttribute('data-started-at'))
    if (Number.isFinite(raw)) {
      node.textContent = formatRelativeTime(raw, now)
    }
  }
}

export function renderPanel(
  doc: RenderDocument,
  root: HTMLElement,
  controller: PanelController,
  options: RenderOptions = {}
): void {
  const { state } = controller
  const now = (options.now ?? Date.now)()

  clearNode(root)
  root.setAttribute('aria-busy', state.busy ? 'true' : 'false')

  // 1. 初始加载中 / 后台不可达
  if (!state.overview) {
    root.className = 'panel panel--centered'
    if (!state.failed) {
      const box = el(doc, 'div', 'center-state')
      box.setAttribute('role', 'status')
      box.appendChild(makeBrandMark(doc, 'lg'))
      box.appendChild(el(doc, 'span', 'spinner spinner--lg'))
      box.appendChild(el(doc, 'span', 'center-label', '正在加载'))
      root.appendChild(box)
      return
    }
    const card = el(doc, 'div', 'hero-card')
    card.appendChild(
      makeBanner(doc, {
        tone: 'danger',
        title: '无法读取插件状态',
        text: state.failed
      })
    )
    card.appendChild(
      makeButton(doc, {
        label: '重试',
        className: 'btn btn--primary btn--full',
        icon: 'refresh',
        action: 'retry',
        onClick: () => void controller.load()
      })
    )
    root.appendChild(card)
    return
  }

  const view = state.overview
  const alerts = makeAlertStack(doc, view, controller)

  // 2. 首次使用：聚焦单一登录页
  if (isFirstUse(view)) {
    root.className = 'panel panel--centered'
    if (alerts) root.appendChild(alerts)
    const hero = el(doc, 'main', 'hero-card')
    const head = el(doc, 'div', 'hero-head')
    head.appendChild(makeBrandMark(doc, 'lg'))
    head.appendChild(el(doc, 'h1', 'hero-title', 'Multica'))
    hero.appendChild(head)
    hero.appendChild(makeLoginControls(doc, controller, true))
    root.appendChild(hero)
    return
  }

  root.className = 'panel'

  // 3. 已登录但未连接任何工作区：聚焦连接工作区
  if (view.workspaces.length === 0) {
    root.appendChild(makeTopbar(doc, controller, '添加站点'))
    if (alerts) root.appendChild(alerts)
    if (state.accountOpen) root.appendChild(makeAccountDrawer(doc, controller))
    root.appendChild(makeWorkspacesSection(doc, view, controller))
    return
  }

  // 4. 已连接工作区：完整工作台
  root.appendChild(makeTopbar(doc, controller, '添加站点'))
  if (alerts) root.appendChild(alerts)
  if (state.accountOpen) root.appendChild(makeAccountDrawer(doc, controller))
  if (view.runs.length > 0) {
    root.appendChild(makeRunsSection(doc, view.runs, now, false))
  }
  root.appendChild(makeWorkspacesSection(doc, view, controller))
  root.appendChild(makeBindingsSection(doc, view, controller))
  if (view.runs.length === 0) {
    root.appendChild(makeRunsSection(doc, view.runs, now, true))
  }
}
