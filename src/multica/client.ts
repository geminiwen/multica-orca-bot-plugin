// Multica 的 daemon 接口（HTTP）。插件自己当 daemon，只用到其中一小部分。
// 错误里只带接口名和状态码，不带服务器返回的正文：正文里可能有 issue 内容。

export class MulticaError extends Error {
  /** HTTP 状态码；0 表示没连上或没等到回答。 */
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'MulticaError'
    this.status = status
  }
  /** 过一会儿再试可能就好了。 */
  get transient(): boolean {
    return this.status === 0 || this.status === 408 || this.status === 429 || this.status >= 500
  }
}

/** 领到的任务里插件会用到的字段。 */
export interface ClaimedTask {
  id: string
  agent_id: string
  runtime_id: string
  dispatched_at: string
  auth_token: string
  agent?: { name?: string; instructions?: string }
  issue_id?: string
  issue_identifier?: string
  trigger_comment_id?: string
  trigger_comment_content?: string
  trigger_author_name?: string
  chat_session_id?: string
  doc_id?: string
  autopilot_run_id?: string
  quick_create_prompt?: string
  wakeup_id?: string
}

export interface Issue {
  identifier: string
  title: string
  description: string | null
}

export interface Comment {
  id: string
  author_type: string
  content: string
  created_at: string
}

export interface Multica {
  register(input: { workspaceId: string; daemonId: string; version: string }): Promise<{ runtimeId: string }>
  /** false：服务器已经没有这个 runtime，要重新登记。 */
  heartbeat(runtimeId: string): Promise<boolean>
  claim(input: { daemonId: string; runtimeId: string; max: number }): Promise<ClaimedTask[]>
  /** false：这次领取已经作废，丢掉就行。 */
  start(task: { id: string; runtimeId: string; dispatchedAt: string }): Promise<boolean>
  /** null：任务不存在了。 */
  taskStatus(taskId: string): Promise<string | null>
  pinSession(taskId: string, sessionId: string): Promise<void>
  report(taskId: string, seq: number, text: string): Promise<void>
  complete(taskId: string, output: string, sessionId: string): Promise<void>
  fail(taskId: string, error: string, reason: string, sessionId: string | null): Promise<void>
  ackCancelled(taskId: string): Promise<void>
  renewToken(): Promise<void>
  /** 下面三个用任务自带的凭证，在 Multica 里算 agent 做的。 */
  issue(taskToken: string, issueId: string): Promise<Issue>
  comments(taskToken: string, issueId: string, recent: number): Promise<Comment[]>
  setIssueStatus(taskToken: string, issueId: string, status: string): Promise<void>
}

/** 凭证只发给 https，或者本机。不合格时抛错，合格时返回去掉末尾斜杠的地址。 */
export function checkServerUrl(value: string): string {
  let url: URL
  try {
    url = new URL(value.trim())
  } catch {
    throw new Error('Multica 服务器地址不是有效的网址')
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]'
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new Error('Multica 服务器地址要用 https（本机地址除外），否则凭证会明文传输')
  }
  if (url.username || url.password) throw new Error('Multica 服务器地址里不要带用户名或密码')
  return `${url.origin}${url.pathname}`.replace(/\/+$/, '')
}

type Json = Record<string, any>

