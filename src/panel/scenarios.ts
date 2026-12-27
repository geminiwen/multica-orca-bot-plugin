// 所有面板状态的示例数据：供 panel.check.ts、测试与设计预览共用，不接触真实的 Orca 或 Multica。
import type { BindingView, Overview, WorkspaceView } from '../protocol.ts'
import type { PanelState } from './state.ts'

export interface PanelScenario {
  id: string
  label: string
  overview: Overview | null
  ui?: Partial<PanelState>
}

const FIXED_NOW = 1_760_000_000_000

export const SCENARIO_NOW = FIXED_NOW

const orcaOk: Overview['orca'] = {
  ok: true,
  bots: [
    { id: 'b1', name: '开发 bot', paused: false },
    { id: 'b2', name: '调研 bot', paused: true },
    { id: 'b3', name: '发布 bot', paused: false }
  ]
}

const space = (id: string, name: string, extra: Partial<WorkspaceView> = {}): WorkspaceView => ({
  id,
  name,
  slug: id,
  serverUrl: 'https://multica.example.test',
  enabled: true,
  daemon: { state: 'online' },
  ...extra
})

const normalBindings: BindingView[] = [
  {
    agentId: 'a1',
    agentName: '写代码',
    workspaceId: 'w1',
    workspaceName: '核心研发',
    botName: '开发 bot',
    enabled: true,
    problem: null
  },
  {
    agentId: 'a2',
    agentName: '查资料',
    workspaceId: 'w2',
    workspaceName: '产品设计',
    botName: '调研 bot',
    enabled: false,
    problem: 'bot 已暂停'
  },
  {
    agentId: 'a3',
    agentName: '发版本',
    workspaceId: 'w1',
    workspaceName: '核心研发',
    botName: '发布 bot',
    enabled: true,
    problem: null
  }
]

const emptyOverview: Overview = {
  orca: orcaOk,
  workspaces: [],
  available: [],
  bindings: [],
  runs: []
}

const makeOverview = (patch: Partial<Overview>): Overview => ({
  ...emptyOverview,
  ...patch
})

export const PANEL_SCENARIOS: Record<string, PanelScenario> = {
  firstUse: {
    id: 'firstUse',
    label: '首次使用',
    overview: makeOverview({})
  },
  firstUseManual: {
    id: 'firstUseManual',
    label: '首次使用（手动填写）',
    overview: makeOverview({}),
    ui: { manualOpen: true, serverUrl: 'https://multica.example.test' }
  },
  loggedIn: {
    id: 'loggedIn',
    label: '已登录未连接',
    overview: makeOverview({
      available: [
        { id: 'w1', name: '核心研发', slug: 'core-eng', serverUrl: 'https://multica.example.test' },
        { id: 'w2', name: '产品设计', slug: 'product-design', serverUrl: 'https://multica.example.test' },
        { id: 'w3', name: '基础设施', slug: 'infra-ops', serverUrl: 'https://multica.example.test' }
      ]
    })
  },
  connectedEmpty: {
    id: 'connectedEmpty',
    label: '已连接无对应',
    overview: makeOverview({
      workspaces: [space('w1', '核心研发')]
    }),
    ui: { addOpen: true }
  },
  addNewAgent: {
    id: 'addNewAgent',
    label: '新建 Agent 表单',
    overview: makeOverview({
      workspaces: [space('w1', '核心研发'), space('w2', '产品设计')]
    }),
    ui: {
      addOpen: true,
      workspace: 'w1',
      agents: [{ id: 'a10', name: '重构助手' }],
      agent: '__new__',
      agentName: '测试守护',
      bot: 'b1'
    }
  },
  normal: {
    id: 'normal',
    label: '正常使用',
    overview: makeOverview({
      workspaces: [
        space('w1', '核心研发'),
        space('w2', '产品设计', { serverUrl: 'https://design.multica.test' }),
        space('w3', '基础设施', { enabled: false, daemon: { state: 'off' } })
      ],
      bindings: normalBindings,
      runs: [
        {
          taskId: 't1',
          issueKey: 'MUL-142',
          agentName: '写代码',
          botName: '开发 bot',
          workspaceName: '核心研发',
          step: '在等 2 个 agent',
          startedAt: FIXED_NOW - 3 * 60_000
        },
        {
          taskId: 't2',
          issueKey: 'MUL-148',
          agentName: '查资料',
          botName: '',
          workspaceName: '产品设计',
          step: '准备中',
          startedAt: FIXED_NOW - 18_000
        }
      ]
    })
  },
  multiSite: {
    id: 'multiSite',
    label: '几个站点',
    overview: makeOverview({
      workspaces: [
        space('w1', '核心研发', { slug: 'core-eng' }),
        space('w2', '核心研发', { slug: 'core', serverUrl: 'https://multica.partner.test' })
      ],
      available: [{ id: 'w3', name: '基础设施', slug: 'infra-ops', serverUrl: 'https://multica.example.test' }],
      bindings: normalBindings.slice(0, 2).map((b) => ({ ...b, workspaceName: '核心研发' }))
    })
  },
  offline: {
    id: 'offline',
    label: '工作区离线',
    overview: makeOverview({
      workspaces: [
        space('w1', '核心研发', {
          daemon: { state: 'offline', error: '连不上 Multica 服务器（heartbeat 超时）' }
        }),
        space('w2', '产品设计')
      ],
      bindings: normalBindings.slice(0, 2)
    })
  },
  expired: {
    id: 'expired',
    label: '登录凭证失效',
    overview: makeOverview({
      workspaces: [
        space('w1', '核心研发', { daemon: { state: 'unauthorized' } }),
        space('w2', '产品设计')
      ],
      bindings: normalBindings.slice(0, 2)
    })
  },
  botIssues: {
    id: 'botIssues',
    label: 'Bot 缺失或暂停',
    overview: makeOverview({
      workspaces: [space('w1', '核心研发'), space('w2', '产品设计')],
      bindings: [
        {
          agentId: 'a1',
          agentName: '写代码',
          workspaceId: 'w1',
          workspaceName: '核心研发',
          botName: '旧开发 bot',
          enabled: true,
          problem: 'bot 已经不存在'
        },
        {
          agentId: 'a2',
          agentName: '查资料',
          workspaceId: 'w2',
          workspaceName: '产品设计',
          botName: '调研 bot',
          enabled: true,
          problem: 'bot 已暂停'
        }
      ]
    })
  },
  orcaUnreachable: {
    id: 'orcaUnreachable',
    label: '连不上 Orca',
    overview: makeOverview({
      orca: { ok: false, error: 'Orca 没有在运行，或者还没启动完' },
      workspaces: [space('w1', '核心研发')],
      bindings: [normalBindings[0]]
    })
  },
  actionBusy: {
    id: 'actionBusy',
    label: '操作进行中',
    overview: makeOverview({
      workspaces: [space('w1', '核心研发'), space('w2', '产品设计')],
      bindings: [normalBindings[0]]
    }),
    ui: { busy: '正在读取 Agent' }
  },
  actionFailed: {
    id: 'actionFailed',
    label: '操作失败',
    overview: makeOverview({
      workspaces: [space('w1', '核心研发')],
      available: [{ id: 'w2', name: '产品设计', slug: 'product-design', serverUrl: 'https://multica.example.test' }],
      bindings: [normalBindings[0]]
    }),
    ui: { problem: '工作区里已经有叫「写代码」的 agent，请换个名字' }
  },
  backendFailed: {
    id: 'backendFailed',
    label: '后台无响应',
    overview: null,
    ui: { failed: '插件后台没有响应，请稍后重试' }
  }
}
