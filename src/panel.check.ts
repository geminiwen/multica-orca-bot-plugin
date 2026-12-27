// 面板所有状态的固定夹具数据，供预览与测试使用，不会碰真实的 Orca 和 Multica。
import { defineCheck } from 'orca/testing'
import { PANEL_SCENARIOS } from './panel/scenarios.ts'

export default defineCheck({
  empty: { requests: { overview: PANEL_SCENARIOS.firstUse.overview! } },
  loggedIn: { requests: { overview: PANEL_SCENARIOS.loggedIn.overview! } },
  connected: { requests: { overview: PANEL_SCENARIOS.connectedEmpty.overview! } },
  busy: { requests: { overview: PANEL_SCENARIOS.normal.overview! } },
  multiSite: { requests: { overview: PANEL_SCENARIOS.multiSite.overview! } },
  offline: { requests: { overview: PANEL_SCENARIOS.offline.overview! } },
  expired: { requests: { overview: PANEL_SCENARIOS.expired.overview! } },
  botIssues: { requests: { overview: PANEL_SCENARIOS.botIssues.overview! } },
  orcaUnreachable: { requests: { overview: PANEL_SCENARIOS.orcaUnreachable.overview! } }
})
