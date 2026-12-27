// 侧栏面板。现在只能看；设置连接和对应表在计划的第 4 步做。
import { atom, Badge, Button, Callout, EmptyState, Heading, KeyValue, List, ListItem, plugin, read, RelativeTime, Row, set, Spinner, Stack, Text, type PanelContext } from 'orca'
import type { Overview } from './protocol.ts'

const overview = atom<Overview | null>(null)
const failed = atom<string | null>(null)

let loading = false
let again = false

/** 读取期间又有变化，就读完再读一次，不会漏掉最后的状态。 */
async function load(): Promise<void> {
  if (loading) {
    again = true
    return
  }
  loading = true
  do {
    again = false
    try {
      set(overview, await plugin.request('overview'))
      set(failed, null)
    } catch (error) {
      set(failed, (error as Error).message)
    }
  } while (again)
  loading = false
}

export function setup(ctx: PanelContext): void {
  loading = false
  ctx.subscriptions.push(plugin.on('changed', () => void load()))
  void load()
}

type Tone = 'success' | 'warning' | 'danger' | 'neutral'

export function connectionText(view: Overview): { value: string; tone: Tone } {
  if (!view.connection) return { value: '还没有设置', tone: 'neutral' }
  switch (view.daemon.state) {
    case 'online': return { value: '已连接', tone: 'success' }
    case 'connecting': return { value: '正在连接', tone: 'neutral' }
    case 'offline': return { value: '离线，正在重试', tone: 'warning' }
    case 'unauthorized': return { value: '访问凭证失效', tone: 'danger' }
    default: return { value: '已断开', tone: 'neutral' }
  }
}

function Status({ view }: { view: Overview }) {
  const connection = connectionText(view)
  return (
    <KeyValue
      items={[
        { label: 'Multica', value: connection.value, tone: connection.tone },
        ...(view.connection ? [{ label: '服务器', value: view.connection.serverUrl }] : []),
        view.orca.ok
          ? { label: 'Orca', value: `${view.orca.version ?? '版本未知'}，${view.orca.bots} 个 bot`, tone: 'success' as Tone }
          : { label: 'Orca', value: '连不上', tone: 'danger' as Tone }
      ]}
    />
  )
}

export default function Panel() {
  const view = read(overview)
  const error = read(failed)
  if (!view) {
    if (!error) return <Spinner label="正在读取" />
    return (
      <Stack gap="md">
        <Callout tone="danger" title="读不到插件后台"><Text size="sm">{error}</Text></Callout>
        <Button icon="refresh" variant="outline" onPress={load}>重试</Button>
      </Stack>
    )
  }
  return (
    <Stack gap="md">
      <Status view={view} />
      {!view.orca.ok ? <Callout tone="danger" title="连不上 Orca"><Text size="sm">{view.orca.error}</Text></Callout> : null}
      {view.daemon.state === 'offline' ? <Callout tone="warning" title="连不上 Multica"><Text size="sm">{view.daemon.error}</Text></Callout> : null}

      <Heading level={3}>正在跑的任务</Heading>
      {view.runs.length === 0 ? <Text size="sm" muted>没有任务</Text> : (
        <List label="正在跑的任务">
          {view.runs.map((run) => (
            <ListItem key={run.taskId} title={`${run.issueKey || '任务'} · ${run.step}`} description={`${run.agentName} → ${run.botName || '还没找到 bot'}`}>
              <RelativeTime at={run.startedAt} muted />
            </ListItem>
          ))}
        </List>
      )}

      <Heading level={3}>agent 和 bot</Heading>
      {view.bindings.length === 0 ? <EmptyState icon="bot" title="还没有对应关系" description="设置功能还在开发。" /> : (
        <List label="agent 和 bot">
          {view.bindings.map((b) => (
            <ListItem key={b.agentName} title={b.agentName} description={b.botName}>
              <Row gap="xs">
                {b.problem ? <Badge tone="danger">{b.problem}</Badge> : null}
                <Badge tone={b.enabled ? 'success' : 'neutral'}>{b.enabled ? '启用' : '停用'}</Badge>
              </Row>
            </ListItem>
          ))}
        </List>
      )}
    </Stack>
  )
}
