// 整条链路：真的 daemon 代码，连着假的 Multica 服务器和假的 Orca socket。
import { afterEach, assert, test } from 'orca/testing'
import { binding, mark, setup, until, wait } from './fakes.ts'

type Env = Awaited<ReturnType<typeof setup>>
let env: Env
afterEach(() => env?.close())

const onlyChat = (botId: string) => {
  const chats = env.orca.chatsOf(botId)
  assert.equal(chats.length, 1)
  return chats[0]
}
const received = (botId: string) => until(`${botId} 收到消息`, () => env.orca.chatsOf(botId).some((c) => c.inbox.length > 0))
const ended = (id: string) => until('任务结束', () => ['completed', 'failed'].includes(env.multica.task(id).status))
const forgotten = () => until('记录清掉', () => ![...env.data.all.keys(), ...env.secrets.all.keys()].some((k) => /:(run|task|result):/.test(k)))

test('派任务：bot 收到内容，做完后回答交回 Multica，issue 改成待检查', async () => {
  env = await setup()
  env.multica.addIssue('i1', '修登录', '点登录没反应')
  env.multica.issues.get('i1')!.comments.push({ id: 'c1', author_type: 'member', content: '昨天还好的', created_at: '2026-12-27T00:00:00Z' })
  const id = env.multica.assign('agent-dev', 'i1')
  env.start()
  await received('bot-dev')
  const chat = onlyChat('bot-dev')
  const brief = chat.inbox[0].text
  for (const part of ['FAKE-1 修登录', '点登录没反应', '昨天还好的', '我是 agent-dev']) assert.ok(brief.includes(part), part)
  assert.ok(!brief.includes('token'), '凭证不能发给 bot')
  await until('改为处理中', () => env.multica.issues.get('i1')!.statuses.includes('in_progress'))
  await until('报处理中', () => env.multica.task(id).reports.includes('处理中'))

  // 派出 agent 后停下：不算结束。
  chat.workers = 2
  env.orca.reply(chat, '我派了两个 agent')
  await until('报在等 agent', () => env.multica.task(id).reports.includes('在等 2 个 agent'))
  chat.workers = 0
  chat.approval = true
  await until('报在等批准', () => env.multica.task(id).reports.includes('在等人到 Orca 里批准'))
  await wait(100)
  assert.equal(env.multica.task(id).status, 'running')
  assert.equal(chat.inbox.length, 1, '在等的时候不追问')

  chat.approval = false
  env.orca.reply(chat, `登录修好了。\n\n${mark(brief, 'done')}`)
  await ended(id)
  assert.equal(env.multica.task(id).output, '登录修好了。')
  assert.equal(env.multica.task(id).session, chat.id)
  assert.deepEqual(env.multica.issues.get('i1')!.statuses, ['in_progress', 'in_review'])
  await forgotten()
})

test('两个 agent 同时派活，各自找到自己的 bot', async () => {
  env = await setup()
  env.multica.addIssue('i1', '写代码的活')
  env.multica.addIssue('i2', '查资料的活')
  const a = env.multica.assign('agent-dev', 'i1')
  const b = env.multica.assign('agent-research', 'i2')
  env.orca.onMessage = (chat, text) => env.orca.reply(chat, `${chat.botId} 做的\n${mark(text, 'done')}`)
  env.start()
  await Promise.all([ended(a), ended(b)])
  assert.equal(env.multica.task(a).output, 'bot-dev 做的')
  assert.equal(env.multica.task(b).output, 'bot-research 做的')
  assert.ok(onlyChat('bot-dev').inbox[0].text.includes('写代码的活'))
  assert.ok(onlyChat('bot-research').inbox[0].text.includes('查资料的活'))
})

test('两个 agent 共用一个 bot：同时开始也各有各的聊天', async () => {
  env = await setup([binding('agent-dev', 'bot-dev'), binding('agent-research', 'bot-dev')])
  env.multica.addIssue('i1', 'A 活')
  env.multica.addIssue('i2', 'B 活')
  env.multica.assign('agent-dev', 'i1')
  env.multica.assign('agent-research', 'i2')
  env.start()
  await until('两个聊天', () => env.orca.chatsOf('bot-dev').filter((c) => c.inbox.length === 1).length === 2)
})