export function createMultica(options: { serverUrl: string; token: string; timeoutMs?: number }): Multica {
  const base = checkServerUrl(options.serverUrl)

  async function request(name: string, method: string, path: string, body?: unknown, token = options.token): Promise<any> {
    let response: Response
    let text: string
    try {
      response = await fetch(`${base}${path}`, {
        method,
        // 不跟随跳转，免得把凭证带到别的地址。
        redirect: 'manual',
        signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
        headers: {
          Authorization: `Bearer ${token}`,
          'X-Client-Platform': 'daemon',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      })
      text = await response.text()
    } catch {
      throw new MulticaError(0, `连不上 Multica 服务器（${name}）`)
    }
    if (!response.ok) throw new MulticaError(response.status, `Multica 拒绝了请求（${name}，状态码 ${response.status}）`)
    if (!text) return null
    try {
      return JSON.parse(text)
    } catch {
      throw new MulticaError(response.status, `Multica 返回的不是 JSON（${name}）`)
    }
  }

  const task = (id: string) => `/api/daemon/tasks/${encodeURIComponent(id)}`
  const issuePath = (id: string) => `/api/issues/${encodeURIComponent(id)}`

  return {
    async register({ workspaceId, daemonId, version }) {
      const result = (await request('register', 'POST', '/api/daemon/register', {
        workspace_id: workspaceId,
        daemon_id: daemonId,
        device_name: 'Orca',
        // 留空：Multica 看到没有版本号，就不会把「快速建 issue」派过来。
        cli_version: '',
        runtimes: [{ name: 'Orca bot', type: 'orca', version, status: 'online' }]
      })) as Json | null
      const runtimeId = result?.runtimes?.[0]?.id
      if (typeof runtimeId !== 'string') throw new MulticaError(200, 'Multica 登记成功但没有返回 runtime 编号')
      return { runtimeId }
    },

    async heartbeat(runtimeId) {
      const result = (await request('heartbeat', 'POST', '/api/daemon/heartbeat', { runtime_ids: [runtimeId] })) as Json | null
      return result?.runtimes?.[0]?.status !== 'runtime_gone'
    },

    async claim({ daemonId, runtimeId, max }) {
      const result = (await request('claim', 'POST', '/api/daemon/tasks/claim', {
        daemon_id: daemonId,
        runtime_ids: [runtimeId],
        max_tasks: max
      })) as Json | null
      return Array.isArray(result?.tasks) ? result.tasks : []
    },

    async start({ id, runtimeId, dispatchedAt }) {
      try {
        await request('start', 'POST', `${task(id)}/start`, { runtime_id: runtimeId, dispatched_at: dispatchedAt })
        return true
      } catch (error) {
        if (error instanceof MulticaError && (error.status === 409 || error.status === 404)) return false
        throw error
      }
    },

    async taskStatus(taskId) {
      try {
        const result = (await request('status', 'GET', `${task(taskId)}/status`)) as Json | null
        if (typeof result?.status !== 'string') throw new MulticaError(0, 'Multica 没有返回任务状态')
        return result.status
      } catch (error) {
        if (error instanceof MulticaError && error.status === 404) return null
        throw error
      }
    },

    async pinSession(taskId, sessionId) {
      await request('session', 'POST', `${task(taskId)}/session`, { session_id: sessionId })
    },

    async report(taskId, seq, text) {
      await request('messages', 'POST', `${task(taskId)}/messages`, {
        messages: [{ seq, type: 'thinking', content: text, idempotency_key: `${taskId}:${seq}` }]
      })
    },

    async complete(taskId, output, sessionId) {
      await request('complete', 'POST', `${task(taskId)}/complete`, { output, session_id: sessionId })
    },

    async fail(taskId, error, reason, sessionId) {
      await request('fail', 'POST', `${task(taskId)}/fail`, {
        error,
        failure_reason: reason,
        ...(sessionId ? { session_id: sessionId } : {})
      })
    },

    async ackCancelled(taskId) {
      await request('cancel-ack', 'POST', `${task(taskId)}/cancel-ack`, {})
    },

    async renewToken() {
      await request('renew', 'POST', '/api/tokens/current/renew', {})
    },

    async issue(taskToken, issueId) {
      const result = (await request('issue', 'GET', issuePath(issueId), undefined, taskToken)) as Json | null
      if (typeof result?.title !== 'string') throw new MulticaError(200, 'Multica 没有返回 issue 内容')
      return {
        identifier: typeof result.identifier === 'string' ? result.identifier : '',
        title: result.title,
        description: typeof result.description === 'string' ? result.description : null
      }
    },

    async comments(taskToken, issueId, recent) {
      const result = await request('comments', 'GET', `${issuePath(issueId)}/comments?recent=${recent}`, undefined, taskToken)
      if (!Array.isArray(result)) return []
      return result
        .filter((c: Json) => typeof c?.content === 'string' && c.content.trim() && !c.deleted_at)
        .map((c: Json) => ({ id: String(c.id), author_type: String(c.author_type), content: c.content, created_at: String(c.created_at) }))
        .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))
    },

    async setIssueStatus(taskToken, issueId, status) {
      await request('issue status', 'PUT', issuePath(issueId), { status }, taskToken)
    }
  }
}
