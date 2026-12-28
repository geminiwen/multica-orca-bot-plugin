// 一个任务从领到手到交结果的全过程。
import { randomUUID } from 'node:crypto'
import { MulticaError, type ClaimedTask, type Issue, type Multica } from '../multica/client.ts'
import type { ChatState, Workers, OrcaBots } from '../orca/bots.ts'
import { OrcaError } from '../orca/socket.ts'
import { askForResult, describePerson, followUp, forIssue, fullBrief, heading, readResult, STOP_TEXT, wakeUp, type ChildResult, type IssueText } from './brief.ts'
import type { Outcome, RunRecord, WorkspaceStore } from './store.ts'
import { pause, type Timing } from './timing.ts'

type FindName = (type: string, id: string) => Promise<string>

export interface RunContext {
  orca: OrcaBots
  multica: Multica
  store: WorkspaceStore
  timing: Timing
  signal: AbortSignal
  /** 「开聊天 + 发第一条」一次只做一个：Orca 会复用已打开的空聊天，同时开会拿到同一个。 */
  openingChat: <T>(job: () => Promise<T>) => Promise<T>
  log(message: string): void
  changed(): void
}

/** 不会让 Multica 自动重试的失败原因。 */
const FAILED = 'agent_blocked'
/** 会让 Multica 自动重试的失败原因：任务还没交给 bot，重来一次没有副作用。 */
const RETRY = 'runtime_recovery'

/** 任务做不成，message 会原样显示在 issue 上。 */
class RunFailure extends Error {
  reason: string
  constructor(message: string, reason = FAILED) {
    super(message)
    this.reason = reason
  }
}

/** 还没交给 bot，Multica 那边就已经取消了。 */
class NoLongerWanted extends Error {}

/** 插件后台要停了：什么都不做，记录留着，下次启动接着来。 */
class Stopped extends Error {}

const ORCA_BUSY = new Set([
  'orca_not_running', 'timeout', 'connection_lost', 'bad_response', 'runtime_busy', 'operation_unknown', 'runtime_unavailable', 'agent_unavailable'
])
const orcaTransient = (error: unknown): boolean => error instanceof OrcaError && ORCA_BUSY.has(error.code)
const transient = (error: unknown): boolean => orcaTransient(error) || (error instanceof MulticaError && error.transient)

/** 聊天已经不在了（用户删掉或关掉），要另开一个。 */
const CHAT_GONE = new Set(['agent_unknown', 'agent_no_transcript'])

const describe = (error: unknown): string =>
  error instanceof OrcaError ? error.code : error instanceof MulticaError ? `Multica ${error.status}` : (error as Error).name

export class Run {
  readonly record: RunRecord
  private ctx: RunContext

  constructor(record: RunRecord, ctx: RunContext) {
    this.record = record
    this.ctx = ctx
  }

  /** 刚领到的任务。 */
  async begin(task: ClaimedTask): Promise<void> {
    await this.guard(async () => {
      if (!(await this.start())) return this.forget()
      await this.deliver(task)
      await this.watch()
    })
  }

  /** 后台重启后，接着跑上次留下的任务。 */
  async resume(): Promise<void> {
    await this.guard(async () => {
      const { record, ctx } = this
      const outcome = await ctx.store.outcome(record.taskId)
      if (outcome) return this.deliverOutcome(outcome)
      // 上次停的时候可能消息已经发出去了，只是没来得及记下来。
      if (!record.sent && record.chatId && (await this.retry(() => ctx.orca.wasSent(record.chatId!, record.sendId)))) {
        await this.handedOver()
      }
      if (record.sent) return this.watch()
      const status = await this.retry(() => this.ctx.multica.taskStatus(this.record.taskId))
      if (status !== 'running' && status !== 'dispatched') return this.forget()
      throw new RunFailure('插件在把任务交给 bot 之前重启了', RETRY)
    })
  }