test('追问回到同一个聊天，换了对应关系也还是原来的 bot；新 issue 才用新 bot', async () => {
  env = await setup()
  env.multica.addIssue('i1', '第一件事')
  env.multica.addIssue('i2', '第二件事')
  env.orca.onMessage = (chat, text) => env.orca.reply(chat, `好了\n${mark(text, 'done')}`)
  const first = env.multica.assign('agent-dev', 'i1')
  env.start()
  await ended(first)
  await env.store.saveBindings([binding('agent-dev', 'bot-research')])

  const second = env.multica.assign('agent-dev', 'i1', { trigger_comment_id: 'c9', trigger_comment_content: '再加个测试', trigger_author_name: '小李' })
  await ended(second)
  const chat = onlyChat('bot-dev')
  assert.equal(chat.inbox.length, 2)
  assert.ok(chat.inbox[1].text.includes('再加个测试'))
  assert.ok(!chat.inbox[1].text.includes('issue 说明'), '老聊天里不重复说明')
  assert.ok(mark(chat.inbox[0].text, 'done') !== mark(chat.inbox[1].text, 'done'), '每次任务的标记不同')

  await ended(env.multica.assign('agent-dev', 'i2'))
  assert.equal(onlyChat('bot-research').inbox.length, 1)
})

test('原来的聊天被删了：追问时另开一个，并把 issue 重新说一遍', async () => {
  env = await setup()
  env.multica.addIssue('i1', '第一件事')
  env.orca.onMessage = (chat, text) => env.orca.reply(chat, `好了\n${mark(text, 'done')}`)
  const first = env.multica.assign('agent-dev', 'i1')
  env.start()
  await ended(first)
  env.orca.chats.clear()
  await ended(env.multica.assign('agent-dev', 'i1', { trigger_comment_id: 'c9', trigger_comment_content: '再加个测试' }))
  const text = onlyChat('bot-dev').inbox[0].text
  assert.ok(text.includes('issue 说明') && text.includes('再加个测试'))
})

test('取消：给 bot 插一条停下的消息，不改 issue，不交结果', async () => {
  env = await setup()
  env.multica.addIssue('i1', '修登录')
  const id = env.multica.assign('agent-dev', 'i1')
  env.start()
  await received('bot-dev')
  const chat = onlyChat('bot-dev')
  env.multica.task(id).status = 'cancelled'
  await until('bot 收到取消', () => chat.inbox.length === 2)
  assert.ok(chat.inbox[1].text.startsWith('Multica 已取消这个任务'))
  assert.equal(chat.inbox[1].now, true)
  await forgotten()
  assert.equal(env.multica.task(id).acked, true)
  assert.deepEqual(env.multica.issues.get('i1')!.statuses, ['in_progress'])
})

test('失败：bot 写明原因和失败标记，issue 改成受阻，不让 Multica 自动重试', async () => {
  env = await setup()
  env.multica.addIssue('i1', '修登录')
  env.orca.onMessage = (chat, text) => env.orca.reply(chat, `没有仓库权限\n${mark(text, 'failed')}`)
  const id = env.multica.assign('agent-dev', 'i1')
  env.start()
  await ended(id)
  const task = env.multica.task(id)
  assert.equal(task.status, 'failed')
  assert.equal(task.error, '没有仓库权限')
  assert.equal(task.reason, 'agent_blocked')
  assert.deepEqual(env.multica.issues.get('i1')!.statuses, ['in_progress', 'blocked'])
})

test('停下却没有标记：只问一次，仍没有结论就报失败并附上现状', async () => {
  env = await setup()
  env.multica.addIssue('i1', '修登录')
  env.orca.onMessage = (chat) => env.orca.reply(chat, `说到第 ${chat.inbox.length} 句`)
  const id = env.multica.assign('agent-dev', 'i1')
  env.start()
  await ended(id)
  assert.equal(onlyChat('bot-dev').inbox.length, 2)
  assert.equal(env.multica.task(id).status, 'failed')
  assert.ok(env.multica.task(id).error!.includes('说到第 2 句'))
})

test('问过以后 bot 补上标记，就算完成；标记后面又跟了别的话也认得', async () => {
  env = await setup()
  env.multica.addIssue('i1', '修登录')
  env.orca.onMessage = (chat, text) => {
    if (chat.inbox.length === 1) return env.orca.reply(chat, '改好了')
    env.orca.reply(chat, `登录修好了\n${mark(text, 'done')}`)
    env.orca.reply(chat, '收到，那个 agent 也结束了')
  }
  const id = env.multica.assign('agent-dev', 'i1')
  env.start()
  await ended(id)
  assert.equal(env.multica.task(id).output, '登录修好了')
})

