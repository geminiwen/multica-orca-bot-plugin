import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panelModule from './panel'
import type { Overview } from './protocol.ts'

let panel: TestPanel | undefined
afterEach(() => panel?.unmount())

const base: Overview = {
  connection: { serverUrl: 'https://multica.example.test', enabled: true },
  daemon: { state: 'online' },
  orca: { ok: true, version: '1.4.324', bots: 2 },
  bindings: [],
  runs: []
}

test('任务有变化时面板跟着更新', async () => {
  let view = base
  panel = await mount(panelModule, { host: mockHost({ requests: { overview: () => view } }) })
  assert.ok(panel.find({ type: 'Text', text: '没有任务' }))
  view = { ...base, runs: [{ taskId: 't', issueKey: 'FAKE-1', agentName: '写代码', botName: '开发 bot', step: '在等 2 个 agent', startedAt: 0 }] }
  await panel.post('changed', { runs: 1 })
  await panel.settled()
  assert.equal(panel.find({ type: 'ListItem' })?.props.title, 'FAKE-1 · 在等 2 个 agent')
  assert.deepEqual(panel.errors, [])
})

test('后台没有回答时显示错误，可以重试', async () => {
  let ok = false
  panel = await mount(panelModule, {
    host: mockHost({
      requests: {
        overview: () => {
          if (!ok) throw new Error('boom')
          return base
        }
      }
    })
  })
  assert.ok(panel.find({ type: 'Callout' }))
  ok = true
  await panel.press({ role: 'button', text: '重试' })
  assert.equal(panel.find({ type: 'Callout' }), null)
})
