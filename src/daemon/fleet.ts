// 管所有连接过的工作区：每个工作区一个 Daemon。用户在面板上做的设置也都落在这里。
import { checkServerUrl, createMultica, MulticaError, type Agent, type Multica, type Workspace } from '../multica/client.ts'
import type { Login } from '../multica/login.ts'
import type { OrcaBots } from '../orca/bots.ts'
import { createLock, Daemon, type DaemonState } from './daemon.ts'
import type { Binding, FoundWorkspaces, RunRecord, Store, WorkspaceLink } from './store.ts'
import type { Timing } from './timing.ts'

export interface FleetOptions {
  orca: OrcaBots
  store: Store
  version: string
  timing?: Timing
  readLocalLogin(): Promise<Login>
  log(message: string): void
  onChange(): void
}

export interface NewBinding {
  workspaceId: string
  /** 已有的 agent，或者新建一个的名字，二选一。 */
  agent: { id: string } | { name: string }
  botId: string
}

export class Fleet {
  private options: FleetOptions
  private daemons = new Map<string, { daemon: Daemon; multica: Multica }>()
  private openingChat = createLock()
  /** 改设置一次只做一件，免得互相覆盖。 */
  private changing = createLock()
  /** 上次用本机登录找到的工作区。 */
  private remembered: FoundWorkspaces | null = null
  /** 刚才登录得到的信息，只放在内存里。 */
  private login: { serverUrl: string; token: string; local: boolean; workspaces: Workspace[] } | null = null

  constructor(options: FleetOptions) {
    this.options = options
  }

  /** 连上所有用户连接过并且没有断开的工作区。 */
  async start(): Promise<void> {
    this.remembered = await this.options.store.found()
    for (const link of await this.options.store.workspaces()) {
      const token = link.enabled ? await this.options.store.token(link.workspaceId) : null
      if (token) this.run(link, token)
    }
  }

  async stop(): Promise<void> {
    await Promise.all([...this.daemons.values()].map(({ daemon }) => daemon.stop()))
    this.daemons.clear()
  }

  state(workspaceId: string): DaemonState {
    return this.daemons.get(workspaceId)?.daemon.state ?? { state: 'off' }
  }

  states(): DaemonState[] {
    return [...this.daemons.values()].map(({ daemon }) => daemon.state)
  }

  active(): RunRecord[] {
    return [...this.daemons.values()].flatMap(({ daemon }) => daemon.active())
  }

  private run(link: WorkspaceLink, token: string): void {
    const { orca, store, version, timing, log, onChange } = this.options
    const multica = createMultica({ serverUrl: link.serverUrl, token })
    const daemon = new Daemon({ orca, multica, store, workspaceId: link.workspaceId, version, timing, openingChat: this.openingChat, log, onChange })
    this.daemons.set(link.workspaceId, { daemon, multica })
    daemon.start()
  }

  private async halt(workspaceId: string): Promise<void> {
    const running = this.daemons.get(workspaceId)
    this.daemons.delete(workspaceId)
    await running?.daemon.stop()
  }

  // ── 工作区 ──────────────────────────────────────────────

  /** 登录并列出能连的工作区。manual 为空时用本机 multica 的登录。 */
  signIn(manual: Login | null): Promise<Workspace[]> {
    return this.changing(() => this.logIn(manual))
  }

  private async logIn(manual: Login | null): Promise<Workspace[]> {
    const found = manual ?? (await this.options.readLocalLogin())
    const serverUrl = checkServerUrl(found.serverUrl)
    const token = found.token.trim()
    if (!token) throw new Error('请填写访问凭证')
    const workspaces = await createMultica({ serverUrl, token }).workspaces()
    this.login = { serverUrl, token, local: manual === null, workspaces }
    // 手动填的凭证不保存，重新加载后没法接着连，所以也不记它找到的工作区。
    this.remembered = manual ? null : { serverUrl, workspaces }
    await this.options.store.saveFound(this.remembered)
    return workspaces
  }

  found(): Workspace[] {
    return this.login?.workspaces ?? this.remembered?.workspaces ?? []
  }

