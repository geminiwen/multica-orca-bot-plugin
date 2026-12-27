// `orca plugin check` 每个场景画一次面板。后台的回答都是写死的，不会碰真实的 Orca 和 Multica。
import { defineCheck } from 'orca/testing'

const orca = { ok: true as const, version: '1.4.324', bots: 4 }
const connection = { serverUrl: 'https://multica.example.test', enabled: true }
const bindings = [
  { agentName: '写代码', botName: '开发 bot', enabled: true, problem: null },
  { agentName: '查资料', botName: '调研 bot', enabled: false, problem: 'bot 已经不存在' }
]

export default defineCheck({
  empty: { requests: { overview: { connection: null, daemon: { state: 'off' }, orca, bindings: [], runs: [] } } },
  busy: {
    requests: {
      overview: {
        connection,
        daemon: { state: 'online' },
        orca,
        bindings,
        runs: [
          { taskId: 't1', issueKey: 'MUL-1', agentName: '写代码', botName: '开发 bot', step: '在等 2 个 agent', startedAt: 0 },
          { taskId: 't2', issueKey: 'MUL-2', agentName: '查资料', botName: '', step: '准备中', startedAt: 0 }
        ]
      }
    }
  },
  offline: { requests: { overview: { connection, daemon: { state: 'offline', error: '连不上 Multica 服务器（heartbeat）' }, orca: { ok: false, error: 'Orca 没有在运行，或者还没启动完' }, bindings, runs: [] } } },
  unauthorized: { requests: { overview: { connection, daemon: { state: 'unauthorized' }, orca, bindings, runs: [] } } }
})
