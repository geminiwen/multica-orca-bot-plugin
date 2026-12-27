// 第 3 步的试验：真实的 Orca bot，假的 Multica。会给 bot 开新聊天并发消息，运行前要先得到用户同意。
// 用法：node scripts/try-real-bot.ts <bot 名字> <done|cancel|worker>
import { createLock, Daemon } from '../src/daemon/daemon.ts'
import { Store } from '../src/daemon/store.ts'
import { TIMING } from '../src/daemon/timing.ts'
import { createMultica } from '../src/multica/client.ts'
import { createOrcaBots } from '../src/orca/bots.ts'
import { createOrcaCall } from '../src/orca/socket.ts'
import { binding, FakeMultica, memory, until } from '../test/fakes.ts'

const [botName, scenario] = process.argv.slice(2)
const MINUTE = 60_000
const call = createOrcaCall()
const orca = createOrcaBots(call)
const found = (await orca.listBots()).bots.filter((b) => b.name === botName)
if (found.length !== 1 || !['done', 'cancel', 'worker'].includes(scenario)) {
  console.error('用法：node scripts/try-real-bot.ts <bot 名字> <done|cancel|worker>')
  process.exit(2)
}

const HARMLESS = '这是插件的联调测试。不要读写任何已有文件，不要访问外部服务。'
const multica = new FakeMultica()
await multica.listen()
const data = memory()
const store = new Store(data, memory()).workspace('test')
await store.saveBindings([binding('agent-test', found[0].id)])
const started = Date.now()
const log = (line: string) => console.log(`${String(Math.round((Date.now() - started) / 1000)).padStart(4)}s ${line}`)
const daemon = new Daemon({
  orca,
  multica: createMultica({ serverUrl: multica.url, token: multica.token }),
  store,
  workspaceId: 'workspace-1',
  openingChat: createLock(),
  version: '0',
  timing: { ...TIMING, poll: 2000, claim: 1000 },
  log,
  onChange: () => {}
})

const finished = async (id: string, ms: number) => {
  let seen = 0
  await until('任务结束', () => {
    const task = multica.task(id)
    for (; seen < task.reports.length; seen++) log(`进度：${task.reports[seen]}`)
    return ['completed', 'failed'].includes(task.status)
  }, ms)
  const task = multica.task(id)
  log(`${task.status}：${task.output ?? task.error}`)
  return task
}

try {
  if (scenario === 'done') {
    multica.addIssue('i1', '联调测试：算一道题', `${HARMLESS}\n请算出 17 乘以 23，回答里写出结果。`)
    const first = multica.assign('agent-test', 'i1')
    daemon.start()
    const one = await finished(first, 5 * MINUTE)
    const second = multica.assign('agent-test', 'i1', { trigger_comment_id: 'c1', trigger_comment_content: '把刚才的结果再加 1，回答里写出新的结果。' })
    const two = await finished(second, 5 * MINUTE)
    log(`第一次答对：${one.output?.includes('391') === true}；追问答对：${two.output?.includes('392') === true}；同一个聊天：${one.session === two.session}`)
  } else if (scenario === 'worker') {
    multica.addIssue('i1', '联调测试：派一个 agent', `${HARMLESS}\n请用 orca orchestration 派一个 agent（不要新建 worktree），让它只回答「7 乘以 8 等于几」。派出去以后先停下，等它回来再写最后的回答。`)
    const id = multica.assign('agent-test', 'i1')
    daemon.start()
    const task = await finished(id, 15 * MINUTE)
    log(`答对：${task.output?.includes('56') === true}；中途报过在等 agent：${task.reports.some((r) => r.startsWith('在等 '))}`)
  } else {
    multica.addIssue('i1', '联调测试：慢慢数数', `${HARMLESS}\n请在前台分 10 次运行 \`sleep 15\`，每次单独运行一条命令，全部做完后写回答。`)
    const id = multica.assign('agent-test', 'i1')
    daemon.start()
    await until('开始跑', () => multica.task(id).reports.includes('处理中'), 2 * MINUTE)
    await new Promise((resolve) => setTimeout(resolve, 40_000))
    const chat = multica.task(id).session!
    const before = (await call('agentSession.history', { sessionId: chat, direction: 'tail', limit: 60 })) as any
    log(`取消前正在跑：${before.page.working}`)
    multica.task(id).status = 'cancelled'
    await until('插件处理完取消', () => multica.task(id).acked, MINUTE)
    log('取消消息已被 Orca 收下')
    await until('bot 停下', async () => !(await orca.chatState(chat, '')).working, 4 * MINUTE)
    const after = (await call('agentSession.history', { sessionId: chat, direction: 'tail', limit: 100 })) as any
    const items = after.page.items as any[]
    log(`bot 停下了。一共 ${items.filter((i) => i.body.kind === 'turn').length} 轮；工具调用 ${items.filter((i) => i.body.kind === 'tool-call').length} 次（没插进去的话会跑满 10 次）`)
    log(`消息怎么进去的：${JSON.stringify(after.page.submissions.map((s: any) => s.answeredInTurn?.via ?? s.dispatchState))}`)
  }
} finally {
  await daemon.stop()
  await multica.close()
}