  private async guard(job: () => Promise<void>): Promise<void> {
    try {
      await job()
    } catch (error) {
      if (error instanceof Stopped) return
      if (error instanceof NoLongerWanted) {
        await this.ctx.multica.ackCancelled(this.record.taskId).catch(() => {})
        return this.forget()
      }
      // 只有自己写的 RunFailure 会把原文写到 issue；其他错误只写代号，免得带出内容。
      const failure =
        error instanceof RunFailure ? error
        : error instanceof OrcaError || error instanceof MulticaError ? new RunFailure(error.message)
        : new RunFailure(`插件内部出错（${describe(error)}）`)
      this.ctx.log(`任务 ${this.record.taskId} 失败：${describe(error)}`)
      try {
        await this.finishFailed(failure)
      } catch (again) {
        if (!(again instanceof Stopped)) this.ctx.log(`任务 ${this.record.taskId} 报失败时出错：${describe(again)}`)
      }
    }
  }

  // ── 小工具 ──────────────────────────────────────────────

  private async save(change: Partial<RunRecord> = {}): Promise<void> {
    Object.assign(this.record, change)
    await this.ctx.store.saveRun(this.record)
    this.ctx.changed()
  }

  private async forget(): Promise<void> {
    await this.ctx.store.forgetRun(this.record.taskId)
  }

  private async sleep(ms: number): Promise<void> {
    await pause(ms, this.ctx.signal)
    if (this.ctx.signal.aborted) throw new Stopped()
  }

  /** 网络断开、服务器出错时重试；attempts 用完还不行就把错误抛出去。 */
  private async retry<T>(job: () => Promise<T>, attempts = Infinity): Promise<T> {
    let wait = this.ctx.timing.retry
    for (let n = 1; ; n++) {
      if (this.ctx.signal.aborted) throw new Stopped()
      try {
        return await job()
      } catch (error) {
        if (!transient(error) || n >= attempts) throw error
      }
      await this.sleep(wait)
      wait = Math.min(wait * 2, this.ctx.timing.retryMax)
    }
  }

  /** 进度有变化才告诉 Multica；发不出去不影响任务。 */
  private async report(step: string): Promise<void> {
    if (this.record.step === step) return
    await this.save({ step, seq: this.record.seq + 1 })
    await this.ctx.multica.report(this.record.taskId, this.record.seq, step).catch((error) => {
      this.ctx.log(`任务 ${this.record.taskId} 报进度失败：${describe(error)}`)
    })
  }

  /** 只用任务凭证改，这样算 agent 改的；不能换成工作区凭证，那代表用户。改不了（例如工作流不允许、满 24 小时过期）不影响任务本身。 */
  private async setIssueStatus(status: string): Promise<void> {
    const token = await this.ctx.store.taskToken(this.record.taskId)
    if (!token) return
    try {
      await this.retry(() => this.ctx.multica.setIssueStatus(token, this.record.issueId, status), 3)
    } catch (error) {
      if (error instanceof Stopped) throw error
      this.ctx.log(`任务 ${this.record.taskId} 改 issue 状态失败：${describe(error)}`)
    }
  }

  // ── 开始 ────────────────────────────────────────────────

  private start(): Promise<boolean> {
    const { taskId, runtimeId, dispatchedAt } = this.record
    return this.retry(() => this.ctx.multica.start({ id: taskId, runtimeId, dispatchedAt }))
  }

  private async deliver(task: ClaimedTask): Promise<void> {
    const { store, orca } = this.ctx
    const { record } = this
    if (!task.issue_id || task.chat_session_id || task.doc_id || task.autopilot_run_id || task.quick_create_prompt) {
      throw new RunFailure('Orca bot 目前只处理 issue，不支持这种任务')
    }

    const binding = (await store.bindings()).find((b) => b.agentId === record.agentId)
    if (!binding) throw new RunFailure('这个 agent 还没有对应的 Orca bot，请在 Orca 的插件面板里设置')
    if (!binding.enabled) throw new RunFailure('这个 agent 对应的 Orca bot 已经在插件面板里停用')

    // 已经开始的 issue 继续用原来的 bot 和聊天，不管对应表后来有没有改。
    const link = await store.chat(record.agentId, record.issueId)
    const botId = link?.botId ?? binding.botId
    const list = await this.retry(() => orca.listBots(), 5)
    const bot = list.bots.find((b) => b.id === botId)
    if (!list.enabled) throw new RunFailure('Orca 里的 bot 功能已经关闭')
    if (!bot) throw new RunFailure(`对应的 Orca bot 已经不存在（${botId === binding.botId ? binding.botName : botId}）`)
    if (bot.paused) throw new RunFailure(`Orca bot「${bot.name}」已经暂停`)
    await this.save({ botId, botName: bot.name })

    const token = task.auth_token
    await this.setIssueStatus('in_progress')

    let sent = false
    if (link) {
      const { issueKey, nonce } = record
      const text = task.wakeup_id
        ? wakeUp({ task, issueKey, children: await this.children(token, task), nonce })
        : task.trigger_comment_content
          ? followUp({ task, issueKey, nonce })
          : await this.brief(token, task)
      try {
        await this.handOver(link.chatId, text)
        sent = true
      } catch (error) {
        if (!(error instanceof OrcaError && CHAT_GONE.has(error.code))) throw error
        this.ctx.log(`任务 ${record.taskId} 原来的聊天已经不在，另开一个`)
        await this.save({ sendId: randomUUID() })
      }
    }
    if (!sent) {
      const text = await this.brief(token, task)
      await this.ctx.openingChat(async () => {
        if (this.ctx.signal.aborted) throw new Stopped()
        await this.handOver(await this.retry(() => orca.openChat(botId), 5), text)
      })
    }
    await this.handedOver()
  }