test('跑了好几天也不算超时；任务凭证过期后照样能交结果，但不拿用户的凭证改 issue', async () => {
  env = await setup()
  env.multica.addIssue('i1', '修登录')
  const id = env.multica.assign('agent-dev', 'i1')
  const first = env.start()
  await until('已经交给 bot', () => env.multica.task(id).session)
  await first.stop()
  const [run] = await env.store.runs()
  await env.store.saveRun({ ...run, startedAt: Date.now() - 72 * 3600_000 })
  env.multica.task(id).tokenExpired = true
  env.start()
  await wait(150)
  const chat = onlyChat('bot-dev')
  assert.equal(chat.inbox.length, 1)
  env.orca.reply(chat, `好了\n${mark(chat.inbox[0].text, 'done')}`)
  await ended(id)
  assert.equal(env.multica.task(id).output, '好了')
  assert.ok(!env.multica.issues.get('i1')!.statuses.includes('in_review'))
  assert.equal(env.multica.issueCallsAsUser, 0)
})

test('后台重启：接着等原来的任务，不重复派，也不调用 recover-orphans', async () => {
  env = await setup()
  env.multica.addIssue('i1', '修登录')
  const id = env.multica.assign('agent-dev', 'i1')
  const first = env.start()
  await until('已经交给 bot', () => env.multica.task(id).session)
  await first.stop()
  const chat = onlyChat('bot-dev')
  env.orca.reply(chat, `好了\n${mark(chat.inbox[0].text, 'done')}`)
  await wait(50)
  assert.equal(env.multica.task(id).status, 'running')
  env.start()
  await ended(id)
  assert.equal(env.multica.task(id).output, '好了')
  assert.equal(chat.inbox.length, 1)
  assert.ok(!env.multica.paths.some((p) => p.includes('recover-orphans')))
  await forgotten()
})

test('后台停着的时候任务被取消：启动后补发取消消息', async () => {
  env = await setup()
  env.multica.addIssue('i1', '修登录')
  const id = env.multica.assign('agent-dev', 'i1')
  const first = env.start()
  await until('已经交给 bot', () => env.multica.task(id).session)
  await first.stop()
  env.multica.task(id).status = 'cancelled'
  env.start()
  await until('bot 收到取消', () => onlyChat('bot-dev').inbox.length === 2)
  await forgotten()
})

test('还没交给 bot 就重启：报成可以自动重试的失败', async () => {
  env = await setup()
  env.multica.addIssue('i1', '修登录')
  const id = env.multica.assign('agent-dev', 'i1')
  env.multica.task(id).status = 'running'
  await env.data.set(`ws:test:run:${id}`, { taskId: id, runtimeId: 'runtime-1', agentId: 'agent-dev', issueId: 'i1', sent: false, chatId: null, ending: null, startedAt: Date.now() })
  env.start()
  await ended(id)
  assert.equal(env.multica.task(id).reason, 'runtime_recovery')
  assert.deepEqual(env.multica.issues.get('i1')!.statuses, [])
})

test('Multica 出错、Orca 没回答就断开：重试以后照样完成，消息不重复', async () => {
  env = await setup()
  env.multica.addIssue('i1', '修登录')
  env.multica.breakNext = 3
  env.orca.dropSendReplies = 2
  const id = env.multica.assign('agent-dev', 'i1')
  env.start()
  await until('已经交给 bot', () => env.multica.task(id).session)
  const chat = onlyChat('bot-dev')
  assert.equal(chat.inbox.length, 1)
  env.orca.reply(chat, `好了\n${mark(chat.inbox[0].text, 'done')}`)
  env.multica.breakNext = 3
  await ended(id)
  assert.equal(env.multica.task(id).output, '好了')
})

test('找不到 bot 时马上失败并写明原因，不会改派', async () => {
  const cases: [string, ReturnType<typeof binding>[], RegExp][] = [
    ['没有对应关系', [], /还没有对应的 Orca bot/],
    ['停用', [binding('agent-dev', 'bot-dev', { enabled: false })], /停用/],
    ['bot 已删', [binding('agent-dev', 'bot-gone')], /已经不存在/]
  ]
  for (const [name, bindings, expected] of cases) {
    env = await setup(bindings)
    env.multica.addIssue('i1', '修登录')
    const id = env.multica.assign('agent-dev', 'i1')
    env.start()
    await ended(id)
    assert.match(env.multica.task(id).error!, expected, name)
    assert.equal(env.orca.chats.size, 0, name)
    await env.close()
  }
  env = await setup()
  env.orca.bots[0].paused = true
  env.multica.addIssue('i1', '修登录')
  const id = env.multica.assign('agent-dev', 'i1')
  env.start()
  await ended(id)
  assert.match(env.multica.task(id).error!, /已经暂停/)
})

