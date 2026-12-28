// 假的 Multica 服务器（HTTP）和假的 Orca（本机 socket）。协议照真的来，数据都是编的。
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttp, type IncomingMessage } from 'node:http'
import { createServer as createSocket, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLock, Daemon } from '../src/daemon/daemon.ts'
import { Store, type Binding, type KeyValueList } from '../src/daemon/store.ts'
import type { Timing } from '../src/daemon/timing.ts'
import { createMultica } from '../src/multica/client.ts'
import { createOrcaBots } from '../src/orca/bots.ts'
import { createOrcaCall } from '../src/orca/socket.ts'

type Json = Record<string, any>

export const FAST: Timing = {
  poll: 5, claim: 5, heartbeat: 20, idle: 40, chatLost: 200, retry: 5, retryMax: 20, renewToken: 60_000
}

export async function until(what: string, test: () => unknown, ms = 5000): Promise<void> {
  const end = Date.now() + ms
  while (!(await test())) {
    if (Date.now() > end) throw new Error(`等不到：${what}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

export const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

// ── 假的 Multica ────────────────────────────────────────────

interface FakeTask {
  tokenExpired?: boolean
  workspaceId: string
  status: string
  claim: Json
  token: string
  output?: string
  error?: string
  reason?: string
  session?: string
  reports: string[]
  acked?: boolean
}

export class FakeMultica {
  issueCallsAsUser = 0
  token = 'fake-login-token'
  url = ''
  tasks = new Map<string, FakeTask>()
  issues = new Map<string, Json & { parent?: string; statuses: string[]; comments: Json[] }>()
  /** 所有请求的路径，用来确认没有调用不该调用的接口。 */
  paths: string[] = []
  /** 接下来这么多次请求返回 503。 */
  breakNext = 0
  /** 每次请求之前先看一眼：返回状态码就直接用它回答。 */
  intercept: (path: string) => number | void = () => {}
  registered = 0
  workspaces = [1, 2, 3].map((n) => ({ id: `workspace-${n}`, name: `工作区 ${n}`, slug: `w${n}` }))
  /** 只限一个工作区的凭证 → 工作区。 */
  scoped = new Map<string, string>()
  agents: { id: string; name: string; runtime_id: string; workspace: string; permission_mode?: string }[] = []
  private server = createHttp((req, res) => {
    void this.handle(req).then(([status, body]) => {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(body === undefined ? '' : JSON.stringify(body))
    })
  })

  async listen(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve))
    this.url = `http://127.0.0.1:${(this.server.address() as { port: number }).port}`
  }

  async close(): Promise<void> {
    this.server.closeAllConnections()
    await new Promise((resolve) => this.server.close(resolve))
  }

  members = [{ user_id: 'user-1', name: '小王', email: 'wang@example.com' }]

  addIssue(id: string, title: string, description = '说明'): void {
    this.issues.set(id, { id, identifier: `FAKE-${this.issues.size + 1}`, title, description, creator_type: 'member', creator_id: 'user-1', statuses: [], comments: [] })
  }

  /** 派一个任务；带 comment 就是评论触发的。 */
  assign(agentId: string, issueId: string, extra: Json = {}, workspaceId = 'workspace-1'): string {
    const id = randomUUID()
    const issue = this.issues.get(issueId)
    const token = `task-token-${id}`
    this.tasks.set(id, {
      workspaceId,
      status: 'queued',
      token,
      reports: [],
      claim: {
        id,
        agent_id: agentId,
        workspace_id: workspaceId,
        dispatched_at: '2026-12-28T01:02:03.123456Z',
        auth_token: token,
        agent: { name: agentId, instructions: `我是 ${agentId}` },
        issue_id: issueId,
        issue_identifier: issue?.identifier,
        ...extra
      }
    })
    return id
  }

  task(id: string): FakeTask {
    return this.tasks.get(id)!
  }

  private async handle(req: IncomingMessage): Promise<[number, unknown?]> {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body: Json = raw ? JSON.parse(raw) : {}
    const url = new URL(req.url!, this.url)
    const path = url.pathname
    this.paths.push(`${req.method} ${path}`)
    const forced = this.intercept(path)
    if (forced) return [forced, {}]
    if (this.breakNext > 0) {
      this.breakNext--
      return [503, { error: 'busy' }]
    }
    const auth = req.headers.authorization?.replace('Bearer ', '')

    const issueMatch = path.match(/^\/api\/issues\/([^/]+)(\/comments|\/children)?$/)
    if (issueMatch) {
      const owner = [...this.tasks.values()].find((t) => t.token === auth)
      // 工作区凭证代表用户，插件不该拿它碰 issue。
      if (auth === this.token || this.scoped.has(auth ?? '')) this.issueCallsAsUser++
      if (!owner || owner.status !== 'running' || owner.tokenExpired) return [401, {}]
      const issue = this.issues.get(issueMatch[1])
      if (!issue) return [404, {}]
      if (issueMatch[2] === '/children') {
        const children = [...this.issues.values()].filter((i) => i.parent === issue.id)
        return [200, { issues: children.map((i) => ({ id: i.id, identifier: i.identifier, title: i.title, status: i.statuses.at(-1) ?? 'todo' })) }]
      }
      if (issueMatch[2]) return [200, issue.comments]
      if (req.method === 'PUT') issue.statuses.push(body.status)
      return [200, { id: issue.id, identifier: issue.identifier, title: issue.title, description: issue.description, creator_type: issue.creator_type, creator_id: issue.creator_id, requester_id: issue.requester_id ?? null }]
    }

    const running = [...this.tasks.values()].find((t) => t.token === auth && t.status === 'running')
    if (running && path === `/api/workspaces/${running.workspaceId}/members`) return [200, this.members]
    if (running && path.startsWith('/api/agents/')) {
      const agent = this.agents.find((a) => a.id === path.split('/').at(-1) && a.workspace === req.headers['x-workspace-id'])
      return agent ? [200, agent] : [403, {}]
    }

    const only = this.scoped.get(auth ?? '')
    if (auth !== this.token && !only) return [401, {}]
    if (path === '/api/workspaces') return [200, this.workspaces.filter((w) => !only || w.id === only)]
    if (path === '/api/tokens') {
      if (only) return [403, {}]
      const token = `scoped-token-${randomUUID()}`
      this.scoped.set(token, body.workspace_id)
      return [201, { token }]
    }
    if (path === '/api/agents') {
      const workspace = String(req.headers['x-workspace-id'])
      if (only && only !== workspace) return [403, {}]
      if (req.method === 'GET') return [200, this.agents.filter((a) => a.workspace === workspace)]
      if (this.agents.some((a) => a.workspace === workspace && a.name === body.name)) return [409, {}]
      const agent = { id: randomUUID(), workspace, name: body.name, runtime_id: body.runtime_id, permission_mode: body.permission_mode }
      this.agents.push(agent)
      return [201, agent]
    }
    if (path === '/api/daemon/register') {
      if (only && only !== body.workspace_id) return [403, {}]
      this.registered++
      return [200, { runtimes: [{ id: body.workspace_id.replace('workspace', 'runtime'), provider: body.runtimes[0].type }] }]
    }
    if (path === '/api/daemon/heartbeat') return [200, { runtimes: [{ runtime_id: body.runtime_ids[0], status: 'ok' }] }]
    if (path === '/api/daemon/tasks/claim') {
      const tasks = [...this.tasks.values()].filter((t) => t.status === 'queued' && t.workspaceId.replace('workspace', 'runtime') === body.runtime_ids[0]).slice(0, body.max_tasks)
      for (const t of tasks) t.status = 'dispatched'
      return [200, { tasks: tasks.map((t) => ({ ...t.claim, runtime_id: body.runtime_ids[0] })) }]
    }
    const match = path.match(/^\/api\/daemon\/tasks\/([^/]+)\/(.+)$/)
    const task = match && this.tasks.get(match[1])
    if (!task) return [404, { error: 'task not found' }]
    switch (match![2]) {
      case 'status':
        return [200, { status: task.status }]
      case 'start':
        if (body.dispatched_at !== task.claim.dispatched_at) return [409, {}]
        if (task.status !== 'dispatched' && task.status !== 'running') return [409, {}]
        task.status = 'running'
        return [200, {}]
      case 'session':
        task.session = body.session_id
        return [204]
      case 'messages':
        task.reports.push(...body.messages.map((m: Json) => m.content))
        return [200, { status: 'ok' }]
      case 'complete':
        if (task.status === 'running') Object.assign(task, { status: 'completed', output: body.output, session: body.session_id })
        return [200, { status: task.status }]
      case 'fail':
        if (task.status === 'running' || task.status === 'dispatched') Object.assign(task, { status: 'failed', error: body.error, reason: body.failure_reason })
        return [200, { status: task.status }]
      case 'cancel-ack':
        task.acked = true
        return [200, {}]
    }
    return [404, {}]
  }
}

// ── 假的 Orca ───────────────────────────────────────────────

export interface FakeChat {
  id: string
  botId: string
  /** bot 收到的消息，now 表示要求插进正在跑的那一轮。 */
  inbox: { text: string; now: boolean }[]
  /** bot 说过的话；after 是说这句时已经收到几条消息，用来还原先后顺序。 */
  replies: { text: string; shortened?: boolean; after: number }[]
  /** 用户清空对话后，接在后面的聊天。 */
  next?: string
  working: boolean
  workers: number
  approval: boolean
  /** Orca 重启后，在等人点恢复。 */
  needsResume?: boolean
  /** 派出去的 agent 被 Orca 重启打断，在等人点恢复。 */
  cutWorkers?: boolean
  outcome: string
}

export class FakeOrca {
  dir = mkdtempSync(join(tmpdir(), 'fake-orca-'))
  runtimeId = randomUUID()
  bots = [
    { id: 'bot-dev', name: '开发 bot', agent: 'claude', paused: false },
    { id: 'bot-research', name: '调研 bot', agent: 'codex', paused: false }
  ]
  chats = new Map<string, FakeChat>()
  /** 收到消息以后 bot 做什么；默认开始跑，不会自己结束。 */
  onMessage: (chat: FakeChat, text: string) => void = (chat) => void (chat.working = true)
  /** 接下来这么多次 agent.send：处理了，但不回答就断开。 */
  dropSendReplies = 0
  /** 每次请求之前先看一眼：返回错误代号就按这个错误拒绝。 */
  intercept: (method: string) => string | void = () => {}
  private receipts = new Map<string, { params: string; result: Json }>()
  private sockets = new Set<Socket>()
  private server = createSocket((socket) => {
    this.sockets.add(socket)
    socket.on('close', () => this.sockets.delete(socket))
    socket.on('error', () => {})
    let buffer = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      buffer += chunk
      for (let end = buffer.indexOf('\n'); end !== -1; end = buffer.indexOf('\n')) {
        const request = JSON.parse(buffer.slice(0, end)) as Json
        buffer = buffer.slice(end + 1)
        const meta = { _meta: { runtimeId: this.runtimeId } }
        let reply: Json
        try {
          if (request.authToken !== 'fake-orca-token') throw Object.assign(new Error(), { code: 'unauthorized' })
          reply = { id: request.id, ok: true, result: this.call(request), ...meta }
        } catch (error) {
          reply = { id: request.id, ok: false, error: { code: (error as { code?: string }).code ?? 'runtime_error', message: 'x' }, ...meta }
        }
        if (request.method === 'agent.send' && this.dropSendReplies > 0) {
          this.dropSendReplies--
          socket.destroy()
        } else {
          socket.write(`{"_keepalive":true}\n${JSON.stringify(reply)}\n`)
        }
      }
    })
  })

  async listen(): Promise<void> {
    const endpoint = join(this.dir, 'o.sock')
    await new Promise<void>((resolve) => this.server.listen(endpoint, resolve))
    writeFileSync(
      join(this.dir, 'orca-runtime.json'),
      JSON.stringify({ runtimeId: this.runtimeId, pid: 1, transports: [{ kind: 'unix', endpoint }], authToken: 'fake-orca-token', startedAt: 1 })
    )
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy()
    await new Promise((resolve) => this.server.close(resolve))
    rmSync(this.dir, { recursive: true, force: true })
  }

  chatsOf(botId: string): FakeChat[] {
    return [...this.chats.values()].filter((chat) => chat.botId === botId)
  }

  /** bot 说一句话并停下。 */
  reply(chat: FakeChat, text: string, shortened = false): void {
    chat.replies.push({ text, shortened, after: chat.inbox.length })
    chat.working = false
  }

  private call({ method, params, orchestrationRequestId, orchestrationContractVersion }: Json): Json {
    const refuse = (code: string) => Object.assign(new Error(code), { code })
    const refused = this.intercept(method)
    if (refused) throw refuse(refused)
    switch (method) {
      case 'status.get':
        return { appVersion: '1.4.324', runtimeId: this.runtimeId }
      case 'bots.list':
        return { bots: this.bots, botsEnabled: true }
      case 'bots.session.start': {
        if (!this.bots.some((b) => b.id === params.botId)) throw refuse('bot_not_found')
        // 和真的一样：有空聊天就复用。
        const empty = this.chatsOf(params.botId).find((c) => c.inbox.length === 0)
        if (empty) return { sessionId: empty.id }
        const chat: FakeChat = { id: randomUUID(), botId: params.botId, inbox: [], replies: [], working: false, workers: 0, approval: false, outcome: 'success' }
        this.chats.set(chat.id, chat)
        return { sessionId: chat.id }
      }
      case 'agent.send': {
        if (!orchestrationRequestId) throw refuse('agent_send_unkeyed')
        const key = JSON.stringify(params)
        const old = this.receipts.get(orchestrationRequestId)
        if (old && old.params !== key) throw refuse('request_mismatch')
        if (old) return old.result
        if (orchestrationContractVersion === 2) throw refuse('retry_not_replayable')
        let chat = this.chats.get(params.id)
        while (chat?.next) chat = this.chats.get(chat.next)
        if (!chat) throw refuse('agent_unknown')
        const result = { status: 'accepted', receipt: { orcaSessionId: params.id, chat: { sessionId: chat.id } } }
        this.receipts.set(orchestrationRequestId, { params: key, result })
        chat.inbox.push({ text: params.text, now: params.now === true })
        this.onMessage(chat, params.text)
        return result
      }
      case 'agentSession.history': {
        const chat = this.chats.get(params.sessionId)
        if (!chat) throw refuse('agent_unknown')
        const items: Json[] = []
        for (let n = 0; n <= chat.inbox.length; n++) {
          if (n > 0) items.push(message(`u${n}`, 'user', chat.inbox[n - 1].text))
          chat.replies.forEach((r, i) => {
            if (r.after !== n) return
            items.push(r.shortened ? { ...message(`a${i}`, 'assistant', `${r.text.slice(0, 5)}…`), shortened: true } : message(`a${i}`, 'assistant', r.text))
          })
        }
        // 子 agent 说的话不能当成 bot 的回答。
        items.push({ ...message('sub', 'assistant', chat.inbox.at(-1)?.text ?? ''), agentId: 'sub-1' })
        if (chat.approval) items.push({ itemId: 'p1', body: { kind: 'approval', resolution: { state: 'pending' } } })
        return {
          ok: true,
          page: {
            items,
            working: chat.working,
            actionablePromptIds: chat.approval ? ['p1'] : [],
            queuedMessages: [],
            queuePause: null,
            backgroundTasks: null,
            latestTurn: { turn: { state: chat.working ? 'running' : 'completed', outcome: chat.outcome } }
          }
        }
      }
      case 'agentSession.item': {
        const chat = this.chats.get(params.sessionId)!
        return { item: message(params.itemId, 'assistant', chat.replies[Number(params.itemId.slice(1))].text) }
      }
      case 'agentSession.restartResumable': {
        const cut = [...this.chats.values()].filter((c) => c.cutWorkers).flatMap((c) => [`chat-of-${c.id}`, `dispatch-of-${c.id}`])
        const chats = [...this.chats.values()].filter((c) => c.needsResume).map((c) => c.id)
        return { sessions: [...chats, ...cut].map((sessionId) => ({ sessionId })), failed: [] }
      }
      case 'orchestration.sessionWorkers': {
        const chat = this.chats.get(params.session)
        const workers: Json[] = Array.from({ length: chat?.workers ?? 0 }, (_, i) => ({ state: 'working', dispatchId: `d${i}`, chatSessionId: null }))
        // 和真的一样：被打断的 agent 会标成停止，一个是聊天形式，一个在终端里。
        if (chat?.cutWorkers) {
          workers.push({ state: 'stopped', dispatchId: 'x', chatSessionId: `chat-of-${chat.id}` }, { state: 'stopped', dispatchId: `dispatch-of-${chat.id}`, chatSessionId: null })
        }
        return { workers }
      }
    }
    throw refuse('method_not_found')
  }
}

