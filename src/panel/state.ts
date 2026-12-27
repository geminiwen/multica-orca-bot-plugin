// 面板状态机与交互逻辑：与 DOM 解耦，便于直接测试与预览。
import type { Answer, Overview, WorkspaceView } from '../protocol.ts'

export const NEW_AGENT = '__new__'

export type StatusTone = 'success' | 'warning' | 'danger' | 'neutral'

export interface AgentOption {
  id: string
  name: string
}

export interface PanelBridge {
  request<K extends keyof PluginRequestMap>(
    name: K,
    input?: PluginRequestMap[K]['input']
  ): Promise<PluginRequestMap[K]['output']>
  on(event: 'changed', handler: (payload: { runs: number }) => void): { dispose(): void }
}

export interface PluginRequestMap {
  overview: { input: undefined; output: Overview }
  login: { input: { serverUrl: string; token: string } | null; output: Answer<number> }
  'workspace.connect': { input: { workspaceId: string }; output: Answer }
  'workspace.disconnect': { input: { workspaceId: string }; output: Answer }
  agents: { input: { workspaceId: string }; output: Answer<AgentOption[]> }
  'binding.add': {
    input: { workspaceId: string; agent: { id: string } | { name: string }; botId: string }
    output: Answer
  }
  'binding.enable': { input: { workspaceId: string; agentId: string; enabled: boolean }; output: Answer }
  'binding.remove': { input: { workspaceId: string; agentId: string }; output: Answer }
}

export interface PanelState {
  overview: Overview | null
  failed: string | null
  busy: string | null
  problem: string | null
  manualOpen: boolean
  accountOpen: boolean
  addOpen: boolean
  addTouched: boolean
  serverUrl: string
  token: string
  workspace: string
  agents: AgentOption[] | null
  loadingAgents: boolean
  agent: string
  agentName: string
  bot: string
}

export function createInitialState(): PanelState {
  return {
    overview: null,
    failed: null,
    busy: null,
    problem: null,
    manualOpen: false,
    accountOpen: false,
    addOpen: false,
    addTouched: false,
    serverUrl: '',
    token: '',
    workspace: '',
    agents: null,
    loadingAgents: false,
    agent: '',
    agentName: '',
    bot: ''
  }
}

export function connectionStatus({
  enabled,
  daemon
}: Pick<WorkspaceView, 'enabled' | 'daemon'>): { label: string; tone: StatusTone; pulse: boolean } {
  if (!enabled) return { label: '已断开', tone: 'neutral', pulse: false }
  switch (daemon.state) {
    case 'online':
      return { label: '已连接', tone: 'success', pulse: false }
    case 'offline':
      return { label: '离线重试中', tone: 'warning', pulse: true }
    case 'unauthorized':
      return { label: '凭证失效', tone: 'danger', pulse: false }
    case 'connecting':
      return { label: '连接中', tone: 'neutral', pulse: true }
    default:
      return { label: '已断开', tone: 'neutral', pulse: false }
  }
}

export function bindingProblemTone(problem: string | null): StatusTone {
  if (!problem) return 'neutral'
  if (problem.includes('暂停')) return 'warning'
  return 'danger'
}