test('Multica 的聊天、autopilot 等任务：说明不支持', async () => {
  env = await setup()
  env.multica.addIssue('i1', '修登录')
  const id = env.multica.assign('agent-dev', 'i1', { chat_session_id: 'chat-1' })
  env.start()
  await ended(id)
  assert.match(env.multica.task(id).error!, /不支持/)
  assert.equal(env.orca.chats.size, 0)
})

test('很长的回答：取全文认标记，交出去的不超过 8000 字', async () => {
  env = await setup()
  env.multica.addIssue('i1', '写报告')
  const id = env.multica.assign('agent-dev', 'i1')
  env.orca.onMessage = (chat, text) => env.orca.reply(chat, `${'长'.repeat(9000)}\n${mark(text, 'done')}`, true)
  env.start()
  await ended(id)
  const output = env.multica.task(id).output!
  assert.ok(Array.from(output).length <= 8000)
  assert.ok(output.endsWith('请到 Orca 的聊天里看）'))
})

test('登录凭证失效：状态变成未登录；日志里没有凭证和 issue 内容', async () => {
  env = await setup()
  env.multica.addIssue('i1', '机密标题', '机密说明')
  const id = env.multica.assign('agent-dev', 'i1')
  const daemon = env.start()
  await until('已经交给 bot', () => env.multica.task(id).session)
  env.multica.token = 'changed'
  await until('未登录', () => daemon.state.state === 'unauthorized')
  const logged = env.logs.join('\n')
  assert.ok(env.logs.length > 0)
  for (const secret of ['fake-login-token', 'task-token', 'fake-orca-token', '机密']) assert.ok(!logged.includes(secret), secret)
  // 任务凭证只在加密存储里。
  assert.ok(!JSON.stringify([...env.data.all]).includes('task-token'))
  assert.ok(!JSON.stringify([...env.data.all]).includes('机密'))
})

// ── Codex 审查查出来的情况 ──────────────────────────────────

test('消息已经发出、没等到回答就重启：认得已经发过，接着等，不会派两遍', async () => {
  env = await setup()
  env.multica.addIssue('i1', '修登录')
  const id = env.multica.assign('agent-dev', 'i1')
  env.orca.dropSendReplies = 1
  const first = env.start({ retry: 200 })
  await received('bot-dev')
  await first.stop()
  env.start()
  await until('接上了', () => env.multica.task(id).session)
  const chat = onlyChat('bot-dev')
  env.orca.reply(chat, `好了\n${mark(chat.inbox[0].text, 'done')}`)
  await ended(id)
  assert.equal(env.multica.task(id).output, '好了')
  assert.equal(chat.inbox.length, 1)
})

test('开聊天的时候被取消：什么都不发给 bot', async () => {
  env = await setup()
  env.multica.addIssue('i1', '修登录')
  const id = env.multica.assign('agent-dev', 'i1')
  env.orca.intercept = (method) => {
    if (method === 'bots.session.start') env.multica.task(id).status = 'cancelled'
  }
  env.start()
  await until('处理完', () => env.multica.task(id).acked)
  await forgotten()
  assert.equal(onlyChat('bot-dev').inbox.length, 0)
})

test('取消消息暂时发不出去：一直试到发出去为止，之后才确认取消', async () => {
  env = await setup()
  env.multica.addIssue('i1', '修登录')
  const id = env.multica.assign('agent-dev', 'i1')
  env.start()
  await until('已经交给 bot', () => env.multica.task(id).session)
  let failures = 0
  env.orca.intercept = (method) => (method === 'agent.send' && failures++ < 4 ? (failures % 2 ? 'agent_unavailable' : 'runtime_error') : undefined)
  env.multica.task(id).status = 'cancelled'
  await until('确认取消', () => env.multica.task(id).acked)
  assert.equal(onlyChat('bot-dev').inbox.length, 2)
})

