// 插件自己当 Multica 的 daemon：登记、发心跳、领任务，每个任务交给一个 Run。
import { MulticaError, type ClaimedTask, type Multica } from '../multica/client.ts'
import type { OrcaBots } from '../orca/bots.ts'
import { Run, type RunContext } from './run.ts'
import { newRun, type RunRecord, type WorkspaceStore } from './store.ts'
import { pause, TIMING, type Timing } from './timing.ts'

export type DaemonState =
  | { state: 'off' }
  | { state: 'connecting' }
  | { state: 'online' }
  /** 会自己重试。 */
  | { state: 'offline'; error: string }
  /** 登录凭证失效，要用户换。 */
  | { state: 'unauthorized' }

const MAX_RUNS = 10

/** 一次只做一件事，按先后排队。 */
export type Lock = <T>(job: () => Promise<T>) => Promise<T>

export function createLock(): Lock {
  let last: Promise<unknown> = Promise.resolve()
  return (job) => {
    const next = last.then(job)
    last = next.catch(() => {})
    return next
  }
}

export interface DaemonOptions {
  orca: OrcaBots
  multica: Multica
  /** 只有这个工作区自己的数据。 */
  store: WorkspaceStore
  workspaceId: string
  version: string
  /** 开聊天用的锁。几个工作区可能对应到同一个 bot，所以要共用一把。 */
  openingChat: Lock
  timing?: Timing
  log(message: string): void
  onChange(): void
}

export class Daemon {
  state: DaemonState = { state: 'off' }
  private options: DaemonOptions
  private timing: Timing
  private stopper = new AbortController()
  private runs = new Map<string, Run>()
  private jobs = new Set<Promise<void>>()
  /** 同一个 agent 的同一个 issue 排队做：上一个任务还在让 bot 停下时，重试的任务先等着。 */
  private lines = new Map<string, Promise<void>>()
  /** 登记成功后才有。 */
  runtimeId = ''

  constructor(options: DaemonOptions) {
    this.options = options
    this.timing = options.timing ?? TIMING
  }

  active(): RunRecord[] {
    return [...this.runs.values()].map((run) => run.record)
  }

  start(): void {
    this.spawn(this.main())
  }

  /** 停下来，但任务记录都留着，下次 start 接着跑。 */
  async stop(): Promise<void> {
    this.stopper.abort()
    while (this.jobs.size > 0) await Promise.all(this.jobs)
    this.setState({ state: 'off' })
  }

  private spawn(job: Promise<void>): void {
    const guarded = job
      .catch((error) => this.options.log(`后台出错：${(error as Error).name}`))
      .finally(() => this.jobs.delete(guarded))
    this.jobs.add(guarded)
  }

  private setState(state: DaemonState): void {
    if (JSON.stringify(state) === JSON.stringify(this.state)) return
    this.state = state
    this.options.onChange()
  }

  private failed(error: unknown): void {
    const status = error instanceof MulticaError ? error.status : -1
    if (status === 401 || status === 403) this.setState({ state: 'unauthorized' })
    else this.setState({ state: 'offline', error: error instanceof MulticaError ? error.message : '插件内部出错' })
  }

  private async main(): Promise<void> {
    const { signal } = this.stopper
    this.setState({ state: 'connecting' })
    // 先接上次留下的任务，不等登记成功：已取消的要尽快让 bot 停下。
    // 注意不调用 recover-orphans，它会把还在跑的任务都判为失败。
    for (const record of await this.options.store.runs()) this.track(record, (run) => run.resume())
    await this.register()
    this.spawn(this.every(this.timing.heartbeat, () => this.heartbeat()))
    this.spawn(this.every(this.timing.renewToken, () => this.options.multica.renewToken()))
    while (!signal.aborted) {
      await this.claim()
      await pause(this.timing.claim, signal)
    }
  }

  private async every(ms: number, job: () => Promise<void>): Promise<void> {
    const { signal } = this.stopper
    for (;;) {
      await pause(ms, signal)
      if (signal.aborted) return
      await job().catch(() => {})
    }
  }

  private async register(): Promise<void> {
    const { signal } = this.stopper
    let wait = this.timing.retry
    while (!signal.aborted) {
      try {
        const daemonId = await this.options.store.daemonId()
        const { runtimeId } = await this.options.multica.register({
          workspaceId: this.options.workspaceId,
          daemonId,
          version: this.options.version
        })
        this.runtimeId = runtimeId
        this.setState({ state: 'online' })
        return
      } catch (error) {
        this.failed(error)
        this.options.log(`向 Multica 登记失败：${(error as Error).message}`)
      }
      await pause(wait, signal)
      wait = Math.min(wait * 2, this.timing.retryMax)
    }
  }

  private async heartbeat(): Promise<void> {
    try {
      if (await this.options.multica.heartbeat(this.runtimeId)) this.setState({ state: 'online' })
      else await this.register()
    } catch (error) {
      this.failed(error)
    }
  }

  private async claim(): Promise<void> {
    const max = MAX_RUNS - this.runs.size
    if (max <= 0 || this.state.state !== 'online') return
    let tasks: ClaimedTask[]
    try {
      tasks = await this.options.multica.claim({ daemonId: await this.options.store.daemonId(), runtimeId: this.runtimeId, max })
    } catch (error) {
      this.failed(error)
      return
    }
    for (const task of tasks) await this.accept(task)
  }

  private async accept(task: ClaimedTask): Promise<void> {
    if (this.runs.has(task.id)) return
    const record = newRun({
      taskId: task.id,
      runtimeId: task.runtime_id,
      dispatchedAt: task.dispatched_at,
      agentId: task.agent_id,
      agentName: task.agent?.name ?? '',
      issueId: task.issue_id ?? '',
      issueKey: task.issue_identifier ?? ''
    })
    // 先存下来再开始，这样后台突然停掉也不会忘记这个任务。
    if (task.auth_token) await this.options.store.saveTaskToken(task.id, task.auth_token)
    await this.options.store.saveRun(record)
    this.track(record, (run) => run.begin(task))
  }

  private track(record: RunRecord, job: (run: Run) => Promise<void>): void {
    const run = new Run(record, this.context())
    this.runs.set(record.taskId, run)
    this.options.onChange()
    const key = record.issueId ? `${record.agentId}:${record.issueId}` : record.taskId
    const line: Promise<void> = (this.lines.get(key) ?? Promise.resolve())
      .then(() => (this.stopper.signal.aborted ? undefined : job(run)))
      // Run 自己会处理失败；走到这里的只会是存储读写出错。
      .catch((error) => this.options.log(`任务 ${record.taskId} 意外中断：${(error as Error).name}`))
      .then(() => {
        this.runs.delete(record.taskId)
        if (this.lines.get(key) === line) this.lines.delete(key)
        this.options.onChange()
      })
    this.lines.set(key, line)
    this.spawn(line)
  }

  private context(): RunContext {
    return {
      orca: this.options.orca,
      multica: this.options.multica,
      store: this.options.store,
      workspaceId: this.options.workspaceId,
      timing: this.timing,
      signal: this.stopper.signal,
      openingChat: this.options.openingChat,
      log: (message) => this.options.log(message),
      changed: () => this.options.onChange()
    }
  }
}