  /** 把第一条消息发给 bot。前面可能排过队，所以临发之前再确认一次任务没有被取消。 */
  private async handOver(chatId: string, text: string): Promise<void> {
    const { orca, multica } = this.ctx
    const { record } = this
    const status = await this.retry(() => multica.taskStatus(record.taskId), 5)
    if (status === null || ['cancelled', 'failed', 'completed'].includes(status)) throw new NoLongerWanted()
    await this.save({ chatId })
    try {
      const accepted = await this.retry(() => orca.send(chatId, text, record.sendId), 5)
      if (accepted !== chatId) await this.save({ chatId: accepted })
    } catch (error) {
      // 不知道 Orca 收下没有时当作收下了：报失败会让 bot 没人管，重来又会做两遍。
      if (!(error instanceof OrcaError && error.maybeSent && orcaTransient(error))) throw error
      this.ctx.log(`任务 ${record.taskId} 不确定消息发到没有，先按发到处理：${describe(error)}`)
    }
  }

  private async handedOver(): Promise<void> {
    const { multica, log } = this.ctx
    const { record } = this
    await this.save({ sent: true })
    await this.rememberChat()
    await multica.pinSession(record.taskId, record.chatId!).catch((error) => {
      log(`任务 ${record.taskId} 记聊天编号失败：${describe(error)}`)
    })
    log(`任务 ${record.taskId} 已交给 bot ${record.botId}`)
  }

  private rememberChat(): Promise<void> {
    const { agentId, issueId, botId, chatId } = this.record
    return this.ctx.store.saveChat(agentId, issueId, { botId, chatId: chatId!, at: Date.now() })
  }

  private async brief(token: string, task: ClaimedTask): Promise<string> {
    const findName = this.nameFinder(token, task)
    const own = await this.issueText(token, this.record.issueId, findName)
    const { parent_issue: above } = task
    const parent = above?.id
      ? await this.extra(() => this.issueText(token, above.id, findName), {
          issue: { identifier: above.identifier ?? '', title: above.title ?? '', description: null, creator: { type: '', id: '' }, requesterId: null },
          comments: []
        })
      : null
    return fullBrief({ task, ...own, creator: await this.creator(own.issue, findName), parent, children: await this.children(token, task), nonce: this.record.nonce })
  }

  /** 按编号查名字，每个人只查一次；查不到就是空的。 */
  private nameFinder(token: string, task: ClaimedTask): FindName {
    const { multica } = this.ctx
    const found = new Map<string, Promise<string>>()
    let members: Promise<Map<string, string>> | null = null
    const look = async (type: string, id: string): Promise<string> => {
      if (type === 'agent') return this.extra(() => this.retry(() => multica.agentName(token, task.workspace_id, id), 5), '')
      if (type !== 'member') return ''
      members ??= this.extra(() => this.retry(() => multica.memberNames(token, task.workspace_id), 5), new Map<string, string>())
      return (await members).get(id) ?? ''
    }
    return (type, id) => {
      const key = `${type}:${id}`
      if (!found.has(key)) found.set(key, look(type, id))
      return found.get(key)!
    }
  }