test('用户清空过对话：追问会接到新聊天，以后也用新聊天', async () => {
  env = await setup()
  env.multica.addIssue('i1', '修登录')
  env.orca.onMessage = (chat, text) => env.orca.reply(chat, `好了\n${mark(text, 'done')}`)
  const first = env.multica.assign('agent-dev', 'i1')
  env.start()
  await ended(first)
  const old = onlyChat('bot-dev')
  const next = { ...old, id: 'after-clear', inbox: [], replies: [] }
  env.orca.chats.set(next.id, next)
  old.next = next.id
  const second = env.multica.assign('agent-dev', 'i1', { trigger_comment_id: 'c9', trigger_comment_content: '再加个测试' })
  await ended(second)
  assert.equal(env.multica.task(second).status, 'completed')
  assert.equal(env.multica.task(second).session, 'after-clear')
})

test('这次没有回答就失败：不会把上一次的回答当成这次的', async () => {
  env = await setup()
  env.multica.addIssue('i1', '修登录')
  env.orca.onMessage = (chat, text) => env.orca.reply(chat, `上一次的回答\n${mark(text, 'done')}`)
  const first = env.multica.assign('agent-dev', 'i1')
  env.start()
  await ended(first)
  env.orca.onMessage = (chat) => void Object.assign(chat, { working: false, outcome: 'failure' })
  const second = env.multica.assign('agent-dev', 'i1', { trigger_comment_id: 'c9', trigger_comment_content: '再加个测试' })
  await ended(second)
  assert.equal(env.multica.task(second).error, 'bot 最近一次运行出错了。')
})

test('电脑睡过头，醒来时 bot 早就做完了：照常交结果', async () => {
  env = await setup()
  env.multica.addIssue('i1', '修登录')
  const id = env.multica.assign('agent-dev', 'i1')
  const first = env.start()
  await until('已经交给 bot', () => env.multica.task(id).session)
  await first.stop()
  const chat = onlyChat('bot-dev')
  env.orca.reply(chat, `好了\n${mark(chat.inbox[0].text, 'done')}`)
  env.start()
  await ended(id)
  assert.equal(env.multica.task(id).output, '好了')
})

test('查不到派出去的 agent，但 bot 已经说做完：照样完成', async () => {
  env = await setup()
  env.multica.addIssue('i1', '修登录')
  env.orca.intercept = (method) => (method === 'orchestration.sessionWorkers' ? 'runtime_error' : undefined)
  const id = env.multica.assign('agent-dev', 'i1')
  env.start()
  await until('已经交给 bot', () => env.multica.task(id).session)
  const chat = onlyChat('bot-dev')
  env.orca.reply(chat, `好了\n${mark(chat.inbox[0].text, 'done')}`)
  await ended(id)
  assert.equal(env.multica.task(id).output, '好了')
})

test('交结果途中重启，聊天里又多了很多话：交的还是原来的结果', async () => {
  env = await setup()
  env.multica.addIssue('i1', '修登录')
  const id = env.multica.assign('agent-dev', 'i1')
  let tried = false
  env.multica.intercept = (path) => (path.endsWith('/complete') ? ((tried = true), 503) : undefined)
  const first = env.start({ retry: 200 })
  await until('已经交给 bot', () => env.multica.task(id).session)
  const chat = onlyChat('bot-dev')
  env.orca.reply(chat, `好了\n${mark(chat.inbox[0].text, 'done')}`)
  await until('交过一次', () => tried)
  await first.stop()
  for (let i = 0; i < 8; i++) env.orca.reply(chat, `后来的话 ${i}`)
  env.multica.intercept = () => {}
  env.start()
  await ended(id)
  assert.equal(env.multica.task(id).output, '好了')
  assert.equal(chat.inbox.length, 1)
  await forgotten()
})

test('交结果前一刻被取消：确认取消，不再叫 bot', async () => {
  env = await setup()
  env.multica.addIssue('i1', '修登录')
  const id = env.multica.assign('agent-dev', 'i1')
  env.multica.intercept = (path) => {
    if (path.endsWith('/complete')) env.multica.task(id).status = 'cancelled'
  }
  env.start()
  await until('已经交给 bot', () => env.multica.task(id).session)
  const chat = onlyChat('bot-dev')
  env.orca.reply(chat, `好了\n${mark(chat.inbox[0].text, 'done')}`)
  await until('确认取消', () => env.multica.task(id).acked)
  assert.equal(chat.inbox.length, 1)
})

