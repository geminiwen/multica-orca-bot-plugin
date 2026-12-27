// 管所有连接过的工作区：每个工作区一个 Daemon。用户在面板上做的设置也都落在这里。
import { checkServerUrl, createMultica, MulticaError, type Agent, type Multica } from '../multica/client.ts'
import type { Login } from '../multica/login.ts'
import type { OrcaBots } from '../orca/bots.ts'
import { createLock, Daemon, type DaemonState } from './daemon.ts'
import { workspaceKey, type Binding, type FoundWorkspace, type RunRecord, type Store, type WorkspaceLink } from './store.ts'
import type { Timing } from './timing.ts'

export interface FleetOptions {
  orca: OrcaBots
  store: Store
  version: string
  timing?: Timing
  readLocalLogins(): Promise<Login[]>
  log(message: string): void
  onChange(): void
}

export interface NewBinding {
  /** 工作区的 key，不是 Multica 里的编号。 */
  workspaceId: string
  /** 已有的 agent，或者新建一个的名字，二选一。 */
  agent: { id: string } | { name: string }
  botId: string
}

/** 认工作区一律用 key（站点加编号），不同站点的编号相同也不会混。 */
const keyOf = (w: FoundWorkspace) => workspaceKey(w.serverUrl, w.id)
const unique = (all: FoundWorkspace[]) => [...new Map(all.map((w) => [keyOf(w), w])).values()]

export class Fleet {
  private options: FleetOptions
  private daemons = new Map<string, { daemon: Daemon; multica: Multica; workspaceId: string }>()
  private openingChat = createLock()
  /** 改设置一次只做一件，免得互相覆盖。 */
  private changing = createLock()
  /** 用本机登录找到的工作区，会存下来。 */
  private local: FoundWorkspace[] = []
  /** 用手动填的凭证找到的工作区，只放在内存里，重新加载后要重新填。 */
  private manual: FoundWorkspace[] = []
  /** 工作区的 key → 能打开它的登录凭证。只放在内存里。 */
  private logins = new Map<string, Login & { local: boolean }>()

  constructor(options: FleetOptions) {
    this.options = options
  }

  /** 连上所有用户连接过并且没有断开的工作区。 */
  async start(): Promise<void> {
    const { store } = this.options
    await store.migrate()
    this.local = await store.found()
    for (const link of await store.workspaces()) {
      const token = link.enabled ? await store.workspace(link.key).token() : null
      if (token) this.run(link, token)
    }
  }

  async stop(): Promise<void> {
    await Promise.all([...this.daemons.values()].map(({ daemon }) => daemon.stop()))
    this.daemons.clear()
  }

  state(key: string): DaemonState {
    return this.daemons.get(key)?.daemon.state ?? { state: 'off' }
  }

  states(): DaemonState[] {
    return [...this.daemons.values()].map(({ daemon }) => daemon.state)
  }

  active(): { key: string; run: RunRecord }[] {
    return [...this.daemons].flatMap(([key, { daemon }]) => daemon.active().map((run) => ({ key, run })))
  }

  private run(link: WorkspaceLink, token: string): void {
    const { orca, store, version, timing, log, onChange } = this.options
    const multica = createMultica({ serverUrl: link.serverUrl, token })
    const daemon = new Daemon({ orca, multica, store: store.workspace(link.key), workspaceId: link.workspaceId, version, timing, openingChat: this.openingChat, log, onChange })
    this.daemons.set(link.key, { daemon, multica, workspaceId: link.workspaceId })
    daemon.start()
  }

  private async halt(key: string): Promise<void> {
    const running = this.daemons.get(key)
    this.daemons.delete(key)
    await running?.daemon.stop()
  }

  // ── 工作区 ──────────────────────────────────────────────

  /** 登录并找出能连的工作区，返回找到几个。manual 为空时用本机的登录，可能有好几个站点。 */
  signIn(manual: Login | null): Promise<number> {
    return this.changing(async () => {
      if (!manual) return this.signInLocal()
      const found = await this.look(manual, false)
      const { serverUrl } = found.login
      // 同一个站点再填一次就是换凭证；别的站点不受影响。
      this.manual = [...this.manual.filter((w) => w.serverUrl !== serverUrl), ...found.workspaces]
      return found.workspaces.length
    })
  }

  private async signInLocal(): Promise<number> {
    const results = await Promise.allSettled((await this.options.readLocalLogins()).map((login) => this.look(login, true)))
    const found = results.flatMap((r) => (r.status === 'fulfilled' ? r.value.workspaces : []))
    const failed = results.find((r) => r.status === 'rejected')
    if (!failed || found.length > 0) {
      // 两个登录可能看到同一个工作区，只留一个。
      this.local = unique(found)
      await this.options.store.saveFound(this.local)
    }
    // 能登录的已经记下来了，再说明哪个没登上。
    if (failed) throw failed.reason
    return this.local.length
  }

  private async look(input: Login, local: boolean): Promise<{ login: Login; workspaces: FoundWorkspace[] }> {
    const login = { serverUrl: checkServerUrl(input.serverUrl), token: input.token.trim() }
    if (!login.token) throw new Error('请填写访问凭证')
    try {
      const workspaces = (await createMultica(login).workspaces()).map((w) => ({ ...w, serverUrl: login.serverUrl }))
      for (const w of workspaces) this.logins.set(keyOf(w), { ...login, local })
      return { login, workspaces }
    } catch (error) {
      throw new Error(`登录 ${new URL(login.serverUrl).host} 没有成功：${(error as Error).message}`)
    }
  }

