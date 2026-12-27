// 所有对 Orca 内部接口的调用都在这个文件里。Orca 升级后要是对不上，只改这里，而且会明确报错，不会猜。
import { randomUUID } from 'node:crypto'
import { OrcaError, type OrcaCall } from './socket.ts'

export interface Bot {
  id: string
  name: string
  agent: string | null
  paused: boolean
}

export interface BotList {
  bots: Bot[]
  /** Orca 里的 bot 总开关。 */
  enabled: boolean
}

/** bot 聊天此刻的样子，只取判断「做完没有」需要的部分。 */
export interface ChatState {
  /** 正在跑一轮，或者有消息马上要处理。 */
  working: boolean
  /** 在等人处理：批准操作，或回答问题。 */
  waitingFor: 'approval' | 'question' | null
  queued: number
  /** 排队的消息被暂停了（人按过停止、上一轮失败、Orca 重启过），不会自己继续。 */
  queuePaused: boolean
  /** Orca 重启打断了它，要等人点「恢复」才会接着跑。 */
  needsResume: boolean
  background: boolean
  /** 最近一轮的结局。 */
  lastTurn: 'running' | 'success' | 'failure' | 'cancellation' | 'unknown' | 'none'
  /** 这次任务开始以后，bot 自己（不是它的子 agent）最近几条回答的全文，新的在前。正在跑的时候不取，是空的。 */
  replies: string[]
}

export interface Workers {
  running: number
  /** Orca 重启打断了它们，要等人点「恢复」。这时 Orca 可能已经把它们标成停止。 */
  toResume: number
}

export interface OrcaBots {
  status(): Promise<{ version: string | null }>
  listBots(): Promise<BotList>
  openChat(botId: string): Promise<string>
  /**
   * interrupt：插进正在跑的那一轮；否则排在后面。requestId 相同的重发不会重复。
   * 返回真正收下消息的聊天编号：用户清空过对话时，会是接在后面的新聊天。
   */
  send(chatId: string, text: string, requestId: string, interrupt?: boolean): Promise<string>
  /** 这个编号的消息以前交给过 Orca 没有。只查，不发。 */
  wasSent(chatId: string, requestId: string): Promise<boolean>
  /** since：只取这段文字所在的那条消息之后的回答。 */
  chatState(chatId: string, since: string): Promise<ChatState>
  /** 这个聊天派出去、还没有结束的 agent。 */
  workers(chatId: string): Promise<Workers>
}

export const newRequestId = (): string => randomUUID()

type Json = Record<string, any>

function shape(method: string, detail: string): OrcaError {
  return new OrcaError(
    'unexpected_shape',
    `Orca 的 ${method} 接口返回的内容和插件预期的不一样（${detail}），可能是 Orca 升级后接口变了`,
    false
  )
}

function object(method: string, value: unknown, detail = '不是对象'): Json {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw shape(method, detail)
  return value as Json
}

function messageText(item: Json): string {
  const blocks = Array.isArray(item.body?.blocks) ? item.body.blocks : []
  return blocks
    .filter((block: Json) => block?.type === 'text' && typeof block.text === 'string')
    .map((block: Json) => block.text)
    .join('\n\n')
}

