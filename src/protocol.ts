// 面板和后台之间的约定，两边都从这里取类型。这里的工作区编号都是「站点加工作区」算出来的 key，不同站点不会相同。
// 凭证只会从面板到后台，不会反过来。
import type { DaemonState } from './daemon/daemon.ts'
import type { NewBinding } from './daemon/fleet.ts'

export interface WorkspaceView {
  id: string
  name: string
  slug: string
  serverUrl: string
  enabled: boolean
  daemon: DaemonState
}

export interface BindingView {
  agentId: string
  agentName: string
  workspaceId: string
  workspaceName: string
  /** Orca 里现在的名字；bot 已经删掉时是当时存下的名字。 */
  botName: string
  enabled: boolean
  problem: string | null
}

export interface RunView {
  taskId: string
  issueKey: string
  agentName: string
  botName: string
  workspaceName: string
  step: string
  startedAt: number
}

export interface BotView {
  id: string
  name: string
  paused: boolean
}

export interface Overview {
  orca: { ok: true; bots: BotView[] } | { ok: false; error: string }
  /** 连接过的工作区。 */
  workspaces: WorkspaceView[]
  /** 登录以后看到、但还没连接过的工作区。 */
  available: { id: string; name: string; slug: string; serverUrl: string }[]
  bindings: BindingView[]
  runs: RunView[]
}

/** 出错时带上能直接给用户看的原因。 */
export type Answer<T = null> = { ok: true; value: T } | { ok: false; error: string }

declare module 'orca' {
  interface PluginRequests {
    'overview': { input: undefined; output: Overview }
    /** null：用本机 multica 的登录，可能有好几个站点。返回找到几个工作区。 */
    'login': { input: { serverUrl: string; token: string } | null; output: Answer<number> }
    'workspace.connect': { input: { workspaceId: string }; output: Answer }
    'workspace.disconnect': { input: { workspaceId: string }; output: Answer }
    'agents': { input: { workspaceId: string }; output: Answer<{ id: string; name: string }[]> }
    'binding.add': { input: NewBinding; output: Answer }
    'binding.enable': { input: { workspaceId: string; agentId: string; enabled: boolean }; output: Answer }
    'binding.remove': { input: { workspaceId: string; agentId: string }; output: Answer }
  }
  interface PluginPanelEvents {
    'changed': { runs: number }
  }
}