  /** id 换成 key，面板上只用它认工作区。 */
  found(): FoundWorkspace[] {
    return this.known().map((w) => ({ ...w, id: keyOf(w) }))
  }

  private known(): FoundWorkspace[] {
    return unique([...this.local, ...this.manual])
  }

  connect(key: string): Promise<void> {
    return this.changing(async () => {
      const { store } = this.options
      const links = await store.workspaces()
      const old = links.find((w) => w.key === key)
      const saved = await store.workspace(key).token()
      let link: WorkspaceLink
      let token: string
      if (old && saved && this.state(key).state !== 'unauthorized') {
        link = { ...old, enabled: true }
        token = saved
      } else {
        // 插件重新加载过：再读一次本机登录，不用用户重新点登录。别的站点登不上不要紧，看下面有没有这个工作区的。
        const remembered = this.local.some((w) => keyOf(w) === key)
        if (!this.logins.has(key) && remembered) await this.signInLocal().catch(() => {})
        const login = this.logins.get(key)
        const fresh = this.known().find((w) => keyOf(w) === key)
        if (!login || !fresh) {
          const site = old ?? fresh
          throw new Error(site ? `请先重新登录 ${new URL(site.serverUrl).host}` : '请先登录 Multica，再连接这个工作区')
        }
        link = { key, workspaceId: fresh.id, name: fresh.name, slug: fresh.slug, serverUrl: login.serverUrl, enabled: true }
        token = await this.workspaceToken(fresh.id, login)
      }
      await this.halt(key)
      await store.workspace(key).saveToken(token)
      await store.saveWorkspaces(old ? links.map((w) => (w === old ? link : w)) : [...links, link])
      this.run(link, token)
      this.options.onChange()
    })
  }

  private async workspaceToken(workspaceId: string, { serverUrl, token, local }: Login & { local: boolean }): Promise<string> {
    try {
      return await createMultica({ serverUrl, token }).createToken(workspaceId, 'Orca Multica Bot')
    } catch (error) {
      // 手动填的凭证本来就只限一个工作区时，Multica 不让它再申请新的，直接用它就行。
      if (!local && error instanceof MulticaError && error.status === 403) return token
      throw error
    }
  }

  /** 不再领新任务。正在做的任务记录都留着，重新连接后接着等。 */
  disconnect(key: string): Promise<void> {
    return this.changing(async () => {
      const links = await this.options.store.workspaces()
      await this.options.store.saveWorkspaces(links.map((w) => (w.key === key ? { ...w, enabled: false } : w)))
      await this.halt(key)
      this.options.onChange()
    })
  }

  // ── agent 和 bot ────────────────────────────────────────

  private online(key: string): { multica: Multica; runtimeId: string; workspaceId: string } {
    const running = this.daemons.get(key)
    if (!running?.daemon.runtimeId) throw new Error('这个工作区还没有连上，请稍后再试')
    return { multica: running.multica, runtimeId: running.daemon.runtimeId, workspaceId: running.workspaceId }
  }

  /** 用这个插件的 runtime、还没有对应 bot 的 agent。别的 agent 不归这里管，不列出来。 */
  async agents(key: string): Promise<Agent[]> {
    const { multica, runtimeId, workspaceId } = this.online(key)
    const taken = new Set((await this.options.store.workspace(key).bindings()).map((b) => b.agentId))
    return (await multica.agents(workspaceId)).filter((a) => a.runtimeId === runtimeId && !taken.has(a.id))
  }

  addBinding({ workspaceId: key, agent: chosen, botId }: NewBinding): Promise<void> {
    return this.changing(async () => {
      this.online(key)
      // 先确认 bot 在，再去 Multica 建 agent，免得留下没人管的 agent。
      const bot = (await this.options.orca.listBots()).bots.find((b) => b.id === botId)
      if (!bot) throw new Error('这个 Orca bot 已经不存在')
      const agent = 'id' in chosen ? await this.existing(key, chosen.id) : await this.create(key, chosen.name)
      const store = this.options.store.workspace(key)
      const added: Binding = { agentId: agent.id, agentName: agent.name, botId: bot.id, botName: bot.name, enabled: true }
      await store.saveBindings([...(await store.bindings()).filter((b) => b.agentId !== agent.id), added])
      this.options.onChange()
    })
  }

  private async existing(key: string, agentId: string): Promise<Agent> {
    const agent = (await this.agents(key)).find((a) => a.id === agentId)
    if (!agent) throw new Error('这个 agent 已经不能选了，请重新选择')
    return agent
  }

  private async create(key: string, rawName: string): Promise<Agent> {
    const { multica, runtimeId, workspaceId } = this.online(key)
    const name = rawName.trim()
    if (!name) throw new Error('请填写 agent 的名字')
    try {
      return await multica.createAgent(workspaceId, runtimeId, name)
    } catch (error) {
      if (error instanceof MulticaError && error.status === 409) throw new Error(`工作区里已经有叫「${name}」的 agent，请换个名字`)
      throw error
    }
  }

  setBindingEnabled(key: string, agentId: string, enabled: boolean): Promise<void> {
    return this.changeBindings(key, (all) => all.map((b) => (b.agentId === agentId ? { ...b, enabled } : b)))
  }

  /** 只删对应关系，Multica 里的 agent 不动。 */
  removeBinding(key: string, agentId: string): Promise<void> {
    return this.changeBindings(key, (all) => all.filter((b) => b.agentId !== agentId))
  }

  private changeBindings(key: string, change: (all: Binding[]) => Binding[]): Promise<void> {
    return this.changing(async () => {
      const store = this.options.store.workspace(key)
      await store.saveBindings(change(await store.bindings()))
      this.options.onChange()
    })
  }
}
