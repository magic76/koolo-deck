/** @jsxImportSource @opentui/solid */
import type { TuiPlugin, TuiPluginModule } from "@opencode-ai/plugin/tui"
import { createMemo, createSignal, Show } from "solid-js"

type AssistantMsg = {
  role: "assistant"
  tokens: { input: number; output: number; reasoning: number; cache: { read: number; write: number } }
  providerID: string
  modelID: string
}

type ModelLike = { limit: { context: number }; name?: string }
type ProviderLike = { id: string; models: Record<string, ModelLike> }

function computeUsage(messages: ReadonlyArray<any>, providers: ReadonlyArray<ProviderLike | undefined>) {
  const last = [...messages].reverse().find((m): m is AssistantMsg =>
    m?.role === "assistant" && m?.tokens?.output > 0
  )
  if (!last) return null

  const t = last.tokens
  const total = t.input + t.output + t.reasoning + t.cache.read + t.cache.write
  if (total <= 0) return null

  const provider = providers.find((p) => p?.id === last.providerID)
  const model = provider?.models?.[last.modelID]
  if (!model?.limit?.context) return null

  return {
    pct: Math.round((total / model.limit.context) * 100),
    total,
    ctx: model.limit.context,
    modelName: model.name ?? last.modelID,
  }
}

function StatusRow(props: { api: any }) {
  const theme = () => props.api.theme.current
  const [tick, setTick] = createSignal(0)

  const timer = setInterval(() => setTick((t) => t + 1), 2000)

  const data = createMemo(() => {
    void tick()
    const route = props.api.route?.current
    let sid = ""
    if (route?.name === "session") {
      sid = route.params?.sessionID ?? ""
    }
    if (!sid) return { label: "🧠 —", color: theme().textMuted, modelName: "", cost: "" }

    const session = props.api.state.session.get(sid)
    const messages = props.api.state.session.messages(sid)
    if (!messages || messages.length === 0) return { label: "🧠 —", color: theme().textMuted, modelName: "", cost: "" }

    const u = computeUsage(messages, props.api.state.provider)
    if (!u) return { label: "🧠 —", color: theme().textMuted, modelName: "", cost: "" }

    const color = u.pct >= 80 ? theme().error : u.pct >= 50 ? theme().warning : theme().textMuted
    const cost = session?.cost && session.cost > 0
      ? session.cost < 0.01 ? "<$0.01" : `$${session.cost.toFixed(2)}`
      : ""

    return {
      label: `🧠 ${u.pct}%`,
      color,
      modelName: u.modelName,
      cost,
    }
  })

  return (
    <box width="100%" paddingLeft={2} paddingRight={2} flexDirection="row" flexShrink={0} gap={2}>
      <text fg={data().color}>{data().label}</text>
      <Show when={data().modelName}>
        <text fg={theme().textMuted}>·</text>
        <text fg={theme().textMuted}>{data().modelName}</text>
      </Show>
      <box flexGrow={1} />
      <Show when={data().cost}>
        <text fg={theme().textMuted}>{data().cost}</text>
      </Show>
    </box>
  )
}

const tui: TuiPlugin = async (api) => {
  api.slots.register({
    order: 100,
    slots: {
      app_bottom() {
        return <StatusRow api={api} />
      },
    },
  })
}

const plugin: TuiPluginModule & { id: string } = {
  id: "crew-deck:context-status",
  tui,
}

export default plugin
