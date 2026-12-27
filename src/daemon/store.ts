// 插件要记住的东西。普通数据放插件存储，凭证放插件的加密存储。
import { createHash, randomBytes, randomUUID } from 'node:crypto'

export interface KeyValue {
  get(key: string): Promise<unknown>
  set(key: string, value: any): Promise<void>
  delete(key: string): Promise<void>
}

export interface KeyValueList extends KeyValue {
  keys(): Promise<string[]>
}

/**
 * 站点加工作区合起来算出的编号。不同站点可能有相同的工作区、agent、issue 编号（例如一个站点是从另一个复制的），
 * 所以插件里不单独用 Multica 的编号认工作区。
 */
export function workspaceKey(serverUrl: string, workspaceId: string): string {
  return createHash('sha256').update(`${serverUrl}\n${workspaceId}`).digest('hex').slice(0, 16)
}

/** 一个连接过的 Multica 工作区。每个工作区有自己的凭证和 runtime。 */
export interface WorkspaceLink {
  /** 插件里用的编号，见 workspaceKey。 */
  key: string
  /** Multica 里的编号，只有和这个站点说话时才用。 */
  workspaceId: string
  name: string
  slug: string
  serverUrl: string
  /** 用户点过「连接」并且没有断开。 */
  enabled: boolean
}

/** 登录以后看到的工作区，可能来自几个站点。 */
export interface FoundWorkspace {
  id: string
  name: string
  slug: string
  serverUrl: string
}

export interface Binding {
  agentId: string
  agentName: string
  botId: string
  botName: string
  enabled: boolean
}

/** 同一个 agent 在同一个 issue 上一直用的那个聊天。 */
export interface ChatLink {
  botId: string
  chatId: string
  at: number
}

/** 一个正在跑的任务。只存编号和名字，不存 issue 内容，凭证另放。 */
export interface RunRecord {
  taskId: string
  runtimeId: string
  dispatchedAt: string
  agentId: string
  agentName: string
  issueId: string
  issueKey: string
  botId: string
  botName: string
  chatId: string | null
  /** 任务消息已经被 bot 的聊天收下。 */
  sent: boolean
  /** 完成标记里的随机编号。 */
  nonce: string
  /** 三种消息各自固定的请求编号，重发不会重复。 */
  sendId: string
  askId: string
  stopId: string
  /** 已经问过一次「做完没有」。 */
  asked: boolean
  startedAt: number
  seq: number
  /** 面板和 Multica 上显示的进度。 */
  step: string
  ending: null | 'cancelled' | 'lost' | 'timeout'
}

/** 已经定下来、还没交上去的结果。 */
export interface Outcome {
  ok: boolean
  text: string
  /** 失败时给 Multica 的原因代号。 */
  reason: string
}

export function newRun(input: Pick<RunRecord, 'taskId' | 'runtimeId' | 'dispatchedAt' | 'agentId' | 'agentName' | 'issueId' | 'issueKey'>): RunRecord {
  return {
    ...input,
    botId: '',
    botName: '',
    chatId: null,
    sent: false,
    nonce: randomBytes(6).toString('hex'),
    sendId: randomUUID(),
    askId: randomUUID(),
    stopId: randomUUID(),
    asked: false,
    startedAt: Date.now(),
    seq: 0,
    step: '准备中',
    ending: null
  }
}

const MAX_CHATS = 1000

/** 一个工作区自己的数据。拿到它的代码看不到别的工作区和别的站点。 */
export class WorkspaceStore {
  private data: KeyValueList
  private secrets: KeyValue
  private prefix: string
  /** 聊天记录的读改写排队做，两个任务同时开始时不会互相覆盖。 */
  private chatsQueue: Promise<unknown> = Promise.resolve()

  constructor(data: KeyValueList, secrets: KeyValue, key: string) {
    this.data = data
    this.secrets = secrets
    this.prefix = `ws:${key}:`
  }

  private secret(name: string): Promise<string | null> {
    return this.secrets.get(this.prefix + name) as Promise<string | null>
  }

  token(): Promise<string | null> {
    return this.secret('token')
  }

  saveToken(token: string): Promise<void> {
    return this.secrets.set(`${this.prefix}token`, token)
  }

  /** 向这个工作区登记用的 daemon 编号，第一次用时生成，以后不变。 */
  async daemonId(): Promise<string> {
    const saved = await this.data.get(`${this.prefix}daemonId`)
    if (typeof saved === 'string' && saved) return saved
    const id = randomUUID()
    await this.saveDaemonId(id)
    return id
  }

  saveDaemonId(id: string): Promise<void> {
    return this.data.set(`${this.prefix}daemonId`, id)
  }

  async bindings(): Promise<Binding[]> {
    const saved = await this.data.get(`${this.prefix}bindings`)
    return Array.isArray(saved) ? (saved as Binding[]) : []
  }

  saveBindings(bindings: Binding[]): Promise<void> {
    return this.data.set(`${this.prefix}bindings`, bindings)
  }

  private async chats(): Promise<Record<string, ChatLink>> {
    return ((await this.data.get(`${this.prefix}chats`)) as Record<string, ChatLink> | null) ?? {}
  }

  async chat(agentId: string, issueId: string): Promise<ChatLink | null> {
    await this.chatsQueue
    return (await this.chats())[`${agentId}:${issueId}`] ?? null
  }

