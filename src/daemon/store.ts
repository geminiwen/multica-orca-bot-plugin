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

export interface Connection {
  serverUrl: string
  workspaceId: string
  /** 用户点过「连接」并且没有断开。 */
  enabled: boolean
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

export class Store {
  private data: KeyValueList
  private secrets: KeyValue
  /** 对应关系的读改写排队做，两个任务同时开始时不会互相覆盖。 */
  private chatsQueue: Promise<unknown> = Promise.resolve()

  constructor(data: KeyValueList, secrets: KeyValue) {
    this.data = data
    this.secrets = secrets
  }

  async connection(): Promise<Connection | null> {
    return ((await this.data.get('connection')) as Connection | null) ?? null
  }

  async token(): Promise<string | null> {
    return ((await this.secrets.get('token')) as string | null) ?? null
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

  async runs(): Promise<RunRecord[]> {
    const keys = (await this.data.keys()).filter((key) => key.startsWith('run:'))
    const all = await Promise.all(keys.map((key) => this.data.get(key)))
    return (all as (RunRecord | null)[]).filter((run): run is RunRecord => run !== null)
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

  async forgetRun(taskId: string): Promise<void> {
    await this.secrets.delete(`task:${taskId}`)
    await this.data.delete(`run:${taskId}`)
  }
}