export function formatHost(serverUrl: string): string {
  const trimmed = serverUrl.trim()
  if (!trimmed) return ''
  try {
    const url = new URL(trimmed)
    return url.port ? `${url.hostname}:${url.port}` : url.hostname
  } catch {
    return trimmed.replace(/^https?:\/\//i, '').replace(/\/+$/, '')
  }
}

export function formatRelativeTime(startedAt: number, now = Date.now()): string {
  if (!Number.isFinite(startedAt) || startedAt <= 0) return '刚刚'
  const diffSec = Math.max(0, Math.floor((now - startedAt) / 1000))
  if (diffSec < 45) return '刚刚'
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin} 分钟前`
  const diffHour = Math.floor(diffMin / 60)
  if (diffHour < 24) return `${diffHour} 小时前`
  const diffDay = Math.floor(diffHour / 24)
  return `${diffDay} 天前`
}

export function onlineWorkspaces(overview: Overview | null): WorkspaceView[] {
  if (!overview) return []
  return overview.workspaces.filter((w) => w.enabled && w.daemon.state === 'online')
}

/** 按站点分组，顺序是第一次出现的顺序。 */
export function sites(overview: Overview): { serverUrl: string; workspaces: Overview['workspaces']; available: Overview['available'] }[] {
  const urls = new Set([...overview.workspaces, ...overview.available].map((w) => w.serverUrl))
  return [...urls].map((serverUrl) => ({
    serverUrl,
    workspaces: overview.workspaces.filter((w) => w.serverUrl === serverUrl),
    available: overview.available.filter((w) => w.serverUrl === serverUrl)
  }))
}

/** 有几个站点时，工作区名字后面带上站点，免得重名分不清。 */
export function workspaceLabel(overview: Overview, workspaceId: string, name: string): string {
  const site = overview.workspaces.find((w) => w.id === workspaceId)
  return site && sites(overview).length > 1 ? `${name} · ${formatHost(site.serverUrl)}` : name
}

export function isFirstUse(overview: Overview): boolean {
  return overview.workspaces.length === 0 && overview.available.length === 0
}

export function isManualLoginReady(state: PanelState): boolean {
  return !state.busy && state.serverUrl.trim().length > 0 && state.token.trim().length > 0
}

export function isAddBindingReady(state: PanelState): boolean {
  if (state.busy || state.loadingAgents) return false
  if (!state.workspace || !state.bot) return false
  if (!state.agents) return false
  if (state.agent === NEW_AGENT) return state.agentName.trim().length > 0
  return state.agent.length > 0
}

export interface PanelController {
  readonly state: PanelState
  start(): Promise<void>
  dispose(): void
  load(): Promise<void>
  dismissProblem(): void
  toggleManual(): void
  toggleAccount(open?: boolean): void
  toggleAdd(open?: boolean): void
  setServerUrl(value: string): void
  setToken(value: string): void
  setAgent(value: string): void
  setAgentName(value: string): void
  setBot(value: string): void
  loginLocal(): Promise<void>
  loginManual(): Promise<void>
  connectWorkspace(workspaceId: string): Promise<void>
  disconnectWorkspace(workspaceId: string): Promise<void>
  pickWorkspace(workspaceId: string): Promise<void>
  addBinding(): Promise<void>
  toggleBinding(workspaceId: string, agentId: string, enabled: boolean): Promise<void>
  removeBinding(workspaceId: string, agentId: string): Promise<void>
}

export function createPanelController(
  bridge: PanelBridge,
  onUpdate: (reason: 'full' | 'input') => void,
  initial?: Partial<PanelState>
): PanelController {
  const state: PanelState = { ...createInitialState(), ...initial }
  let loading = false
  let again = false
  let disposed = false
  let changedSub: { dispose(): void } | null = null
  let agentsRequestSeq = 0

  function emit(reason: 'full' | 'input' = 'full'): void {
    if (!disposed) onUpdate(reason)
  }

  function syncDraftWithOverview(next: Overview): void {
    const online = onlineWorkspaces(next)
    if (state.workspace && !online.some((w) => w.id === state.workspace)) {
      state.workspace = ''
      state.agents = null
      state.loadingAgents = false
      state.agent = ''
      state.agentName = ''
    }
    if (state.bot && (!next.orca.ok || !next.orca.bots.some((b) => b.id === state.bot))) {
      state.bot = ''
    }
    if (!state.addTouched) {
      state.addOpen = next.bindings.length === 0 && online.length > 0
    }
  }

  async function load(): Promise<void> {
    if (disposed) return
    if (loading) {
      again = true
      return
    }
    loading = true
    do {
      again = false
      try {
        const next = await bridge.request('overview')
        if (disposed) break
        state.overview = next
        state.failed = null
        syncDraftWithOverview(next)
      } catch (error) {
        if (disposed) break
        state.failed = error instanceof Error ? error.message : String(error)
      }
      emit('full')
    } while (again && !disposed)
    loading = false
  }

  async function act<T>(label: string, job: () => Promise<Answer<T>>): Promise<T | undefined> {
    if (state.busy || disposed) return undefined
    state.busy = label
    state.problem = null
    emit('full')
    try {
      const result = await job()
      if (disposed) return undefined
      if (result.ok) return result.value
      state.problem = result.error
    } catch (error) {
      if (disposed) return undefined
      state.problem = error instanceof Error ? error.message : String(error)
    } finally {
      if (!disposed) {
        state.busy = null
        await load()
      }
    }
    return undefined
  }

  async function submitLogin(manual: { serverUrl: string; token: string } | null): Promise<void> {
    const payload = manual ? { serverUrl: manual.serverUrl.trim(), token: manual.token } : null
    if (manual) {
      // 提交时立刻清空凭证，不留在面板状态或 DOM 里。
      state.token = ''
    }
    const count = await act('正在登录', () => bridge.request('login', payload))
    if (count === undefined || disposed) return
    if (count === 0) {
      state.problem = '这个账号下没有工作区'
    } else {
      state.accountOpen = false
      state.manualOpen = false
    }
    emit('full')
  }

  return {
    state,
    async start() {
      changedSub?.dispose()
      changedSub = bridge.on('changed', () => {
        void load()
      })
      await load()
    },
    dispose() {
      disposed = true
      changedSub?.dispose()
      changedSub = null
    },
    load,
    dismissProblem() {
      if (!state.problem) return
      state.problem = null
      emit('full')
    },
    toggleManual() {
      state.manualOpen = !state.manualOpen
      emit('full')
    },
    toggleAccount(open) {
      state.accountOpen = open ?? !state.accountOpen
      if (!state.accountOpen) {
        state.manualOpen = false
        state.token = ''
      }
      emit('full')
    },
    toggleAdd(open) {
      state.addTouched = true
      state.addOpen = open ?? !state.addOpen
      emit('full')
    },
    setServerUrl(value) {
      state.serverUrl = value
      emit('input')
    },
    setToken(value) {
      state.token = value
      emit('input')
    },
    setAgent(value) {
      state.agent = value
      if (value !== NEW_AGENT) state.agentName = ''
      emit('full')
    },
    setAgentName(value) {
      state.agentName = value
      emit('input')
    },
    setBot(value) {
      state.bot = value
      emit('full')
    },
    async loginLocal() {
      await submitLogin(null)
    },
    async loginManual() {
      if (!isManualLoginReady(state)) return
      await submitLogin({ serverUrl: state.serverUrl, token: state.token })
    },
    async connectWorkspace(workspaceId) {
      await act('正在连接', () => bridge.request('workspace.connect', { workspaceId }))
    },
    async disconnectWorkspace(workspaceId) {
      await act('正在断开', () => bridge.request('workspace.disconnect', { workspaceId }))
    },
    async pickWorkspace(workspaceId) {
      state.workspace = workspaceId
      state.agent = ''
      state.agentName = ''
      state.agents = null
      state.problem = null
      if (!workspaceId) {
        state.loadingAgents = false
        emit('full')
        return
      }
      const seq = ++agentsRequestSeq
      state.loadingAgents = true
      emit('full')
      try {
        const result = await bridge.request('agents', { workspaceId })
        if (disposed || seq !== agentsRequestSeq || state.workspace !== workspaceId) return
        state.loadingAgents = false
        if (result.ok) {
          state.agents = result.value
          if (result.value.length === 0) state.agent = NEW_AGENT
          emit('full')
        } else {
          state.problem = result.error
          await load()
        }
      } catch (error) {
        if (disposed || seq !== agentsRequestSeq || state.workspace !== workspaceId) return
        state.loadingAgents = false
        state.problem = error instanceof Error ? error.message : String(error)
        await load()
      }
    },
    async addBinding() {
      if (!isAddBindingReady(state)) return
      const chosen =
        state.agent === NEW_AGENT ? { name: state.agentName.trim() } : { id: state.agent }
      const added = await act('正在添加', () =>
        bridge.request('binding.add', {
          workspaceId: state.workspace,
          agent: chosen,
          botId: state.bot
        })
      )
      if (added === undefined || disposed) return
      state.workspace = ''
      state.agents = null
      state.loadingAgents = false
      state.agent = ''
      state.agentName = ''
      state.bot = ''
      state.addTouched = true
      state.addOpen = false
      emit('full')
    },
    async toggleBinding(workspaceId, agentId, enabled) {
      await act('正在保存', () => bridge.request('binding.enable', { workspaceId, agentId, enabled }))
    },
    async removeBinding(workspaceId, agentId) {
      await act('正在删除', () => bridge.request('binding.remove', { workspaceId, agentId }))
    }
  }
}
