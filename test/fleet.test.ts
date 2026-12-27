// 面板上的设置：登录、连接几个工作区、把 agent 对应到 bot。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, assert, test } from 'orca/testing'
import { Fleet } from '../src/daemon/fleet.ts'
import { Store } from '../src/daemon/store.ts'
import { readLocalLogins, type Login } from '../src/multica/login.ts'
import { createOrcaBots } from '../src/orca/bots.ts'
import { createOrcaCall } from '../src/orca/socket.ts'
import { FakeMultica, FakeOrca, FAST, mark, memory, until } from './fakes.ts'

async function setup() {
  const multica = new FakeMultica()
  const orca = new FakeOrca()
  await Promise.all([multica.listen(), orca.listen()])
  const data = memory()
  const secrets = memory()
  const store = new Store(data, secrets)
  const fleets: Fleet[] = []
  /** 本机 multica 登录过的站点。 */
  const logins: Login[] = [{ serverUrl: multica.url, token: multica.token }]
  const open = async () => {
    const fleet = new Fleet({
      orca: createOrcaBots(createOrcaCall(() => orca.dir)),
      store,
      version: '0',
      timing: FAST,
      readLocalLogins: async () => logins,
      log: () => {},
      onChange: () => {}
    })
    fleets.push(fleet)
    await fleet.start()
    return fleet
  }
  const close = async () => {
    await Promise.all(fleets.map((f) => f.stop()))
    await Promise.all([multica.close(), orca.close()])
  }
  return { multica, orca, data, secrets, store, logins, open, close }
}

let env: Awaited<ReturnType<typeof setup>>
afterEach(() => env?.close())

const online = (fleet: Fleet, ...ids: string[]) => until('连上', () => ids.every((id) => fleet.state(id).state === 'online'))

test('同时接几个工作区：各用各的凭证，任务按工作区找到自己的 bot', async () => {
  env = await setup()
  const fleet = await env.open()
  assert.equal(await fleet.signIn(null), 3)
  await fleet.connect('workspace-1')
  await fleet.connect('workspace-3')
  await online(fleet, 'workspace-1', 'workspace-3')
  assert.deepEqual([...env.multica.scoped.values()], ['workspace-1', 'workspace-3'])
  // 登录用的凭证没有存下来。
  assert.ok(!JSON.stringify([...env.data.all, ...env.secrets.all]).includes(env.multica.token))

  // 两个工作区里同名的 agent，对应同一个 bot。
  await fleet.addBinding({ workspaceId: 'workspace-1', agent: { name: '写代码' }, botId: 'bot-dev' })
  await fleet.addBinding({ workspaceId: 'workspace-3', agent: { name: '写代码' }, botId: 'bot-dev' })
  const [a, b] = await env.store.bindings()
  assert.deepEqual([a.workspaceId, b.workspaceId], ['workspace-1', 'workspace-3'])
  assert.ok(env.multica.agents.every((x) => x.permission_mode === 'private'))

  env.multica.addIssue('i1', '甲的活')
  env.multica.addIssue('i3', '丙的活')
  const first = env.multica.assign(a.agentId, 'i1', {}, 'workspace-1')
  const third = env.multica.assign(b.agentId, 'i3', {}, 'workspace-3')
  await until('两个聊天', () => env.orca.chatsOf('bot-dev').filter((c) => c.inbox.length === 1).length === 2)
  for (const chat of env.orca.chatsOf('bot-dev')) env.orca.reply(chat, `${chat.inbox[0].text.match(/.的活/)![0]}做完了\n${mark(chat.inbox[0].text, 'done')}`)
  await until('都完成', () => [first, third].every((id) => env.multica.task(id).status === 'completed'))
  assert.equal(env.multica.task(first).output, '甲的活做完了')
  assert.equal(env.multica.task(third).output, '丙的活做完了')
})

test('重启后自动连上；断开的不连，断开期间也不影响别的工作区', async () => {
  env = await setup()
  const first = await env.open()
  await first.signIn(null)
  await first.connect('workspace-1')
  await first.connect('workspace-2')
  await online(first, 'workspace-1', 'workspace-2')
  await first.disconnect('workspace-2')
  await first.stop()

  const second = await env.open()
  await online(second, 'workspace-1')
  assert.equal(second.state('workspace-2').state, 'off')
  // 凭证还在，重新连接不用再登录。
  await second.connect('workspace-2')
  await online(second, 'workspace-1', 'workspace-2')
  assert.equal(env.multica.scoped.size, 2)
})

test('凭证失效：重新连接时换上新凭证', async () => {
  env = await setup()
  const first = await env.open()
  await first.signIn(null)
  await first.connect('workspace-1')
  await online(first, 'workspace-1')
  await first.stop()
  env.multica.scoped.clear()

  const second = await env.open()
  await until('发现失效', () => second.state('workspace-1').state === 'unauthorized')
  // 本机登录还在，直接重新连接就能换上新凭证。
  await second.connect('workspace-1')
  await online(second, 'workspace-1')
  assert.equal((await env.store.workspaces()).length, 1)
})

test('登录后插件重新加载：找到的工作区还在，可以接着连；登录凭证没有存', async () => {
  env = await setup()
  const first = await env.open()
  await first.signIn(null)
  await first.stop()
  assert.ok(!JSON.stringify([...env.data.all, ...env.secrets.all]).includes(env.multica.token))
  const second = await env.open()
  assert.equal(second.found().length, 3)
  await second.connect('workspace-2')
  await online(second, 'workspace-2')
})

