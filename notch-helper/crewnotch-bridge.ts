// CrewNotch bridge plugin for opencode.
//
// Listens to opencode plugin events and POSTs the same hook JSON shape that
// crew-notch-hook.py uses for Claude Code, so the existing pty-server
// handleHookEvent() handler at http://127.0.0.1:18317 routes them without
// schema changes. The opencode DB sessionID travels in
// event.properties.sessionID and is matched on the terminal record's
// openCodeSessionId field (see handleHookEvent() in pty-server/server.ts).
//
// Install: copy this file into ~/.config/opencode/plugins/ (global) or
// .opencode/plugins/ (project). opencode auto-loads .ts/.js modules there
// at startup. No package.json or build step required.
//
// Layer 3 (permission.asked → notch approval flow): when opencode fires
// `permission.asked`, the plugin POSTs to /permission on pty-server, which
// blocks until the Swift notch user clicks Approve/Deny (or 5min timeout
// auto-denies). The decision is then forwarded to opencode via
// `client.permission.reply()`. NOTE: the plugin SDK client context does not
// expose `client.permission.reply()` in current opencode versions — Layer 3
// is therefore non-functional until opencode exposes that API. The handler
// is kept so it works automatically once the SDK lands it.

import type { Plugin } from "@opencode-ai/plugin"

const NOTCH_URL = "http://127.0.0.1:18317"
const PERMISSION_TIMEOUT_MS = 330_000

async function post(payload: Record<string, unknown>): Promise<void> {
  try {
    await fetch(NOTCH_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    })
  } catch {
    // pty-server / notch not running — swallow
  }
}

async function postPermissionBlocking(
  payload: Record<string, unknown>,
): Promise<{ decision: "approve" | "deny" } | null> {
  try {
    const resp = await fetch(`${NOTCH_URL}/permission`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(PERMISSION_TIMEOUT_MS),
    })
    const result = (await resp.json().catch(() => ({}))) as { decision?: string }
    if (result.decision === "approve") return { decision: "approve" }
    return { decision: "deny" }
  } catch {
    return null
  }
}

function describeToolCall(props: any): { toolName: string; toolInput: string } {
  const tool = props?.tool ?? props
  const name: string = tool?.name ?? tool?.metadata?.name ?? props?.name ?? ""
  const args: any = tool?.arguments ?? tool?.args ?? tool?.input ?? props?.arguments ?? {}
  let display = ""
  if (typeof args === "string") {
    display = args
  } else if (args && typeof args === "object") {
    display =
      args.command ??
      args.description ??
      args.file_path ??
      args.query ??
      args.prompt ??
      args.url ??
      ""
  }
  const toolInput = display ? `${name}: ${String(display).slice(0, 180)}` : String(name)
  return { toolName: name, toolInput }
}

async function handlePermissionAsked(
  internalFetch: ((req: Request) => Promise<Response>) | null,
  serverPort: number,
  sessionID: string,
  requestID: string,
  props: any,
  cwd: string,
): Promise<void> {
  const permType = props?.permission ?? "unknown"
  const patterns: string[] = props?.patterns ?? []
  const toolRef = props?.tool ?? {}
  const toolName = toolRef?.name ?? `permission.${permType}`
  const args = patterns.length > 0 ? { patterns, permission: permType } : { permission: permType }
  const result = await postPermissionBlocking({
    session_id: sessionID,
    cwd,
    tool_name: toolName,
    tool_input: args,
  })
  const reply = result?.decision === "approve" ? "once" : "reject"
  if (!internalFetch) return
  try {
    await internalFetch(new Request(`http://localhost:${serverPort}/permission/${requestID}/reply`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reply }),
    }))
  } catch {}
}

export const CrewNotchBridge: Plugin = async ({ directory, client, serverUrl }: any) => {
  const serverPort = serverUrl ? parseInt(serverUrl.port) || 4096 : 4096
  const internalFetch: ((req: Request) => Promise<Response>) | null =
    client?._client?.getConfig?.()?.fetch || null
  return {
    event: async ({ event }) => {
      const props = (event.properties ?? {}) as any
      const sessionID: string | undefined = props.sessionID
      if (!sessionID) return
      const cwd = directory

      switch (event.type) {
        case "message.updated": {
          const msg = props.message ?? props
          const role = msg?.role ?? props.role
          if (role !== "user") return
          const content = msg?.content
          const text =
            Array.isArray(content)
              ? content.find((c: any) => c?.type === "text")?.text
              : typeof content === "string"
                ? content
                : content?.text
          if (text) {
            await post({
              event: "UserPromptSubmit",
              session_id: sessionID,
              cwd,
              prompt: String(text).slice(0, 200),
            })
          }
          return
        }
        case "tool.execute.before": {
          const { toolName, toolInput } = describeToolCall(props)
          await post({
            event: "PreToolUse",
            session_id: sessionID,
            cwd,
            tool_name: toolName,
            tool_input: { display: toolInput },
          })
          return
        }
        case "tool.execute.after": {
          return
        }
        case "session.idle": {
          await post({
            event: "Stop",
            session_id: sessionID,
            cwd,
          })
          return
        }
        case "session.error": {
          await post({
            event: "Notification",
            session_id: sessionID,
            cwd,
            message: String(props.error ?? "session error").slice(0, 120),
          })
          return
        }
        case "permission.asked":
        case "permission.updated": {
          const requestID: string | undefined = props.id ?? props.requestID
          if (!requestID) return
          void handlePermissionAsked(internalFetch, serverPort, sessionID, requestID, props, cwd)
          return
        }
      }
    },
  }
}