test('Orca 重启打断了 bot：一直等人点恢复，不追问也不报失败；恢复后照常完成', async () => {
  env = await setup()
  env.multica.addIssue('i1', '修登录')
  const id = env.multica.assign('agent-dev', 'i1')
  const first = env.start()
  await until('已经交给 bot', () => env.multica.task(id).session)
  await first.stop()
  const chat = onlyChat('bot-dev')
  Object.assign(chat, { working: false, needsResume: true, outcome: 'interruption' })
  env.start()
  const before = [...env.multica.task(id).reports]
  await wait(300)
  assert.deepEqual(env.multica.task(id).reports, before, '进度保持原样')
  assert.equal(env.multica.task(id).status, 'running')
  assert.equal(chat.inbox.length, 1)

  Object.assign(chat, { working: true, needsResume: false })
  await wait(50)
  env.orca.reply(chat, `好了\n${mark(chat.inbox[0].text, 'done')}`)
  await ended(id)
  assert.equal(env.multica.task(id).output, '好了')
  assert.equal(chat.inbox.length, 1)
})

test('Orca 重启打断的是派出去的 agent：等人恢复它们，不追问也不报失败', async () => {
  env = await setup()
  env.multica.addIssue('i1', '修登录')
  const id = env.multica.assign('agent-dev', 'i1')
  env.start()
  await until('已经交给 bot', () => env.multica.task(id).session)
  const chat = onlyChat('bot-dev')
  Object.assign(chat, { working: false, cutWorkers: true })
  await wait(300)
  assert.equal(env.multica.task(id).status, 'running')
  assert.equal(chat.inbox.length, 1)
  Object.assign(chat, { cutWorkers: false, workers: 2 })
  await until('恢复后接着等', () => env.multica.task(id).reports.includes('在等 2 个 agent'))
})

test('同时派很多任务：全部都开始，不排队等前面的做完', async () => {
  env = await setup()
  const ids = Array.from({ length: 25 }, (_, i) => {
    env.multica.addIssue(`i${i}`, `活 ${i}`)
    return env.multica.assign('agent-dev', `i${i}`)
  })
  env.start()
  await until('全部交给 bot', () => ids.every((id) => env.multica.task(id).session))
  assert.equal(new Set(ids.map((id) => env.multica.task(id).session)).size, 25)
})

test('告诉 bot issue 是谁创建的；名字读不到也照常做', async () => {
  env = await setup()
  env.multica.agents.push({ id: 'agent-pm', name: '产品助手', runtime_id: 'r', workspace: 'workspace-1' })
  env.multica.addIssue('i1', '成员建的')
  env.multica.addIssue('i2', 'agent 建的')
  Object.assign(env.multica.issues.get('i2')!, { creator_type: 'agent', creator_id: 'agent-pm', requester_id: 'user-1' })
  env.multica.addIssue('i3', '看不到的 agent 建的')
  Object.assign(env.multica.issues.get('i3')!, { creator_type: 'agent', creator_id: 'hidden' })
  const ids = ['i1', 'i2', 'i3'].map((i) => env.multica.assign('agent-dev', i))
  env.start()
  await until('都交给 bot', () => ids.every((id) => env.multica.task(id).session))
  const texts = ids.map((id) => env.orca.chats.get(env.multica.task(id).session!)!.inbox[0].text)
  assert.ok(texts[0].includes('创建人：小王（成员）\n'))
  assert.ok(texts[1].includes('创建人：产品助手（agent），替 小王 创建\n'))
  assert.ok(texts[2].includes('创建人：agent\n'))
  assert.ok(texts.every((t) => !t.includes('@example.com')), '邮箱不发给 bot')
})

