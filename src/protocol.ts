// 面板和后台之间的约定，两边都从这里取类型。
import type { DaemonState } from './daemon/daemon.ts'

export interface BindingView {
  agentName: string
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
  step: string
  startedAt: number
}

export interface Overview {
  /** null：还没有设置连接。 */
  connection: { serverUrl: string; enabled: boolean } | null
  daemon: DaemonState
  orca: { ok: true; version: string | null; bots: number } | { ok: false; error: string }
  bindings: BindingView[]
  runs: RunView[]
}

declare module 'orca' {
  interface PluginRequests {
    'overview': { input: undefined; output: Overview }
  }
  interface PluginPanelEvents {
    'changed': { runs: number }
  }
}
