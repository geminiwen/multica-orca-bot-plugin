// 插件后台。清单里有状态栏项目，所以 Orca 会让它一直开着，daemon 就跑在这里面。
import type { OrcaWorkerApi } from 'orca/worker'
import manifest from '../orca-plugin.json' with { type: 'json' }
import type { DaemonState } from './daemon/daemon.ts'
import { Fleet } from './daemon/fleet.ts'
import { Store } from './daemon/store.ts'
import { readLocalLogins } from './multica/login.ts'
import { createOrcaBots } from './orca/bots.ts'
import { createOrcaCall } from './orca/socket.ts'
import type { Answer, Overview } from './protocol.ts'

let fleet: Fleet | null = null

type Status = { text: string; tone: 'neutral' | 'success' | 'warning' | 'danger'; tooltip: string }

/** 几个工作区里，显示最需要用户注意的那个。 */
export function statusBar(states: DaemonState[], runs: number): Status {
  const offline = states.find((s) => s.state === 'offline')
  if (states.some((s) => s.state === 'unauthorized')) return { text: 'Multica 未登录', tone: 'danger', tooltip: '有工作区的访问凭证失效了，请在面板里重新登录' }
  if (offline) return { text: 'Multica 离线', tone: 'warning', tooltip: offline.error.slice(0, 200) }
  if (states.some((s) => s.state === 'connecting')) return { text: 'Multica', tone: 'neutral', tooltip: '正在连接 Multica' }
  if (states.some((s) => s.state === 'online')) {
    return { text: runs > 0 ? `Multica ${runs}` : 'Multica', tone: 'success', tooltip: runs > 0 ? `正在跑 ${runs} 个 Multica 任务` : '已连上 Multica，没有任务' }
  }
  return { text: 'Multica', tone: 'neutral', tooltip: '还没有连接 Multica' }
}

async function answer<T>(job: Promise<T>): Promise<Answer<T>> {
  try {
    return { ok: true, value: await job }
  } catch (error) {
    return { ok: false, error: (error as Error).message }
  }
}

const done = (job: Promise<void>): Promise<Answer> => answer(job.then(() => null))

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const store = new Store(orca.storage, orca.secrets)
  const bots = createOrcaBots(createOrcaCall())

  const changed = () => {
    const runs = current.active().length
    orca.panels.post('changed', { runs })
    void orca.host.call('statusBar.update', { id: 'multica-bot', ...statusBar(current.states(), runs) }).catch(() => {})
  }
  const current = new Fleet({ orca: bots, store, version: manifest.version, readLocalLogins, log: (message) => orca.log(message), onChange: changed })
  fleet = current

  orca.panels.handle('overview', async (): Promise<Overview> => {
    const links = await store.workspaces()
    const saved = (await Promise.all(links.map(async (w) => (await store.workspace(w.key).bindings()).map((b) => ({ ...b, workspace: w }))))).flat()
    const orcaView: Overview['orca'] = await bots.listBots().then(
      (list) => ({ ok: true as const, bots: list.bots.map(({ id, name, paused }) => ({ id, name, paused })) }),
      (error) => ({ ok: false as const, error: (error as Error).message })
    )
    return {
      orca: orcaView,
      workspaces: links.map((w) => ({ id: w.key, name: w.name, slug: w.slug, serverUrl: w.serverUrl, enabled: w.enabled, daemon: current.state(w.key) })),
      available: current.found().filter((w) => !links.some((link) => link.key === w.id)),
      bindings: saved.map((b) => {
        const bot = orcaView.ok ? orcaView.bots.find((x) => x.id === b.botId) : null
        return {
          agentId: b.agentId,
          agentName: b.agentName,
          workspaceId: b.workspace.key,
          workspaceName: b.workspace.name,
          botName: bot?.name ?? b.botName,
          enabled: b.enabled,
          problem: bot === undefined ? 'bot 已经不存在' : bot?.paused ? 'bot 已暂停' : null
        }
      }),
      runs: current.active().map(({ key, run: r }) => ({
        taskId: r.taskId, issueKey: r.issueKey, agentName: r.agentName, botName: r.botName, workspaceName: links.find((w) => w.key === key)?.name ?? '', step: r.step, startedAt: r.startedAt
      }))
    }
  })
  orca.panels.handle('login', (input) => answer(current.signIn(input)))
  orca.panels.handle('workspace.connect', ({ workspaceId }) => done(current.connect(workspaceId)))
  orca.panels.handle('workspace.disconnect', ({ workspaceId }) => done(current.disconnect(workspaceId)))
  orca.panels.handle('agents', ({ workspaceId }) => answer(current.agents(workspaceId).then((all) => all.map(({ id, name }) => ({ id, name })))))
  orca.panels.handle('binding.add', (input) => done(current.addBinding(input)))
  orca.panels.handle('binding.enable', ({ workspaceId, agentId, enabled }) => done(current.setBindingEnabled(workspaceId, agentId, enabled)))
  orca.panels.handle('binding.remove', ({ workspaceId, agentId }) => done(current.removeBinding(workspaceId, agentId)))

  await current.start()
  changed()
}

export async function deactivate(): Promise<void> {
  await fleet?.stop()
  fleet = null
}