test('手动填的凭证本来就只限一个工作区：直接用它', async () => {
  env = await setup()
  env.multica.scoped.set('pasted-token', 'workspace-2')
  const fleet = await env.open()
  assert.equal(await fleet.signIn({ serverUrl: env.multica.url, token: ' pasted-token ' }), 1)
  assert.deepEqual(fleet.found().map((w) => w.id), ['workspace-2'])
  await fleet.connect('workspace-2')
  await online(fleet, 'workspace-2')
  assert.equal(await env.store.token('workspace-2'), 'pasted-token')
  await fleet.stop()
  const second = await env.open()
  assert.deepEqual(second.found(), [])
  await assert.rejects(second.connect('workspace-3'), /先登录/)
})

test('只能选用这个 runtime、还没有对应关系的 agent；重名和不存在的 bot 都说明原因', async () => {
  env = await setup()
  env.multica.agents.push(
    { id: 'mine', name: '我的', runtime_id: 'runtime-1', workspace: 'workspace-1' },
    { id: 'other', name: '别的电脑上的', runtime_id: 'runtime-x', workspace: 'workspace-1' }
  )
  const fleet = await env.open()
  await assert.rejects(fleet.agents('workspace-1'), /还没有连上/)
  await fleet.signIn(null)
  await fleet.connect('workspace-1')
  await online(fleet, 'workspace-1')
  assert.deepEqual((await fleet.agents('workspace-1')).map((a) => a.id), ['mine'])
  await assert.rejects(fleet.addBinding({ workspaceId: 'workspace-1', agent: { id: 'other' }, botId: 'bot-dev' }), /不能选/)
  await assert.rejects(fleet.addBinding({ workspaceId: 'workspace-1', agent: { name: '新的' }, botId: 'gone' }), /已经不存在/)
  assert.equal(env.multica.agents.length, 2, 'bot 不存在时不会先建 agent')
  await assert.rejects(fleet.addBinding({ workspaceId: 'workspace-1', agent: { name: '我的' }, botId: 'bot-dev' }), /换个名字/)

  await fleet.addBinding({ workspaceId: 'workspace-1', agent: { id: 'mine' }, botId: 'bot-dev' })
  assert.deepEqual(await fleet.agents('workspace-1'), [])
  await fleet.setBindingEnabled('mine', false)
  assert.equal((await env.store.bindings())[0].enabled, false)
  await fleet.removeBinding('mine')
  assert.deepEqual(await env.store.bindings(), [])
  assert.equal(env.multica.agents.length, 2, 'Multica 里的 agent 还在')
})

async function secondSite() {
  const other = new FakeMultica()
  other.token = 'other-login-token'
  other.workspaces = [{ id: 'workspace-9', name: '工作区 1', slug: 'w9' }]
  await other.listen()
  return other
}

test('几个站点同时连：登录第二个不会顶掉第一个，任务各回各的站点', async () => {
  env = await setup()
  const other = await secondSite()
  try {
    const fleet = await env.open()
    await fleet.signIn(null)
    assert.equal(await fleet.signIn({ serverUrl: other.url, token: other.token }), 1)
    assert.equal(fleet.found().length, 4)
    await fleet.connect('workspace-1')
    await fleet.connect('workspace-9')
    await online(fleet, 'workspace-1', 'workspace-9')
    assert.deepEqual([env.multica.registered, other.registered], [1, 1])

    await fleet.addBinding({ workspaceId: 'workspace-9', agent: { name: '写代码' }, botId: 'bot-dev' })
    assert.deepEqual([env.multica.agents.length, other.agents.length], [0, 1])
    env.orca.onMessage = (chat, text) => env.orca.reply(chat, `好了\n${mark(text, 'done')}`)
    other.addIssue('i9', '另一个站点的活')
    const id = other.assign(other.agents[0].id, 'i9', {}, 'workspace-9')
    await until('完成', () => other.task(id).status === 'completed')

    // 一个站点断线，另一个不受影响。
    await other.close()
    await until('发现断线', () => fleet.state('workspace-9').state === 'offline')
    assert.equal(fleet.state('workspace-1').state, 'online')
  } finally {
    await other.close().catch(() => {})
  }
})

test('本机登录过几个站点：一次都找出来；有一个登不上时说明是哪个，其他照常', async () => {
  env = await setup()
  const other = await secondSite()
  try {
    env.logins.push({ serverUrl: other.url, token: other.token })
    const fleet = await env.open()
    assert.equal(await fleet.signIn(null), 4)

    env.logins[1] = { serverUrl: other.url, token: 'expired' }
    const second = await env.open()
    await assert.rejects(second.signIn(null), new RegExp(`登录 ${new URL(other.url).host} 没有成功`))
    assert.equal(second.found().length, 3)
    await second.connect('workspace-1')
    await online(second, 'workspace-1')
  } finally {
    await other.close()
  }
})

test('读本机登录信息：包括 --profile 建的；一个都没有时说明怎么办', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'multica-login-'))
  try {
    await assert.rejects(readLocalLogins(dir), /multica login/)
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ server_url: 'https://multica.example.test' }))
    await assert.rejects(readLocalLogins(dir), /multica login/)
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ server_url: 'https://a.example.test', token: 'fake-a' }))
    mkdirSync(join(dir, 'profiles', 'b'), { recursive: true })
    writeFileSync(join(dir, 'profiles', 'b', 'config.json'), JSON.stringify({ server_url: 'https://b.example.test', token: 'fake-b' }))
    assert.deepEqual(await readLocalLogins(dir), [
      { serverUrl: 'https://a.example.test', token: 'fake-a' },
      { serverUrl: 'https://b.example.test', token: 'fake-b' }
    ])
  } finally {
    rmSync(dir, { recursive: true })
  }
})