const message = (itemId: string, role: string, text: string): Json => ({ itemId, body: { kind: 'message', role, blocks: [{ type: 'text', text }] } })

// ── 组装 ────────────────────────────────────────────────────

export function memory(): KeyValueList & { all: Map<string, unknown> } {
  const all = new Map<string, unknown>()
  return {
    all,
    get: async (key) => structuredClone(all.get(key) ?? null),
    set: async (key, value) => void all.set(key, structuredClone(value)),
    delete: async (key) => void all.delete(key),
    keys: async () => [...all.keys()]
  }
}

export const binding = (agentId: string, botId: string, extra: Partial<Binding> = {}): Binding => ({
  agentId, agentName: agentId, botId, botName: botId, enabled: true, ...extra
})

export async function setup(bindings: Binding[] = [binding('agent-dev', 'bot-dev'), binding('agent-research', 'bot-research')]) {
  const multica = new FakeMultica()
  const orca = new FakeOrca()
  await Promise.all([multica.listen(), orca.listen()])
  const data = memory()
  const secrets = memory()
  const store = new Store(data, secrets).workspace('test')
  await store.saveBindings(bindings)
  const logs: string[] = []
  const daemons: Daemon[] = []
  const start = (timing: Partial<Timing> = {}) => {
    const daemon = new Daemon({
      orca: createOrcaBots(createOrcaCall(() => orca.dir)),
      multica: createMultica({ serverUrl: multica.url, token: multica.token }),
      store,
      workspaceId: 'workspace-1',
      version: '0.0.0',
      openingChat: createLock(),
      timing: { ...FAST, ...timing },
      log: (line) => logs.push(line),
      onChange: () => {}
    })
    daemons.push(daemon)
    daemon.start()
    return daemon
  }
  const close = async () => {
    await Promise.all(daemons.map((d) => d.stop()))
    await Promise.all([multica.close(), orca.close()])
  }
  return { multica, orca, data, secrets, store, logs, start, close }
}

/** 从发给 bot 的消息里取出标记，和真的 bot 一样照抄。 */
export function mark(text: string, kind: 'done' | 'failed'): string {
  return text.match(new RegExp(`\\[\\[multica-${kind}:[0-9a-f]+\\]\\]`))![0]
}
