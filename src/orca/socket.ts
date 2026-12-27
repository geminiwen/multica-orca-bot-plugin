// Orca 本机 socket 的底层：读连接信息、发一次请求、收一次回答。和 `orca` 命令行走的是同一个接口。
// 上层只该用 ./bots.ts，那里才知道有哪些方法。
import { lstatSync, readFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'

export class OrcaError extends Error {
  code: string
  /** 请求有没有可能已经被 Orca 收下。只有确定没收下的，才能放心当作没发生过。 */
  maybeSent: boolean
  constructor(code: string, message: string, maybeSent: boolean) {
    super(message)
    this.name = 'OrcaError'
    this.code = code
    this.maybeSent = maybeSent
  }
}

interface Metadata {
  runtimeId: string
  endpoint: string
  authToken: string
}

/** Orca 数据目录：Orca 启动插件后台时会给出 ORCA_USER_DATA_PATH，没有才用默认位置。 */
export function orcaUserDataDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.ORCA_USER_DATA_PATH) return env.ORCA_USER_DATA_PATH
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'orca')
  if (process.platform === 'win32') return join(env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'orca')
  return join(env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'orca')
}

function readMetadata(userDataDir: string): Metadata {
  const notRunning = () => new OrcaError('orca_not_running', 'Orca 没有在运行，或者还没启动完', false)
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(join(userDataDir, 'orca-runtime.json'), 'utf8'))
  } catch {
    throw notRunning()
  }
  const raw = parsed as { runtimeId?: unknown; authToken?: unknown; transports?: unknown; transport?: unknown }
  const transports = Array.isArray(raw.transports) ? raw.transports : raw.transport ? [raw.transport] : []
  const local = transports.find(
    (t: { kind?: unknown }) => t?.kind === 'unix' || t?.kind === 'named-pipe'
  ) as { endpoint?: unknown } | undefined
  if (typeof raw.runtimeId !== 'string' || typeof raw.authToken !== 'string' || typeof local?.endpoint !== 'string') {
    throw notRunning()
  }
  return { runtimeId: raw.runtimeId, authToken: raw.authToken, endpoint: local.endpoint }
}

const SHARED_TMP_PREFIX = '/tmp/.orca-daemon-'

function isOwnedPrivateDir(dir: string, uid: number): boolean {
  try {
    const entry = lstatSync(dir)
    return entry.isDirectory() && entry.uid === uid && (entry.mode & 0o077) === 0
  } catch {
    return false
  }
}

/**
 * 发凭证之前的检查，照搬 Orca 命令行的规则（daemonSocketDirIsTrusted）：路径太长时 Orca 会把 socket
 * 挪到人人可写的 /tmp 下面，这时目录必须属于自己、别人进不去，否则可能是别人假冒的 socket。
 */
export function socketDirIsTrusted(endpoint: string, uid: number | undefined = process.getuid?.()): boolean {
  if (uid === undefined || !endpoint.startsWith(SHARED_TMP_PREFIX)) return true
  if (!endpoint.startsWith(`${SHARED_TMP_PREFIX}${uid}/`)) return false
  const dir = dirname(endpoint)
  return isOwnedPrivateDir(dirname(dir), uid) && isOwnedPrivateDir(dir, uid)
}

export interface CallOptions {
  /** 请求编号：同一个编号重发，Orca 只执行一次。 */
  requestId?: string
  /** 只查这个编号以前执行过没有，没有就报 retry_not_replayable，绝不执行。 */
  replayOnly?: boolean
  timeoutMs?: number
}

export type OrcaCall = (method: string, params?: unknown, options?: CallOptions) => Promise<unknown>

const NOT_SENT = new Set(['ECONNREFUSED', 'ENOENT', 'ENOTSOCK'])

/** 每次请求都重新读连接信息，这样 Orca 重启后不用做任何事就能接上。 */
export function createOrcaCall(userDataDir: () => string = orcaUserDataDir): OrcaCall {
  return (method, params, options = {}) =>
    new Promise((resolve, reject) => {
      const meta = readMetadata(userDataDir())
      if (!socketDirIsTrusted(meta.endpoint)) {
        throw new OrcaError('untrusted_socket', 'Orca 的 socket 目录不是只属于当前用户，没有发送凭证', false)
      }
      const id = randomUUID()
      const socket = createConnection(meta.endpoint)
      socket.setEncoding('utf8')
      let written = false
      let buffer = ''
      let timer: ReturnType<typeof setTimeout>
      const settle = (finish: () => void) => {
        clearTimeout(timer)
        socket.removeAllListeners()
        socket.on('error', () => {})
        socket.destroy()
        finish()
      }
      const fail = (code: string, message: string, maybeSent = written) =>
        settle(() => reject(new OrcaError(code, message, maybeSent)))
      const arm = () => {
        clearTimeout(timer)
        timer = setTimeout(() => fail('timeout', `Orca 没有按时回答（${method}）`), options.timeoutMs ?? 30_000)
      }
      arm()
      socket.on('connect', () => {
        written = true
        socket.write(
          `${JSON.stringify({
            id,
            authToken: meta.authToken,
            method,
            params,
            ...(options.requestId ? { orchestrationRequestId: options.requestId } : {}),
            ...(options.replayOnly ? { orchestrationContractVersion: 2 } : {})
          })}\n`
        )
      })
      socket.on('error', (error: NodeJS.ErrnoException) => {
        if (!written && NOT_SENT.has(error.code ?? '')) fail('orca_not_running', 'Orca 没有在运行，或者还没启动完', false)
        else fail('connection_lost', `和 Orca 的连接断了（${error.code ?? '未知原因'}）`)
      })
      socket.on('close', () => fail('connection_lost', `Orca 没回答就断开了（${method}）`))
      socket.on('data', (chunk: string) => {
        buffer += chunk
        for (let end = buffer.indexOf('\n'); end !== -1; end = buffer.indexOf('\n')) {
          const line = buffer.slice(0, end)
          buffer = buffer.slice(end + 1)
          let message: Record<string, any>
          try {
            message = JSON.parse(line)
          } catch {
            return fail('bad_response', 'Orca 的回答不是 JSON')
          }
          if (message._keepalive) {
            arm()
            continue
          }
          if (message.id !== id) return fail('bad_response', 'Orca 的回答对不上请求')
          const runtimeId = message._meta?.runtimeId
          if (runtimeId != null && runtimeId !== meta.runtimeId) {
            return fail('bad_response', 'Orca 在请求途中重启过')
          }
          if (message.ok === true) return settle(() => resolve(message.result))
          // Orca 自己的错误文字可能带上请求内容，所以只留错误代号。
          const code = typeof message.error?.code === 'string' ? message.error.code : 'unknown'
          return settle(() => reject(new OrcaError(code, `Orca 拒绝了 ${method}（${code}）`, code === 'operation_unknown')))
        }
      })
    })
}