test('之前的评论写明是谁说的，父 issue 的评论也一样；同一个人只查一次', async () => {
  env = await setup()
  env.multica.members.push({ user_id: 'user-2', name: '小李', email: 'li@example.com' })
  env.multica.agents.push({ id: 'agent-pm', name: '产品助手', runtime_id: 'r', workspace: 'workspace-1' })
  const say = (issue: string, n: number, author_type: string, author_id: string, content: string) =>
    env.multica.issues.get(issue)!.comments.push({ id: `${issue}-${n}`, author_type, author_id, content, created_at: `2026-12-28T0${n}:00:00Z` })
  env.multica.addIssue('p1', '改版首页')
  say('p1', 1, 'member', 'user-2', '用蓝色')
  env.multica.addIssue('s1', '改按钮')
  say('s1', 1, 'member', 'user-1', '改大一点')
  say('s1', 2, 'agent', 'agent-pm', '收到')
  say('s1', 3, 'agent', 'agent-pm', '补充一点')
  say('s1', 4, 'member', 'gone', '已经离开的人说的')
  const id = env.multica.assign('agent-dev', 's1', { parent_issue: { id: 'p1' } })
  env.start()
  await until('已经交给 bot', () => env.multica.task(id).session)
  const text = env.orca.chats.get(env.multica.task(id).session!)!.inbox[0].text
  for (const part of ['【小李（成员），2026-12-28T01:00:00Z】\n用蓝色', '【小王（成员），2026-12-28T01:00:00Z】\n改大一点', '【产品助手（agent），2026-12-28T02:00:00Z】\n收到', '【成员，2026-12-28T04:00:00Z】\n已经离开的人说的']) {
    assert.ok(text.includes(part), part)
  }
  assert.equal(env.multica.paths.filter((p) => p === 'GET /api/agents/agent-pm').length, 1)
  assert.equal(env.multica.paths.filter((p) => p.endsWith('/members')).length, 1)
})

test('子 issue：把父 issue 的说明和评论作为背景发给 bot；读不到父 issue 也照常做', async () => {
  env = await setup()
  env.multica.addIssue('p1', '改版首页', '父级说明')
  env.multica.issues.get('p1')!.comments.push({ id: 'c1', author_type: 'member', content: '用蓝色', created_at: '2026-12-28T01:00:00Z' })
  env.multica.addIssue('s1', '改按钮')
  env.multica.addIssue('s2', '改标题')
  const a = env.multica.assign('agent-dev', 's1', { parent_issue: { id: 'p1', identifier: 'FAKE-1', title: '改版首页' } })
  env.start()
  await until('已经交给 bot', () => env.multica.task(a).session)
  const text = env.orca.chats.get(env.multica.task(a).session!)!.inbox[0].text
  for (const part of ['改按钮', 'FAKE-1 改版首页', '父级说明', '用蓝色', '只作背景']) assert.ok(text.includes(part), part)

  const b = env.multica.assign('agent-dev', 's2', { parent_issue: { id: 'hidden', identifier: 'FAKE-9', title: '看不到的' } })
  await until('也交给了 bot', () => env.multica.task(b).session)
  assert.ok(env.orca.chats.get(env.multica.task(b).session!)!.inbox[0].text.includes('FAKE-9 看不到的'))
})

test('子 issue 都交付后父 issue 被叫醒：回到原来的聊天，带上各个子 issue 的状态和最后的回答', async () => {
  env = await setup()
  env.multica.addIssue('p1', '改版首页')
  const first = env.multica.assign('agent-dev', 'p1')
  env.start()
  await until('已经交给 bot', () => env.multica.task(first).session)
  const chat = onlyChat('bot-dev')
  env.orca.reply(chat, `拆好了\n${mark(chat.inbox[0].text, 'done')}`)
  await ended(first)

  for (const [id, title, answer] of [['s1', '改按钮', '按钮改好了'], ['s2', '改标题', '']]) {
    env.multica.addIssue(id, title)
    const child = env.multica.issues.get(id)!
    child.parent = 'p1'
    child.statuses.push('in_review')
    if (answer) child.comments.push({ id: `${id}-a`, author_type: 'agent', content: answer, created_at: '2026-12-28T01:00:00Z' }, { id: `${id}-m`, author_type: 'member', content: '看到了', created_at: '2026-12-28T02:00:00Z' })
  }
  const woken = env.multica.assign('agent-dev', 'p1', { wakeup_id: 'w', wakeup_system_rule: 'child_done', handoff_note: 'All sub-issues were delivered.' })
  await until('回到原来的聊天', () => chat.inbox.length === 2)
  const text = chat.inbox[1].text
  for (const part of ['All sub-issues were delivered.', '改按钮（状态：in_review）', '按钮改好了', '改标题', '还没有写过回答']) assert.ok(text.includes(part), part)
  assert.ok(!text.includes('看到了'))
  env.orca.reply(chat, `都汇总好了\n${mark(text, 'done')}`)
  await ended(woken)
  assert.equal(env.multica.task(woken).output, '都汇总好了')
  assert.ok(!env.multica.issues.get('p1')!.statuses.includes('blocked'))
})