  saveChat(agentId: string, issueId: string, link: ChatLink): Promise<void> {
    const job = this.chatsQueue.then(async () => {
      const all = { ...(await this.chats()), [`${agentId}:${issueId}`]: link }
      const kept = Object.entries(all).sort((a, b) => b[1].at - a[1].at).slice(0, MAX_CHATS)
      await this.data.set(`${this.prefix}chats`, Object.fromEntries(kept))
    })
    this.chatsQueue = job.catch(() => {})
    return job
  }

  async runs(): Promise<RunRecord[]> {
    const keys = (await this.data.keys()).filter((key) => key.startsWith(`${this.prefix}run:`))
    const all = await Promise.all(keys.map((key) => this.data.get(key)))
    return (all as (RunRecord | null)[]).filter((run): run is RunRecord => run !== null)
  }

  saveRun(run: RunRecord): Promise<void> {
    return this.data.set(`${this.prefix}run:${run.taskId}`, { ...run })
  }

  taskToken(taskId: string): Promise<string | null> {
    return this.secret(`task:${taskId}`)
  }

  saveTaskToken(taskId: string, token: string): Promise<void> {
    return this.secrets.set(`${this.prefix}task:${taskId}`, token)
  }

  /** 结果里有 issue 的内容，所以也放加密存储。 */
  async outcome(taskId: string): Promise<Outcome | null> {
    const saved = await this.secret(`result:${taskId}`)
    return saved ? (JSON.parse(saved) as Outcome) : null
  }

  saveOutcome(taskId: string, outcome: Outcome): Promise<void> {
    return this.secrets.set(`${this.prefix}result:${taskId}`, JSON.stringify(outcome))
  }

  async forgetRun(taskId: string): Promise<void> {
    await this.secrets.delete(`${this.prefix}result:${taskId}`)
    await this.secrets.delete(`${this.prefix}task:${taskId}`)
    await this.data.delete(`${this.prefix}run:${taskId}`)
  }
}

export class Store {
  private data: KeyValueList
  private secrets: KeyValue
  private scopes = new Map<string, WorkspaceStore>()

  constructor(data: KeyValueList, secrets: KeyValue) {
    this.data = data
    this.secrets = secrets
  }

  workspace(key: string): WorkspaceStore {
    let scope = this.scopes.get(key)
    if (!scope) this.scopes.set(key, (scope = new WorkspaceStore(this.data, this.secrets, key)))
    return scope
  }

  async workspaces(): Promise<WorkspaceLink[]> {
    const saved = await this.data.get('workspaces')
    return Array.isArray(saved) ? (saved as WorkspaceLink[]) : []
  }

  saveWorkspaces(links: WorkspaceLink[]): Promise<void> {
    return this.data.set('workspaces', links)
  }

  /** 用本机登录找到的工作区，只有名字和编号，没有凭证。插件重新加载后面板还能接着选。 */
  async found(): Promise<FoundWorkspace[]> {
    const saved = await this.data.get('found')
    return Array.isArray(saved) ? (saved as FoundWorkspace[]) : []
  }

  saveFound(found: FoundWorkspace[]): Promise<void> {
    return this.data.set('found', found)
  }

  /** 把 2026-12-28 以前混在一起存的数据分到各个工作区。daemon 编号要沿用，否则 Multica 里的 agent 会找不到原来的 runtime。 */
  async migrate(): Promise<void> {
    const links = await this.workspaces()
    if (links.every((link) => link.key)) return
    const { data, secrets } = this
    const daemonId = (await data.get('daemonId')) as string | null
    const bindings = ((await data.get('bindings')) ?? []) as (Binding & { workspaceId: string })[]
    const chats = ((await data.get('chats')) ?? {}) as Record<string, ChatLink>
    const runKeys = (await data.keys()).filter((key) => key.startsWith('run:'))
    const runs = (await Promise.all(runKeys.map((key) => data.get(key)))) as (RunRecord & { workspaceId: string })[]
    const moved: WorkspaceLink[] = []
    for (const link of links) {
      const key = workspaceKey(link.serverUrl, link.workspaceId)
      const scope = this.workspace(key)
      const token = (await secrets.get(`token:${link.workspaceId}`)) as string | null
      if (token) await scope.saveToken(token)
      if (daemonId) await scope.saveDaemonId(daemonId)
      const mine = bindings.filter((b) => b.workspaceId === link.workspaceId)
      await scope.saveBindings(mine.map(({ agentId, agentName, botId, botName, enabled }) => ({ agentId, agentName, botId, botName, enabled })))
      for (const [name, chat] of Object.entries(chats)) {
        const [agentId, issueId] = name.split(':')
        if (mine.some((b) => b.agentId === agentId)) await scope.saveChat(agentId, issueId, chat)
      }
      for (const run of runs.filter((r) => r.workspaceId === link.workspaceId)) {
        const taskToken = (await secrets.get(`task:${run.taskId}`)) as string | null
        const outcome = (await secrets.get(`result:${run.taskId}`)) as string | null
        if (taskToken) await scope.saveTaskToken(run.taskId, taskToken)
        if (outcome) await scope.saveOutcome(run.taskId, JSON.parse(outcome))
        await scope.saveRun(run)
      }
      moved.push({ ...link, key })
    }
    await this.saveWorkspaces(moved)
    for (const link of links) await secrets.delete(`token:${link.workspaceId}`)
    for (const run of runs) for (const kind of ['task', 'result']) await secrets.delete(`${kind}:${run.taskId}`)
    for (const key of [...runKeys, 'daemonId', 'bindings', 'chats']) await data.delete(key)
  }
}
