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
  background: boolean
  /** 最近一轮的结局。 */
  lastTurn: 'running' | 'success' | 'failure' | 'cancellation' | 'unknown' | 'none'
  /** bot 自己（不是它的子 agent）最近几条回答的全文，新的在前。正在跑的时候不取，是空的。 */
  replies: string[]
}

export interface OrcaBots {
  status(): Promise<{ version: string | null }>
  listBots(): Promise<BotList>
  openChat(botId: string): Promise<string>
  /** interrupt：插进正在跑的那一轮；否则排在后面。requestId 相同的重发不会重复。 */
  send(chatId: string, text: string, requestId: string, interrupt?: boolean): Promise<void>
  chatState(chatId: string): Promise<ChatState>
  runningWorkers(chatId: string): Promise<number>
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
      if (result.status === 'accepted') return
      if (result.status === 'refused') {
        const code = typeof result.code === 'string' ? result.code : 'refused'
        throw new OrcaError(code, `Orca 没有收下发给 bot 的消息（${code}）`, false)
      }
      throw shape('agent.send', '不认识的结果')
    },

    async chatState(chatId) {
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
        const items = page.items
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
      const queued = Array.isArray(page.queuedMessages) ? page.queuedMessages.length : 0
      return {
        working,
        waitingFor: prompt ? prompt.body.kind : prompts.size > 0 ? 'question' : null,
        queued,
        queuePaused: Boolean(page.queuePause),
        background: (page.backgroundTasks?.tasks?.length ?? 0) > 0 || Boolean(page.backgroundTasks?.incomplete),
        lastTurn,
        replies
      }
    },

    async runningWorkers(chatId) {
      const method = 'orchestration.sessionWorkers'
      const result = object(method, await call(method, { session: chatId }))
      if (!Array.isArray(result.workers)) throw shape(method, '没有 workers')
      return result.workers.filter((w: Json) => w?.state === 'working' || w?.state === 'unverifiable').length
    }
  }
}
