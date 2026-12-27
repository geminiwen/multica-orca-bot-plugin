/** 所有等待时间放在一起，测试时换成很短的。单位都是毫秒。 */
export interface Timing {
  /** 多久看一次任务状态和聊天。 */
  poll: number
  claim: number
  heartbeat: number
  /** bot 停下多久还没有结果，才算真的停下了。 */
  idle: number
  /** 一直读不到聊天，多久后放弃。 */
  chatLost: number
  /** 单次任务最长时间。 */
  maxRun: number
  /** 失败后重试的间隔，逐次翻倍，最多到 retryMax。 */
  retry: number
  retryMax: number
  renewToken: number
}

const SECOND = 1000
const HOUR = 3600 * SECOND

export const TIMING: Timing = {
  poll: 5 * SECOND,
  claim: 5 * SECOND,
  heartbeat: 15 * SECOND,
  idle: 20 * SECOND,
  chatLost: 600 * SECOND,
  maxRun: 20 * HOUR,
  retry: 2 * SECOND,
  retryMax: 60 * SECOND,
  renewToken: 24 * HOUR
}

/** 等一会儿；signal 触发时提前返回，不抛错。 */
export function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done)
  })
}
