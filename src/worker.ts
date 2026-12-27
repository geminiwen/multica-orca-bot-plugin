// 插件后台。清单里有状态栏项目，所以 Orca 会让它一直开着，daemon 就跑在这里面。
import type { OrcaWorkerApi } from 'orca/worker'
import manifest from '../orca-plugin.json' with { type: 'json' }
import { Daemon, type DaemonState } from './daemon/daemon.ts'
import { Store } from './daemon/store.ts'
import { createMultica } from './multica/client.ts'
import { createOrcaBots } from './orca/bots.ts'
import { createOrcaCall } from './orca/socket.ts'
import type { BindingView, Overview } from './protocol.ts'

let daemon: Daemon | null = null

export function statusBar(state: DaemonState, runs: number): { text: string; tone: 'neutral' | 'success' | 'warning' | 'danger'; tooltip: string } {
  switch (state.state) {
    case 'online':
      return { text: runs > 0 ? `Multica ${runs}` : 'Multica', tone: 'success', tooltip: runs > 0 ? `正在跑 ${runs} 个 Multica 任务` : '已连上 Multica，没有任务' }
    case 'connecting':
      return { text: 'Multica', tone: 'neutral', tooltip: '正在连接 Multica' }
    case 'offline':
      return { text: 'Multica 离线', tone: 'warning', tooltip: state.error.slice(0, 200) }
    case 'unauthorized':
      return { text: 'Multica 未登录', tone: 'danger', tooltip: 'Multica 的访问凭证失效了，请重新设置' }
    default:
      return { text: 'Multica', tone: 'neutral', tooltip: '还没有连接 Multica' }
  }
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const store = new Store(orca.storage, orca.secrets)
  const bots = createOrcaBots(createOrcaCall())

  const changed = () => {
    const runs = daemon?.active().length ?? 0
    orca.panels.post('changed', { runs })
    void orca.host
      .call('statusBar.update', { id: 'multica-bot', ...statusBar(daemon?.state ?? { state: 'off' }, runs) })
      .catch(() => {})
  }

  orca.panels.handle('overview', async (): Promise<Overview> => {
    const connection = await store.connection()
    const saved = await store.bindings()
    let orcaView: Overview['orca']
    let bindings: BindingView[] = saved.map((b) => ({ agentName: b.agentName, botName: b.botName, enabled: b.enabled, problem: null }))
    try {
      const [{ version }, list] = await Promise.all([bots.status(), bots.listBots()])
      orcaView = { ok: true, version, bots: list.bots.length }
      bindings = saved.map((b) => {
        const bot = list.bots.find((x) => x.id === b.botId)
        return {
          agentName: b.agentName,
          botName: bot?.name ?? b.botName,
          enabled: b.enabled,
          problem: !bot ? 'bot 已经不存在' : bot.paused ? 'bot 已暂停' : null
        }
      })
    } catch (error) {
      orcaView = { ok: false, error: (error as Error).message }
    }
    return {
      connection: connection ? { serverUrl: connection.serverUrl, enabled: connection.enabled } : null,
      daemon: daemon?.state ?? { state: 'off' },
      orca: orcaView,
      bindings,
      runs: (daemon?.active() ?? []).map(({ taskId, issueKey, agentName, botName, step, startedAt }) => ({ taskId, issueKey, agentName, botName, step, startedAt }))
    }
  })

  // 用户连接过并且没有断开，才会自己连上。
  const connection = await store.connection()
  const token = connection?.enabled ? await store.token() : null
  if (connection && token) {
    daemon = new Daemon({
      orca: bots,
      multica: createMultica({ serverUrl: connection.serverUrl, token }),
      store,
      workspaceId: connection.workspaceId,
      version: manifest.version,
      log: (message) => orca.log(message),
      onChange: changed
    })
    daemon.start()
  }
  changed()
}

export async function deactivate(): Promise<void> {
  await daemon?.stop()
  daemon = null
}
