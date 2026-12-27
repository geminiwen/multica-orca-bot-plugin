// 面板入口：把 Orca frame bridge 接到状态机与 DOM 渲染器。
import { renderPanel, syncPanelInputState, updateRelativeTimes } from './render.ts'
import { createPanelController, type PanelBridge, type PluginRequestMap } from './state.ts'

const root = document.getElementById('app')

if (root && typeof orca !== 'undefined') {
  const bridge: PanelBridge = {
    request<K extends keyof PluginRequestMap>(
      name: K,
      input?: PluginRequestMap[K]['input']
    ): Promise<PluginRequestMap[K]['output']> {
      const req = orca.plugin.request as (name: string, input?: unknown) => Promise<unknown>
      return req(name, input) as Promise<PluginRequestMap[K]['output']>
    },
    on(event, handler) {
      return orca.plugin.on(event, handler)
    }
  }

  let tickTimer: number | null = null

  const syncTicker = () => {
    const hasRuns = (controller.state.overview?.runs.length ?? 0) > 0
    if (hasRuns && tickTimer === null) {
      tickTimer = window.setInterval(() => updateRelativeTimes(root), 30_000)
    } else if (!hasRuns && tickTimer !== null) {
      window.clearInterval(tickTimer)
      tickTimer = null
    }
  }

  const controller = createPanelController(bridge, (reason) => {
    if (reason === 'input') {
      syncPanelInputState(root, controller.state)
      return
    }
    renderPanel(document, root, controller)
    syncTicker()
  })

  renderPanel(document, root, controller)
  void controller.start()

  window.addEventListener('beforeunload', () => {
    if (tickTimer !== null) window.clearInterval(tickTimer)
    controller.dispose()
  })
}
