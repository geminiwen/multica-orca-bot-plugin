import { chmodSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { readResult } from '../src/daemon/brief.ts'
import { checkServerUrl } from '../src/multica/client.ts'
import { createOrcaCall, socketDirIsTrusted } from '../src/orca/socket.ts'
import * as worker from '../src/worker.ts'
import { FakeOrca } from './fakes.ts'

test('标记只认最后一行、只认本次任务的编号', () => {
  assert.deepEqual(readResult('好了\n\n`[[multica-done:ab12]]`\n', 'ab12'), { ok: true, text: '好了' })
  assert.deepEqual(readResult('不行\n**[[multica-failed:ab12]]**', 'ab12'), { ok: false, text: '不行' })
  assert.equal(readResult('做完我会写 [[multica-done:ab12]]，现在还没好', 'ab12'), null)
  assert.equal(readResult('还没做完，先不发 [[multica-done:ab12]]', 'ab12'), null)
  assert.equal(readResult('好了\n[[multica-done:ffff]]', 'ab12'), null)
})

test('服务器地址：只接受 https 或本机', () => {
  assert.equal(checkServerUrl(' https://multica.example.test/ '), 'https://multica.example.test')
  assert.equal(checkServerUrl('http://localhost:8080'), 'http://localhost:8080')
  for (const bad of ['http://multica.example.test', 'http://localhost.example.test', 'https://a:b@example.test', 'nope']) {
    assert.throws(() => checkServerUrl(bad), /服务器地址/)
  }
})

test('socket 在 /tmp 下时，目录必须只属于自己', () => {
  const uid = process.getuid!()
  assert.equal(socketDirIsTrusted('/Users/me/Library/orca/o.sock'), true)
  assert.equal(socketDirIsTrusted(`/tmp/.orca-daemon-${uid + 1}/x/o.sock`), false)
  const name = `test-${process.pid}`
  const parent = `/tmp/.orca-daemon-${uid}`
  // 真的 Orca 也可能在用这个目录，只动自己建的子目录。
  try {
    mkdirSync(parent, { mode: 0o700 })
  } catch {}
  const dir = join(parent, name)
  mkdirSync(dir, { mode: 0o700 })
  try {
    assert.equal(socketDirIsTrusted(join(dir, 'o.sock')), true)
    chmodSync(dir, 0o755)
    assert.equal(socketDirIsTrusted(join(dir, 'o.sock')), false)
  } finally {
    rmSync(dir, { recursive: true })
  }
})

test('Orca 没在运行：马上报错，说得清楚', async () => {
  const call = createOrcaCall(() => '/nonexistent-orca-dir')
  await assert.rejects(call('status.get'), /Orca 没有在运行/)
})

test('没设置过连接：后台不联网，面板能看到 Orca 的情况', async () => {
  const orca = new FakeOrca()
  await orca.listen()
  process.env.ORCA_USER_DATA_PATH = orca.dir
  const host = mockHost({ storage: {
    workspaces: [{ key: 'k1', workspaceId: 'w1', name: '甲', slug: 'jia', serverUrl: 'https://multica.example.test', enabled: false }],
    'ws:k1:bindings': [{ agentId: 'a', agentName: '写代码', botId: 'gone', botName: '老 bot', enabled: true }]
  } })
  const mounted = await mountWorker(worker, { host })
  try {
    const view = await mounted.request('overview')
    assert.deepEqual([view.workspaces[0].daemon, view.available, view.runs], [{ state: 'off' }, [], []])
    assert.ok(view.orca.ok && view.orca.bots.length === 2)
    assert.equal(view.bindings[0].problem, 'bot 已经不存在')
    // 出错时面板拿到的是能看懂的原因。
    assert.deepEqual(await mounted.request('login', { serverUrl: 'http://multica.example.test', token: 'x' }), {
      ok: false, error: 'Multica 服务器地址要用 https（本机地址除外），否则凭证会明文传输'
    })
    assert.deepEqual(mounted.refusals, [])
  } finally {
    await mounted.deactivate()
    await orca.close()
  }
})

test('状态栏显示几个工作区里最要紧的情况', () => {
  assert.equal(worker.statusBar([], 0).tone, 'neutral')
  assert.equal(worker.statusBar([{ state: 'online' }, { state: 'online' }], 2).text, 'Multica 2')
  assert.equal(worker.statusBar([{ state: 'online' }, { state: 'offline', error: 'x' }], 0).tone, 'warning')
  assert.equal(worker.statusBar([{ state: 'offline', error: 'x' }, { state: 'unauthorized' }], 0).tone, 'danger')
})
