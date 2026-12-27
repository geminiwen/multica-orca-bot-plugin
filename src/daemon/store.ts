// 插件要记住的东西。普通数据放插件存储，凭证放插件的加密存储。
import { randomBytes, randomUUID } from 'node:crypto'

export interface KeyValue {
  get(key: string): Promise<unknown>
  set(key: string, value: any): Promise<void>
  delete(key: string): Promise<void>
}

export interface KeyValueList extends KeyValue {
  keys(): Promise<string[]>
}

/** 一个连接过的 Multica 工作区。每个工作区有自己的凭证和 runtime。 */
export interface WorkspaceLink {
  workspaceId: string
  name: string
  slug: string
  serverUrl: string
  /** 用户点过「连接」并且没有断开。 */
  enabled: boolean
}

export interface FoundWorkspaces {
  serverUrl: string
  workspaces: { id: string; name: string; slug: string }[]
}

export interface Binding {
  workspaceId: string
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
  workspaceId: string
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

export function newRun(input: Pick<RunRecord, 'taskId' | 'workspaceId' | 'runtimeId' | 'dispatchedAt' | 'agentId' | 'agentName' | 'issueId' | 'issueKey'>): RunRecord {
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

export class Store {
  private data: KeyValueList
  private secrets: KeyValue
  /** 对应关系的读改写排队做，两个任务同时开始时不会互相覆盖。 */
  private chatsQueue: Promise<unknown> = Promise.resolve()

  constructor(data: KeyValueList, secrets: KeyValue) {
    this.data = data
    this.secrets = secrets
  }

  async workspaces(): Promise<WorkspaceLink[]> {
    const saved = await this.data.get('workspaces')
    return Array.isArray(saved) ? (saved as WorkspaceLink[]) : []
  }

  saveWorkspaces(links: WorkspaceLink[]): Promise<void> {
    return this.data.set('workspaces', links)
  }

  /** 用本机登录找到的工作区，只有名字和编号，没有凭证。插件重新加载后面板还能接着选。 */
  async found(): Promise<FoundWorkspaces | null> {
    return ((await this.data.get('found')) as FoundWorkspaces | null) ?? null
  }

  saveFound(found: FoundWorkspaces | null): Promise<void> {
    return found ? this.data.set('found', found) : this.data.delete('found')
  }

  async token(workspaceId: string): Promise<string | null> {
    return ((await this.secrets.get(`token:${workspaceId}`)) as string | null) ?? null
  }

  saveToken(workspaceId: string, token: string): Promise<void> {
    return this.secrets.set(`token:${workspaceId}`, token)
  }

  /** 本插件自己的 daemon 编号，第一次用时生成，以后不变。 */
  async daemonId(): Promise<string> {
    const saved = await this.data.get('daemonId')
    if (typeof saved === 'string' && saved) return saved
    const id = randomUUID()
    await this.data.set('daemonId', id)
    return id
  }

  async bindings(): Promise<Binding[]> {
    const saved = await this.data.get('bindings')
    return Array.isArray(saved) ? (saved as Binding[]) : []
  }

  saveBindings(bindings: Binding[]): Promise<void> {
    return this.data.set('bindings', bindings)
  }

  private async chats(): Promise<Record<string, ChatLink>> {
    return ((await this.data.get('chats')) as Record<string, ChatLink> | null) ?? {}
  }

  async chat(agentId: string, issueId: string): Promise<ChatLink | null> {
    await this.chatsQueue
    return (await this.chats())[`${agentId}:${issueId}`] ?? null
  }

  saveChat(agentId: string, issueId: string, link: ChatLink): Promise<void> {
    const job = this.chatsQueue.then(async () => {
      const all = { ...(await this.chats()), [`${agentId}:${issueId}`]: link }
      const kept = Object.entries(all).sort((a, b) => b[1].at - a[1].at).slice(0, MAX_CHATS)
      await this.data.set('chats', Object.fromEntries(kept))
    })
    this.chatsQueue = job.catch(() => {})
    return job
  }

  async runs(workspaceId: string): Promise<RunRecord[]> {
    const keys = (await this.data.keys()).filter((key) => key.startsWith('run:'))
    const all = await Promise.all(keys.map((key) => this.data.get(key)))
    return (all as (RunRecord | null)[]).filter((run): run is RunRecord => run?.workspaceId === workspaceId)
  }

  saveRun(run: RunRecord): Promise<void> {
    return this.data.set(`run:${run.taskId}`, { ...run })
  }

  taskToken(taskId: string): Promise<string | null> {
    return this.secrets.get(`task:${taskId}`) as Promise<string | null>
  }

  saveTaskToken(taskId: string, token: string): Promise<void> {
    return this.secrets.set(`task:${taskId}`, token)
  }

  /** 结果里有 issue 的内容，所以也放加密存储。 */
  async outcome(taskId: string): Promise<Outcome | null> {
    const saved = (await this.secrets.get(`result:${taskId}`)) as string | null
    return saved ? (JSON.parse(saved) as Outcome) : null
  }

  saveOutcome(taskId: string, outcome: Outcome): Promise<void> {
    return this.secrets.set(`result:${taskId}`, JSON.stringify(outcome))
  }

  async forgetRun(taskId: string): Promise<void> {
    await this.secrets.delete(`result:${taskId}`)
    await this.secrets.delete(`task:${taskId}`)
    await this.data.delete(`run:${taskId}`)
  }
}