  private async creator({ creator, requesterId }: Issue, findName: FindName): Promise<string> {
    const text = describePerson(creator.type, await findName(creator.type, creator.id))
    const requester = creator.type === 'agent' && requesterId ? await findName('member', requesterId) : ''
    return requester ? `${text}，替 ${requester} 创建` : text
  }

  private async issueText(token: string, issueId: string, findName: FindName): Promise<IssueText> {
    const issue = await this.retry(() => this.ctx.multica.issue(token, issueId), 5)
    const comments = await this.retry(() => this.ctx.multica.comments(token, issueId, 20), 5)
    const signed = comments.map(async (c) => ({ ...c, author: describePerson(c.author_type, await findName(c.author_type, c.author_id)) }))
    return { issue, comments: await Promise.all(signed) }
  }

  /** 被叫醒时才需要：子 issue 的状态，和 agent 最后写的回答。 */
  private async children(token: string, task: ClaimedTask): Promise<ChildResult[]> {
    if (!task.wakeup_id) return []
    const { multica } = this.ctx
    const list = await this.extra(() => this.retry(() => multica.children(token, this.record.issueId), 5), [])
    const results: ChildResult[] = []
    for (const child of list) {
      const comments = await this.extra(() => this.retry(() => multica.comments(token, child.id, 20), 5), [])
      results.push({ ...child, answer: comments.findLast((c) => c.author_type === 'agent')?.content ?? null })
    }
    return results
  }

  /** 父子 issue 和人名只是补充信息，读不到（例如没有权限）不影响任务。 */
  private async extra<T>(job: () => Promise<T>, fallback: T): Promise<T> {
    try {
      return await job()
    } catch (error) {
      if (!(error instanceof MulticaError)) throw error
      this.ctx.log(`任务 ${this.record.taskId} 读补充信息失败：${describe(error)}`)
      return fallback
    }
  }

  // ── 等结果 ──────────────────────────────────────────────

  private async watch(): Promise<void> {
    const { orca, multica, timing } = this.ctx
    const { record } = this
    let idleSince: number | null = null
    let unreadableSince: number | null = null

    for (;;) {
      if (record.ending) return this.stopBot()
      try {
        const status = await multica.taskStatus(record.taskId)
        // 结果已经交上去了，只是上次没来得及删记录。
        if (status === 'completed') return this.forget()
        if (status === null || status === 'cancelled' || status === 'failed') {
          await this.save({ ending: status === 'cancelled' ? 'cancelled' : 'lost' })
          continue
        }
      } catch (error) {
        // 一时问不到就当没变化，下一轮再问。
        this.ctx.log(`任务 ${record.taskId} 查状态失败：${describe(error)}`)
      }

      let step: string | null = null
      let state: ChatState | null = null
      try {
        state = await orca.chatState(record.chatId!, heading(record.nonce))
        // 先看结果，再看别的：电脑睡了很久醒来时，bot 可能早就做完了。
        // 带标记的回答后面可能又跟了别的话（例如派出去的 agent 迟到的通知），所以往前多看几条。
        const result = firstResult(state.replies, record.nonce)
        if (result) {
          const text = result.text.trim() || (result.ok ? '任务已经做完，bot 没有另写说明。' : 'bot 说做不下去，但没有写原因')
          return this.finish({ ok: result.ok, text: forIssue(text), reason: FAILED })
        }
        const workers = await orca.workers(record.chatId!)
        // Orca 重启打断了 bot 或它派出去的 agent，要等人点恢复：进度保持原样，不追问，不报失败，也不替人点。
        step = state.needsResume || workers.toResume > 0 ? record.step : describeStep(state, workers)
        unreadableSince = null
      } catch (error) {
        state = null
        unreadableSince ??= Date.now()
        this.ctx.log(`任务 ${record.taskId} 读不到聊天：${describe(error)}`)
        if (Date.now() - unreadableSince > timing.chatLost) {
          throw new RunFailure(`一直读不到 bot 的进度，不知道做得怎么样了（${describe(error)}）`)
        }
      }

      if (step) {
        idleSince = null
        await this.report(step)
      } else if (state) {
        idleSince ??= Date.now()
        if (Date.now() - idleSince >= timing.idle) {
          if (record.asked) throw new RunFailure(noResult(state))
          try {
            const chatId = await orca.send(record.chatId!, askForResult(record.issueKey, record.nonce), record.askId)
            const moved = chatId !== record.chatId
            await this.save({ asked: true, chatId })
            if (moved) await this.rememberChat()
            idleSince = null
          } catch (error) {
            if (!orcaTransient(error)) throw error
          }
        }
      }
      await this.sleep(timing.poll)
    }
  }

