<script lang="ts">
  // Help pane — bilingual feature manual driven by i18n t().
  // Three sections (quickStart / features / troubleshooting) with
  // data from strings.ts. Switching locale in Settings → General
  // re-renders this pane automatically via $effectiveLocale.
  import { effectiveLocale } from '../../i18n/locale';
  import { t, strings as stringsStore } from '../../i18n/strings';

  // Re-evaluate t() whenever locale flips.
  const strings = $derived($stringsStore);
  void $effectiveLocale;
</script>

<div class="settings-pane" data-pane="help">
  <div class="settings-section pane-section">
    <h3>{strings.help.sectionTitle('quickStart')}</h3>
    <ul class="help-list">
      {#each strings.help.quickStart as line}
        <li>{@html line}</li>
      {/each}
    </ul>
  </div>

  <div class="settings-section pane-section">
    <h3>{strings.help.sectionTitle('features')}</h3>
    <ul class="help-list">
      {#each strings.help.features as f}
        <li>
          <b>{f.label}</b> — {@html f.desc}
        </li>
      {/each}
    </ul>
  </div>

  <div class="settings-section pane-section">
    <h3>Getting Started — Environment Setup</h3>
    <p class="help-desc">Before using Koolo Deck, you need:</p>
    <ol class="help-list">
      <li><b>Koolo Deck app running</b> — the app hosts a local WebSocket server on <code>:18316</code>. This is how agents talk to each other.</li>
      <li><b>A CLI tool installed</b> — Claude Code (<code>claude</code>), Codex (<code>codex</code>), OpenCode (<code>opencode</code>), or Google Antigravity CLI (<code>agy</code>). Koolo Deck spawns terminals and runs your CLI inside them.</li>
      <li><b>Crew MCP configured for your CLI</b> — so your agent can use <code>send_message</code>, <code>spawn_worker</code>, <code>get_peers</code>, and other crew tools.</li>
      <li><b>At least one role created</b> — in Settings → Agent Roles, click "+ New Role". Give it a name, pick a working directory, and leave the rest as defaults.</li>
    </ol>

    <h4>Quick Setup for AI — paste this to your CLI</h4>
    <p class="help-desc">If your AI agent doesn't have crew MCP yet, paste this block into the terminal. It configures the MCP bridge automatically.</p>
    <pre class="code-block"><code>Check if Koolo Deck is running (port 18316 must be listening).
If not, launch Koolo Deck.app first.

Then add this to your MCP config file:
  ~/.claude.json (Claude Code)
  ~/.codex/config.toml (Codex)
  ~/.config/opencode/opencode.jsonc (OpenCode)
  ~/.gemini/config/mcp_config.json (Google Antigravity CLI / agy)

JSON config to add under "mcpServers":

{@html JSON.stringify({
  "crew": {
    "type": "stdio",
    "command": "/Applications/Koolo Deck.app/Contents/MacOS/mcp_proxy",
    "env": {
      "CREW_DECK_WS_URL": "ws://127.0.0.1:18316",
      "PATH": "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
    }
  }
}, null, 2)}</code></pre>
    <p class="help-desc">After adding, restart your CLI session (or run <code>/mcp</code> in Claude Code → Reconnect). You should see crew MCP tools available.</p>
  </div>

  <div class="settings-section pane-section">
    <h3>MCP Configuration</h3>

    <h4>1. Add Crew MCP to another CLI inside Koolo Deck</h4>
    <p class="help-desc">If you run a CLI (e.g. Codex, OpenCode, or Google Antigravity CLI) inside a Koolo Deck terminal, it won't have the crew MCP tools by default. Add a <code>crew</code> MCP entry to the CLI's config:</p>
    <pre class="code-block"><code>{@html JSON.stringify({
  "mcpServers": {
    "crew": {
      "type": "stdio",
      "command": "/Applications/Koolo Deck.app/Contents/MacOS/mcp_proxy",
      "env": {
        "CREW_DECK_WS_URL": "ws://127.0.0.1:18316"
      }
    }
  }
}, null, 2)}</code></pre>
    <p class="help-desc">Add this to the CLI's MCP config file (e.g. <code>~/.claude.json</code> for Claude Code, <code>~/.codex/config.toml</code> for Codex, <code>~/.config/opencode/opencode.jsonc</code> for OpenCode, or <code>~/.gemini/config/mcp_config.json</code> for agy). The <code>CREW_DECK_WS_URL</code> env points the bridge at the local ws_hub. Koolo Deck injects this env automatically for terminals it spawns, but external CLIs need it explicitly.</p>

    <h4>2. Add Crew MCP to a non-Koolo Deck app (ChatGPT Desktop)</h4>
    <p class="help-desc">For an app outside Koolo Deck (e.g. ChatGPT Desktop) that needs to access Koolo Deck agents:</p>
    <pre class="code-block"><code>{@html JSON.stringify({
  "mcpServers": {
    "crew": {
      "type": "stdio",
      "command": "/Applications/Koolo Deck.app/Contents/MacOS/mcp_proxy_chatgpt",
      "env": {
        "CREW_DECK_WS_URL": "ws://127.0.0.1:18316"
      }
    }
  }
}, null, 2)}</code></pre>
    <p class="help-desc">This uses <code>mcp_proxy_chatgpt</code> (a subset bridge with <code>send_message</code>, <code>read_thread</code>, <code>check_inbox</code> only). The app must be running on the same machine as Koolo Deck. Ensure Koolo Deck is launched first (the ws_hub on :18316 must be listening).</p>
  </div>
</div>

<style>
  .help-list {
    list-style: none;
    padding: 0;
    margin: 0;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .help-list li {
    font-size: 13px;
    line-height: 1.5;
    color: var(--fg);
    padding-left: 14px;
    position: relative;
  }
  .help-list li::before {
    content: '·';
    position: absolute;
    left: 4px;
    color: var(--muted);
  }
  .help-list :global(code) {
    background: rgba(255,255,255,.06);
    padding: 1px 5px;
    border-radius: 3px;
    font-size: 12px;
  }
  .help-list :global(kbd) {
    background: rgba(255,255,255,.08);
    border: 1px solid rgba(255,255,255,.12);
    border-radius: 3px;
    padding: 0 4px;
    font-size: 11px;
    font-family: ui-monospace, monospace;
  }
  .help-desc {
    font-size: 13px;
    line-height: 1.5;
    color: var(--muted);
    margin: 8px 0;
  }
  .code-block {
    background: rgba(0,0,0,.25);
    border: 1px solid var(--border, rgba(255,255,255,.1));
    border-radius: 6px;
    padding: 12px;
    overflow-x: auto;
    margin: 8px 0;
  }
  .code-block code {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 12px;
    line-height: 1.4;
    color: var(--fg);
  }
  h4 {
    font-size: 13px;
    margin: 16px 0 4px;
    color: var(--fg);
  }
</style>