export function createOrcaBots(call: OrcaCall): OrcaBots {
  const lastTurnOf = (page: Json): ChatState['lastTurn'] => {
    const turn = page.latestTurn?.turn
    if (!turn) return 'none'
    if (turn.state === 'running') return 'running'
    if (turn.outcome === 'success' || turn.outcome === 'failure' || turn.outcome === 'cancellation') return turn.outcome
    return turn.state === 'interrupted' ? 'cancellation' : 'unknown'
  }

  /** Orca 重启后在等人点恢复的聊天和 agent。只是列出来，不会触发恢复。 */
  async function toResume(): Promise<Set<unknown>> {
    const method = 'agentSession.restartResumable'
    const { sessions } = object(method, await call(method, {}))
    if (!Array.isArray(sessions)) throw shape(method, '没有 sessions')
    return new Set(sessions.map((s: Json) => s?.sessionId))
  }

  return {
    async status() {
      const result = object('status.get', await call('status.get', {}, { timeoutMs: 10_000 }))
      return { version: typeof result.appVersion === 'string' ? result.appVersion : null }
    },

    async listBots() {
      const result = object('bots.list', await call('bots.list'))
      if (!Array.isArray(result.bots)) throw shape('bots.list', '没有 bots')
      return {
        enabled: result.botsEnabled !== false,
        bots: result.bots.map((bot: Json) => {
          if (typeof bot?.id !== 'string' || typeof bot?.name !== 'string') throw shape('bots.list', 'bot 没有编号或名字')
          return { id: bot.id, name: bot.name, agent: typeof bot.agent === 'string' ? bot.agent : null, paused: bot.paused === true }
        })
      }
    },

    async openChat(botId) {
      const result = object('bots.session.start', await call('bots.session.start', { botId }, { timeoutMs: 60_000 }))
      if (typeof result.sessionId !== 'string' || !result.sessionId) throw shape('bots.session.start', '没有聊天编号')
      return result.sessionId
    },

    async send(chatId, text, requestId, interrupt = false) {
      const result = object(
        'agent.send',
        await call('agent.send', { id: chatId, text, ...(interrupt ? { now: true } : {}) }, { requestId, timeoutMs: 60_000 })
      )
      if (result.status === 'accepted') {
        const accepted = result.receipt?.chat?.sessionId
        if (typeof accepted !== 'string' || !accepted) throw shape('agent.send', '回执里没有聊天编号')
        return accepted
      }
      if (result.status === 'refused') {
        const code = typeof result.code === 'string' ? result.code : 'refused'
        throw new OrcaError(code, `Orca 没有收下发给 bot 的消息（${code}）`, false)
      }
      throw shape('agent.send', '不认识的结果')
    },

    async wasSent(chatId, requestId) {
      try {
        // 文字故意和原来的不同：编号用过，Orca 会说对不上；没用过，会说没有记录。两种都不会发出去。
        await call('agent.send', { id: chatId, text: '（只查询，不发送）' }, { requestId, replayOnly: true })
        return true
      } catch (error) {
        if (error instanceof OrcaError && error.code === 'request_mismatch') return true
        if (error instanceof OrcaError && error.code === 'retry_not_replayable') return false
        throw error
      }
    },

    async chatState(chatId, since) {
      const method = 'agentSession.history'
      const result = object(method, await call(method, { sessionId: chatId, direction: 'tail', limit: 60 }))
      // ok:false 是让客户端丢掉旧游标，附带的仍是最新一页；这里每次都从头读，两种都能用。
      const page = object(method, result.page, '没有 page')
      if (!Array.isArray(page.items)) throw shape(method, '没有 items')
      const prompts = new Set<string>(Array.isArray(page.actionablePromptIds) ? page.actionablePromptIds : [])
      const prompt = page.items.find(
        (item: Json) => prompts.has(item?.itemId) && (item.body?.kind === 'approval' || item.body?.kind === 'question')
      )
      const lastTurn = lastTurnOf(page)
      const working = typeof page.working === 'boolean' ? page.working : lastTurn === 'running'
      const replies: string[] = []
      if (!working) {
        // 找不到说明那条消息已经翻到更早的页，这一页全是之后的。
        const from = page.items.findLastIndex(
          (item: Json) => item?.body?.kind === 'message' && item.body.role === 'user' && messageText(item).includes(since)
        )
        const items = page.items
          .slice(from + 1)
          .filter((item: Json) => item?.body?.kind === 'message' && item.body.role === 'assistant' && !item.agentId && messageText(item).trim() !== '')
          .slice(-5)
          .reverse()
        for (const item of items) {
          // 太长的回答在列表里会被截短，标记正好在末尾，所以要取全文。
          const full = item.shortened
            ? object('agentSession.item', await call('agentSession.item', { sessionId: chatId, itemId: item.itemId })).item
            : null
          replies.push(messageText(full ?? item))
        }
      }
      const needsResume = !working && (await toResume()).has(chatId)
      const queued = Array.isArray(page.queuedMessages) ? page.queuedMessages.length : 0
      return {
        working,
        waitingFor: prompt ? prompt.body.kind : prompts.size > 0 ? 'question' : null,
        queued,
        queuePaused: Boolean(page.queuePause),
        needsResume,
        background: (page.backgroundTasks?.tasks?.length ?? 0) > 0 || Boolean(page.backgroundTasks?.incomplete),
        lastTurn,
        replies
      }
    },

    async workers(chatId) {
      const method = 'orchestration.sessionWorkers'
      const result = object(method, await call(method, { session: chatId }))
      if (!Array.isArray(result.workers)) throw shape(method, '没有 workers')
      const open = result.workers.filter((w: Json) => w?.state === 'working' || w?.state === 'unverifiable' || w?.state === 'stopped')
      if (open.length === 0) return { running: 0, toResume: 0 }
      const waiting = await toResume()
      // 聊天形式的 agent 按聊天编号列出，终端里的按派活编号列出。
      const cut = (w: Json) => waiting.has(w.chatSessionId) || waiting.has(w.dispatchId)
      return { running: open.filter((w: Json) => w.state !== 'stopped' && !cut(w)).length, toResume: open.filter(cut).length }
    }
  }
}