  /** 任务在 Multica 那边已经结束：让 bot 停下。 */
  private async stopBot(): Promise<void> {
    const { record } = this
    const ending = record.ending!
    await this.save({ step: '正在让 bot 停下' })
    for (let refused = 0; ; ) {
      try {
        await this.retry(() => this.ctx.orca.send(record.chatId!, STOP_TEXT[ending], record.stopId, true))
        break
      } catch (error) {
        if (error instanceof Stopped) throw error
        this.ctx.log(`任务 ${record.taskId} 的取消消息没有发出去：${describe(error)}`)
        // 聊天已经删了，重试也没用；其他说不清的错误多试几次再放弃。
        if ((error instanceof OrcaError && CHAT_GONE.has(error.code)) || ++refused >= 10) break
        await this.sleep(this.ctx.timing.retryMax)
      }
    }
    if (ending === 'cancelled') await this.ctx.multica.ackCancelled(record.taskId).catch(() => {})
    await this.forget()
  }

  // ── 交结果 ──────────────────────────────────────────────

  private finishFailed(failure: RunFailure): Promise<void> {
    return this.finish({ ok: false, text: failure.message, reason: failure.reason })
  }

  /** 结果定下来就先存好，交的途中重启也不会变。 */
  private async finish(outcome: Outcome): Promise<void> {
    await this.ctx.store.saveOutcome(this.record.taskId, outcome)
    await this.deliverOutcome(outcome)
  }

  private async deliverOutcome({ ok, text, reason }: Outcome): Promise<void> {
    const { multica } = this.ctx
    const { record } = this
    await this.save({ step: '正在交结果' })
    // 会自动重试的，issue 不用改成受阻。
    if (ok) await this.setIssueStatus('in_review')
    else if (reason !== RETRY && record.issueId) await this.setIssueStatus('blocked')
    const send = () => (ok ? multica.complete(record.taskId, text, record.chatId!) : multica.fail(record.taskId, text, reason, record.chatId))
    // 网络不通就一直重试；服务器明确拒绝（例如任务已经不在）就到此为止。
    for (;;) {
      try {
        const status = await this.retry(send)
        // 交之前刚好被取消：bot 已经停下，不用再叫停，确认一下就行。
        if (status === 'cancelled') await multica.ackCancelled(record.taskId).catch(() => {})
        break
      } catch (error) {
        if (!(error instanceof MulticaError)) throw error
        this.ctx.log(`任务 ${record.taskId} 交结果被拒绝：${describe(error)}`)
        // 凭证失效时留着结果，等用户换好凭证再交。
        if (error.status !== 401 && error.status !== 403) break
        await this.sleep(this.ctx.timing.retryMax)
      }
    }
    await this.forget()
  }
}

/** 现在在做什么；null 表示真的停下了。 */
export function describeStep(state: ChatState, workers: Workers): string | null {
  if (state.waitingFor === 'approval') return '在等人到 Orca 里批准'
  if (state.waitingFor === 'question') return '在等人到 Orca 里回答问题'
  if (state.working) return '处理中'
  if (workers.running > 0) return `在等 ${workers.running} 个 agent`
  if (state.background) return '在等后台任务'
  if (state.queued > 0) return state.queuePaused ? '聊天被暂停了，在等人到 Orca 里继续' : '处理中'
  return null
}

function firstResult(replies: string[], nonce: string): ReturnType<typeof readResult> {
  for (const reply of replies) {
    const result = readResult(reply, nonce)
    if (result) return result
  }
  return null
}

function noResult(state: ChatState): string {
  const why =
    state.lastTurn === 'failure' ? 'bot 最近一次运行出错了'
    : state.lastTurn === 'cancellation' ? 'bot 被中途停下了'
    : 'bot 停下了，问过一次仍然没有说明做完没有'
  const last = state.replies[0]?.trim()
  return forIssue(last ? `${why}。它最后说的是：\n\n${last}` : `${why}。`)
}