  connect(workspaceId: string): Promise<void> {
    return this.changing(async () => {
      const { store } = this.options
      const links = await store.workspaces()
      const old = links.find((w) => w.workspaceId === workspaceId)
      const saved = await store.token(workspaceId)
      const usable = old && saved && this.state(workspaceId).state !== 'unauthorized'
      // 上次是用本机登录的，插件重新加载过：再读一次本机登录，不用用户重新点登录。
      if (!usable && !this.login && this.remembered?.workspaces.some((w) => w.id === workspaceId)) await this.logIn(null)
      const fresh = this.login?.workspaces.find((w) => w.id === workspaceId)
      let link: WorkspaceLink
      let token: string
      if (usable) {
        link = { ...old, enabled: true }
        token = saved
      } else if (this.login && fresh) {
        link = { workspaceId, name: fresh.name, slug: fresh.slug, serverUrl: this.login.serverUrl, enabled: true }
        token = await this.workspaceToken(workspaceId)
      } else {
        throw new Error('请先登录 Multica，再连接这个工作区')
      }
      await this.halt(workspaceId)
      await store.saveToken(workspaceId, token)
      await store.saveWorkspaces(old ? links.map((w) => (w === old ? link : w)) : [...links, link])
      this.run(link, token)
      this.options.onChange()
    })
  }

  private async workspaceToken(workspaceId: string): Promise<string> {
    const { serverUrl, token, local } = this.login!
    try {
      return await createMultica({ serverUrl, token }).createToken(workspaceId, 'Orca Multica Bot')
    } catch (error) {
      // 手动填的凭证本来就只限一个工作区时，Multica 不让它再申请新的，直接用它就行。
      if (!local && error instanceof MulticaError && error.status === 403) return token
      throw error
    }
  }

  /** 不再领新任务。正在做的任务记录都留着，重新连接后接着等。 */
  disconnect(workspaceId: string): Promise<void> {
    return this.changing(async () => {
      const links = await this.options.store.workspaces()
      await this.options.store.saveWorkspaces(links.map((w) => (w.workspaceId === workspaceId ? { ...w, enabled: false } : w)))
      await this.halt(workspaceId)
      this.options.onChange()
    })
  }

  // ── agent 和 bot ────────────────────────────────────────

  private online(workspaceId: string): { multica: Multica; runtimeId: string } {
    const running = this.daemons.get(workspaceId)
    if (!running?.daemon.runtimeId) throw new Error('这个工作区还没有连上，请稍后再试')
    return { multica: running.multica, runtimeId: running.daemon.runtimeId }
  }

  /** 用这个插件的 runtime、还没有对应 bot 的 agent。别的 agent 不归这里管，不列出来。 */
  async agents(workspaceId: string): Promise<Agent[]> {
    const { multica, runtimeId } = this.online(workspaceId)
    const taken = new Set((await this.options.store.bindings()).map((b) => b.agentId))
    return (await multica.agents(workspaceId)).filter((a) => a.runtimeId === runtimeId && !taken.has(a.id))
  }

  addBinding(input: NewBinding): Promise<void> {
    return this.changing(async () => {
      const { store, orca } = this.options
      const { multica, runtimeId } = this.online(input.workspaceId)
      // 先确认 bot 在，再去 Multica 建 agent，免得留下没人管的 agent。
      const bot = (await orca.listBots()).bots.find((b) => b.id === input.botId)
      if (!bot) throw new Error('这个 Orca bot 已经不存在')
      const agent = 'id' in input.agent ? await this.existing(input.workspaceId, input.agent.id) : await this.create(multica, input.workspaceId, runtimeId, input.agent.name)
      const added: Binding = { workspaceId: input.workspaceId, agentId: agent.id, agentName: agent.name, botId: bot.id, botName: bot.name, enabled: true }
      await store.saveBindings([...(await store.bindings()).filter((b) => b.agentId !== agent.id), added])
      this.options.onChange()
    })
  }

  private async existing(workspaceId: string, agentId: string): Promise<Agent> {
    const agent = (await this.agents(workspaceId)).find((a) => a.id === agentId)
    if (!agent) throw new Error('这个 agent 已经不能选了，请重新选择')
    return agent
  }

  private async create(multica: Multica, workspaceId: string, runtimeId: string, rawName: string): Promise<Agent> {
    const name = rawName.trim()
    if (!name) throw new Error('请填写 agent 的名字')
    try {
      return await multica.createAgent(workspaceId, runtimeId, name)
    } catch (error) {
      if (error instanceof MulticaError && error.status === 409) throw new Error(`工作区里已经有叫「${name}」的 agent，请换个名字`)
      throw error
    }
  }

  setBindingEnabled(agentId: string, enabled: boolean): Promise<void> {
    return this.changeBindings((all) => all.map((b) => (b.agentId === agentId ? { ...b, enabled } : b)))
  }

  /** 只删对应关系，Multica 里的 agent 不动。 */
  removeBinding(agentId: string): Promise<void> {
    return this.changeBindings((all) => all.filter((b) => b.agentId !== agentId))
  }

  private changeBindings(change: (all: Binding[]) => Binding[]): Promise<void> {
    return this.changing(async () => {
      await this.options.store.saveBindings(change(await this.options.store.bindings()))
      this.options.onChange()
    })
  }
}
