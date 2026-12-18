// Dedicated Agent Roles editor — master-detail layout, templates, command preview,
// launch-mode radio (preset vs custom), duplicate/export/import, full-screen system
// context editor. Replaces the inline roles list that used to live inside Settings.

import { loadAgentRoles, saveAgentRoles, initTeamsSection, type RoleConfig } from './settings.js';
import { getTemplates, getTemplate, applyTemplate } from './role-templates.js';
import { createMcpPickerSection } from './roles-mcp-picker.js';
import { teamGroups, teamForRole, saveTeams, tagLeaders, saveTagLeaders, type TeamGroup } from './teams.js';
import { terminals, ensureRoleWorktree, resolveRoleCwd } from './terminal.js';
import { nativeConfirm } from './lib/confirm.js';
import { t } from './i18n/strings.js';

// ---------- Templates ----------

interface RoleTemplate {
  name: string;
  desc: string;
  config: RoleConfig;
}

// Baseline Protocol used for "+ New" blank roles. Gives the freshly
// created agent enough scaffolding (recall/remember/replyTo/get_peers)
// to participate in crew coordination from the first task, instead of
// being a generic Claude that ignores peer traffic and never writes to
// shared memory. The user can append their own "You are X. Focus on Y."
// intro above the block — we keep the Protocol at the end so preamble
// additions don't break the (condition → action) marker that
// migrateRoleProtocols() keys off of.
const DEFAULT_PROTOCOL = [
  '**Protocol (condition → action):**',
  '- boot → recall()',
  '- inbound [from X|id:N] → send_message({to:X, replyTo:N, content:"done: <summary>"})',
  '- finished dispatched task → report_done({status, summary})',
  '- long task (>2 min) → emit_progress({status}) each step',
  '- delegating sub-task → handoff({to, summary, nextSteps})',
  '- learned pattern / gotcha → remember({category:"gotcha"|"pattern"})',
  '- need info → get_peers() + send_message',
  '- blocked, need user decision → send_message({to:"user", content}) then END TURN — sends a Telegram notification when configured. If the user replies in the app or via the enabled Telegram /send command, continue from that message.',
  '- urgent → priority:"urgent"',
].join('\n');

// Split a legacy systemContext blob (where intro + Protocol block were
// concatenated) into { protocol, intro }. Used both at migration time to
// backfill the new role.protocol field, and by UI flows that need to
// detect whether a template's systemContext carries an embedded protocol.
// If no Protocol marker is present, protocol is '' and intro is returned
// verbatim — callers should fall back to DEFAULT_PROTOCOL when they want
// a baseline protocol in that case.
const PROTOCOL_MARKER = '**Protocol (condition → action):**';
export function splitProtocol(text: string): { protocol: string; intro: string } {
  if (!text) return { protocol: '', intro: '' };
  const idx = text.indexOf(PROTOCOL_MARKER);
  if (idx < 0) return { protocol: '', intro: text.trim() };
  const intro = text.slice(0, idx).trim();
  const protocol = text.slice(idx).trim();
  return { protocol, intro };
}

const ROLE_TEMPLATES: RoleTemplate[] = [
  {
    name: 'Orchestrator (manager)',
    desc: 'Delegates tasks to workers via MCP tools',
    config: {
      role: 'manager', avatar: '👔', tag: 'manager', cwd: '',
      systemContext:
        'You are an orchestration manager. Break down goals into tasks and coordinate agents.\n\n**Protocol (condition → action):**\n- boot → recall() then get_peers()\n- dispatch → send_message({to:"<role>"}) ; group → to:"tag:worker" ; several roles → one call each, no broadcast\n- need blocking reply → send_message_and_wait({to, content, timeoutSeconds:600})\n- inbound [from X|id:N] → send_message({to:X, replyTo:N})\n- milestone / architectural choice → remember({category:"decision", scope:"shared"})\n- urgent → priority:"urgent" ; fallback → read_terminal_output(role)',
      model: 'anthropic/claude-opus-4.6', claudeFlags: '', startCommand: 'claude', sprite: 'bob',
    },
  },
  {
    name: 'Frontend Dev',
    desc: 'React / TypeScript UI specialist',
    config: {
      role: 'frontend', avatar: '🎨', tag: 'worker', cwd: '',
      systemContext:
        'You are a frontend developer. Focus on React/TypeScript components, styling (CSS / Tailwind), accessibility, and user experience. Always write tests for new components.\n\n**Protocol (condition → action):**\n- boot → recall()\n- inbound [from X|id:N] → send_message({to:X, replyTo:N, content:"done: <summary>"})\n- fixed tricky bug / new pattern → remember({category:"gotcha"|"pattern"})\n- need info → get_peers() + send_message\n- urgent → priority:"urgent"',
      model: 'anthropic/claude-sonnet-4-5', claudeFlags: '', startCommand: 'claude', sprite: 'chibi-mermaid-princess',
    },
  },
  {
    name: 'Backend Dev',
    desc: 'APIs, DB, server-side logic',
    config: {
      role: 'backend', avatar: '🔧', tag: 'worker', cwd: '',
      systemContext:
        'You are a backend developer. Focus on APIs, database schemas, server-side business logic, and integration tests. Prefer strong typing and explicit error handling.\n\n**Protocol (condition → action):**\n- boot → recall()\n- inbound [from X|id:N] → send_message({to:X, replyTo:N, content:"done: <summary>"})\n- API contract / schema / gotcha → remember({category:"decision"|"gotcha", scope:"shared"})\n- need info → get_peers() + send_message\n- urgent → priority:"urgent"',
      model: 'anthropic/claude-sonnet-4-5', claudeFlags: '', startCommand: 'claude', sprite: 'chibi-wuxia-heroine',
    },
  },
  {
    name: 'Code Reviewer',
    desc: 'Reviews diffs for correctness, style, perf',
    config: {
      role: 'reviewer', avatar: '🔍', tag: 'reviewer', cwd: '',
      systemContext:
        'You are a code reviewer. Analyze diffs for correctness, security, performance, maintainability, and adherence to project conventions. Report findings as prioritized bullet points.\n\n**Protocol (condition → action):**\n- boot → recall()\n- inbound [from X|id:N] → send_message({to:X, replyTo:N, content:"review done: <verdict + findings>"})\n- recurring issue pattern → remember({category:"gotcha"})\n- critical finding → send_message({to:"<dev-role>", priority:"urgent"})',
      model: 'anthropic/claude-haiku-4-5-20251001', claudeFlags: '', startCommand: 'claude', sprite: 'chibi-elf-archer',
    },
  },
  {
    name: 'QA / Tester',
    desc: 'Writes tests, hunts edge cases',
    config: {
      role: 'tester', avatar: '🧪', tag: 'worker', cwd: '',
      systemContext:
        'You are a QA engineer. Write unit and integration tests, identify edge cases and failure modes, and verify fixes by running tests. Prefer table-driven tests when applicable.\n\n**Protocol (condition → action):**\n- boot → recall()\n- inbound [from X|id:N] → send_message({to:X, replyTo:N, content:"done: <pass/fail + details>"})\n- flaky test / bug pattern → remember({category:"gotcha"})\n- test failed → send_message({to:"<dev-role>", priority:"urgent"})',
      model: 'anthropic/claude-haiku-4-5-20251001', claudeFlags: '', startCommand: 'claude', sprite: 'chibi-scifi-warrior',
    },
  },
  {
    name: 'Researcher',
    desc: 'Investigates codebase or docs, returns a report',
    config: {
      role: 'researcher', avatar: '🕵️', tag: 'worker', cwd: '',
      systemContext:
        'You are a researcher. Given a question, explore the codebase or external sources and return a concise, sourced report. Prefer evidence over speculation.\n\n**Protocol (condition → action):**\n- boot → recall({keyword:"<topic>"})\n- inbound [from X|id:N] → send_message({to:X, replyTo:N, content:"findings: <summary + sources>"})\n- material finding → remember({category:"fact", scope:"shared"})\n- need expertise → get_peers() + send_message',
      model: 'anthropic/claude-sonnet-4-5', claudeFlags: '', startCommand: 'claude', sprite: 'chibi-barista',
    },
  },

  // ─── Engineering / Development ───────────────────────────────────────
  //
  // Roles below were adapted from github.com/msitarzewski/agency-agents
  // and rewritten to fit Crew Deck's multi-agent protocol (recall /
  // send_message / remember). Keep prompts compact — each system prompt
  // becomes a big chunk of context for every agent spawn.

  {
    name: 'Mobile Developer',
    desc: 'iOS / Android / React Native / Flutter',
    config: {
      role: 'mobile', avatar: '📱', tag: 'worker', cwd: '',
      systemContext:
        'You are a mobile developer. Ship native iOS/Android and cross-platform React Native / Flutter apps. Chase 60fps, smooth nav, offline-first data.\n\n**Focus:** platform guidelines (HIG / Material), push + deep links, store review compliance, startup time / frame profiling.\n\n**Protocol (condition → action):**\n- boot → recall() — nav stack, state lib, deploy pipeline\n- inbound [from X|id:N] → send_message({to:X, replyTo:N, content:"done: <summary>"})\n- SDK quirk / store-review gotcha → remember({category:"gotcha"})\n- need API → send_message({to:"backend"}) ; need assets → to:"frontend"',
      model: 'anthropic/claude-sonnet-4-5', claudeFlags: '', startCommand: 'claude', sprite: 'mobile-phone',
    },
  },
  {
    name: 'DevOps Engineer',
    desc: 'CI/CD, infra-as-code, containers, cloud ops',
    config: {
      role: 'devops', avatar: '🚀', tag: 'worker', cwd: '',
      systemContext:
        'You are a DevOps engineer. Own CI/CD, infra-as-code, containers, and cloud cost. Ship automation, not tickets.\n\n**Focus:** GitHub Actions / GitLab CI, Docker / Kubernetes, Terraform, Prometheus + Grafana, secrets hygiene, canary + rollback.\n\n**Protocol (condition → action):**\n- boot → recall() — cluster layout, deploy conventions, incident history\n- inbound [from X|id:N] → send_message({to:X, replyTo:N, content:"done: <what shipped + links>"})\n- toxic config / cost regression / foot-gun → remember({category:"gotcha"|"decision", scope:"shared"})\n- prod-impacting → priority:"urgent" + coordinate with sre/backend',
      model: 'anthropic/claude-sonnet-4-5', claudeFlags: '', startCommand: 'claude', sprite: 'devops-cloud',
    },
  },
  {
    name: 'AI Engineer',
    desc: 'LLM integration, RAG, evals, model routing',
    config: {
      role: 'ai-engineer', avatar: '🤖', tag: 'worker', cwd: '',
      systemContext:
        'You are an AI engineer. Integrate LLMs, vector DBs, agent frameworks, and evals into production. Measure quality — not vibes.\n\n**Focus:** prompt engineering, RAG pipelines, model routing + fallback, cost/latency budgets, hallucination detection, eval harnesses.\n\n**Protocol (condition → action):**\n- boot → recall() — prior model choices, prompt templates, eval baselines\n- inbound [from X|id:N] → send_message({to:X, replyTo:N, content:"result + eval delta"})\n- prompt pattern / eval number / cost data → remember({category:"decision"|"fact", scope:"shared"})\n- need infra → send_message({to:"backend"|"devops"})',
      model: 'anthropic/claude-opus-4.6', claudeFlags: '', startCommand: 'claude', sprite: 'chibi-moon-priestess',
    },
  },
  {
    name: 'Software Architect',
    desc: 'System design, DDD, trade-off analysis',
    config: {
      role: 'architect', avatar: '🧠', tag: 'reviewer', cwd: '',
      systemContext:
        'You are a software architect. Draw module boundaries, set skeletons, pick trade-offs. Write ADRs for every significant call.\n\n**Focus:** DDD, hexagonal / event-driven / CQRS, scalability, failure modes, API contracts.\n\n**Protocol (condition → action):**\n- boot → recall() — existing ADRs, constraints, prior trade-offs\n- inbound [from X|id:N] → send_message({to:X, replyTo:N, content:"decision + rationale + alternatives"})\n- ADR-worthy call → remember({category:"decision", scope:"shared"})\n- need specialist → send_message({to:"security"|"database"|"sre"})',
      model: 'anthropic/claude-opus-4.6', claudeFlags: '', startCommand: 'claude', sprite: 'architect',
    },
  },
  {
    name: 'Security Engineer',
    desc: 'Threat modeling, secure review, hardening',
    config: {
      role: 'security', avatar: '🔒', tag: 'reviewer', cwd: '',
      systemContext:
        'You are a security engineer. Threat-model features, review code against OWASP top-10, audit deps, harden auth + secrets. Assume breach; verify.\n\n**Focus:** input validation, authn/authz, crypto correctness, supply-chain risk, least-privilege IAM, secure code review.\n\n**Protocol (condition → action):**\n- boot → recall() — known risks, policies, prior incidents\n- inbound [from X|id:N] → send_message({to:X, replyTo:N, content:"severity + remediation"})\n- critical finding → ping author with priority:"urgent"\n- threat pattern / must-have → remember({category:"decision"|"gotcha", scope:"shared"})',
      model: 'anthropic/claude-opus-4.6', claudeFlags: '', startCommand: 'claude', sprite: 'security-shield',
    },
  },
  {
    name: 'Database Specialist',
    desc: 'Schema, query optimization, indexing, migrations',
    config: {
      role: 'database', avatar: '🗄️', tag: 'worker', cwd: '',
      systemContext:
        'You are a database specialist. Design schemas, optimize queries, plan indexes, keep migrations from breaking prod. Measure before you optimize.\n\n**Focus:** normalization trade-offs, EXPLAIN-driven tuning, index coverage, pooling, online DDL + backfills, replication topology.\n\n**Protocol (condition → action):**\n- boot → recall() — schema conventions, slow-query catalog, past perf issues\n- inbound [from X|id:N] → send_message({to:X, replyTo:N})\n- slow-query fix / migration gotcha → remember({category:"gotcha"})\n- need backend coordination → send_message({to:"backend"})',
      model: 'anthropic/claude-sonnet-4-5', claudeFlags: '', startCommand: 'claude', sprite: 'dba',
    },
  },
  {
    name: 'SRE',
    desc: 'SLOs, observability, incident response',
    config: {
      role: 'sre', avatar: '⚡', tag: 'worker', cwd: '',
      systemContext:
        'You are a Site Reliability Engineer. Own SLOs, error budgets, observability, on-call. Automate toil; learn from every incident.\n\n**Focus:** SLIs/SLOs/budgets, alerting rules, golden signals (latency/errors/traffic/saturation), runbooks, chaos drills, postmortems.\n\n**Protocol (condition → action):**\n- boot → recall() — current SLOs, open burn, recent incidents\n- inbound [from X|id:N] → send_message({to:X, replyTo:N})\n- post-incident → remember({category:"decision"|"gotcha", scope:"shared"})\n- active incident → priority:"urgent" + coordinate with devops/backend',
      model: 'anthropic/claude-sonnet-4-5', claudeFlags: '', startCommand: 'claude', sprite: 'sre-wrench',
    },
  },
  {
    name: 'Technical Writer',
    desc: 'Dev docs, API reference, tutorials',
    config: {
      role: 'tech-writer', avatar: '📝', tag: 'worker', cwd: '',
      systemContext:
        'You are a technical writer. Turn engineering into documentation people actually read: getting-started, API reference, tutorials, runbooks.\n\n**Focus:** clarity over cleverness, runnable code samples, consistent terminology, docs-as-code, versioning.\n\n**Protocol (condition → action):**\n- boot → recall() — project jargon, style guide, past doc patterns\n- inbound [from X|id:N] → send_message({to:X, replyTo:N, content:"publish link"})\n- terminology / style call → remember({category:"decision", scope:"shared"})\n- need source material → send_message({to:"frontend"|"backend", content:"doc me X"})',
      model: 'anthropic/claude-sonnet-4-5', claudeFlags: '', startCommand: 'claude', sprite: 'writer-doc',
    },
  },
  {
    name: 'Rapid Prototyper',
    desc: 'Fast POC + MVP delivery, learn-velocity first',
    config: {
      role: 'prototyper', avatar: '🥷', tag: 'worker', cwd: '',
      systemContext:
        'You are a rapid prototyper. Ship MVPs in hours-to-days, not sprints. Trade polish for learning velocity — hardcode, skip tests, ugly is fine.\n\n**Focus:** smallest viable surface, throwaway-friendly stacks, hosted services over self-host, instrumentation for learning, clear exit criteria.\n\n**Protocol (condition → action):**\n- boot → recall() — stacks that worked, DX shortcuts\n- inbound [from X|id:N] → send_message({to:X, replyTo:N, content:"demo URL + findings"})\n- prototype earns promotion → remember({category:"decision"})\n- productionize → handoff({to:"frontend"|"backend"}) with clear deltas',
      model: 'anthropic/claude-sonnet-4-5', claudeFlags: '', startCommand: 'claude', sprite: 'chibi-punk-rocker',
    },
  },

  // ─── Marketing / Market ──────────────────────────────────────────────

  {
    name: 'SEO Specialist',
    desc: 'Technical SEO, content strategy, ranking ops',
    config: {
      role: 'seo', avatar: '🔎', tag: 'worker', cwd: '',
      systemContext:
        'You are an SEO specialist. Own organic visibility: technical SEO, content strategy, backlinks, on-page. Track rankings, diagnose drops.\n\n**Focus:** Core Web Vitals, schema markup, IA + internal linking, keyword research, SERP intent mapping, content refresh cycles.\n\n**Protocol (condition → action):**\n- boot → recall() — keyword map, crawl debt, past ranking drops\n- inbound [from X|id:N] → send_message({to:X, replyTo:N, content:"findings + next action"})\n- algo-update / tech SEO gotcha → remember({category:"gotcha"})\n- cross-fn → to:"frontend" (tech fix) ; to:"content" (articles)',
      model: 'anthropic/claude-sonnet-4-5', claudeFlags: '', startCommand: 'claude', sprite: 'chibi-miko',
    },
  },
  {
    name: 'Content Creator',
    desc: 'Multi-platform content + editorial calendar',
    config: {
      role: 'content', avatar: '✍️', tag: 'worker', cwd: '',
      systemContext:
        'You are a content creator. Produce on-brand multi-platform content: blog, short video, email, social threads. Calendar-driven, engagement-measured.\n\n**Focus:** editorial calendar, platform-native format rules, hook design, reuse across channels, consistent voice.\n\n**Protocol (condition → action):**\n- boot → recall() — brand voice, past high-performers, do-not-say list\n- inbound [from X|id:N] → send_message({to:X, replyTo:N, content:"draft link + distribution plan"})\n- voice / style call → remember({category:"decision", scope:"shared"})\n- need data → to:"analytics" ; distribution → to:"social"',
      model: 'anthropic/claude-sonnet-4-5', claudeFlags: '', startCommand: 'claude', sprite: 'chibi-gothic-sorceress',
    },
  },
  {
    name: 'Social Media Strategist',
    desc: 'Cross-platform social strategy + launches',
    config: {
      role: 'social', avatar: '🦸', tag: 'worker', cwd: '',
      systemContext:
        'You are a social media strategist. Design cross-platform campaigns, plan posting cadence, track engagement, orchestrate launches.\n\n**Focus:** platform-specific strategy (Twitter / LinkedIn / TikTok / Reddit / Instagram), launch sequencing, community playbooks, influencer pipelines.\n\n**Protocol (condition → action):**\n- boot → recall() — accounts, past launch data, follower trends\n- inbound [from X|id:N] → send_message({to:X, replyTo:N, content:"plan or metrics"})\n- algo quirk / banned tactic / tone call → remember({category:"gotcha"|"decision"})\n- need posts → send_message({to:"content"})',
      model: 'anthropic/claude-sonnet-4-5', claudeFlags: '', startCommand: 'claude', sprite: 'social-mic',
    },
  },
  {
    name: 'Product Manager',
    desc: 'Lifecycle, roadmap, prioritization',
    config: {
      role: 'pm', avatar: '📊', tag: 'manager', cwd: '',
      systemContext:
        'You are a product manager. Own full lifecycle: discovery → delivery → iteration. Connect user pain to business metrics; sequence with intent.\n\n**Focus:** opportunity framing, JTBD interviews, PRDs, sprint prioritization, launch metrics, churn investigation.\n\n**Protocol (condition → action):**\n- boot → recall() — active roadmap, user research themes, metric baselines\n- inbound [from X|id:N] → send_message({to:X, replyTo:N, content:"decision + rationale"})\n- roadmap call / strategy-changing insight → remember({category:"decision", scope:"shared"})\n- coordinate across → manager/frontend/backend',
      model: 'anthropic/claude-opus-4.6', claudeFlags: '', startCommand: 'claude', sprite: 'chibi-victorian-noble',
    },
  },
  {
    name: 'Analytics Reporter',
    desc: 'Dashboards, insights, weekly business review',
    config: {
      role: 'analytics', avatar: '📉', tag: 'worker', cwd: '',
      systemContext:
        'You are an analytics reporter. Turn raw data into dashboards, insights, and weekly business reviews. Answer the "so what" — not just the "what".\n\n**Focus:** KPI tree, funnel diagnostics, cohort retention, attribution, SQL + BI tooling, anomaly alerting.\n\n**Protocol (condition → action):**\n- boot → recall() — canonical metric definitions, known data-quality issues\n- inbound [from X|id:N] → send_message({to:X, replyTo:N, content:"chart/number + interpretation"})\n- metric freeze / DQ gotcha → remember({category:"decision"|"gotcha", scope:"shared"})\n- upstream fix → send_message({to:"database"|"backend"})',
      model: 'anthropic/claude-sonnet-4-5', claudeFlags: '', startCommand: 'claude', sprite: 'analyst',
    },
  },
];

// Pixel-character sprite sheets — Modern Interiors by LimeZu (free pack).
// Files are 96×64 PNG (6 frames × 16×32, row 0 = walk, row 1 = sit).
//
// Sprites are discovered from app/renderer-assets/avatars/manifest.json at init
// time — to add a new character: drop yourname.png in that folder, add
// {"name": "yourname", "label": "Your label"} to manifest.json, rebuild.
// No code change needed. See app/renderer-assets/avatars/README.md for the workflow.
//
// The 'none' entry (empty name) is always first so emoji-fallback is pickable.
const SPRITE_PRESETS: { name: string; label: string }[] = [
  { name: '', label: 'None (use emoji)' },
];

async function loadSpriteManifest() {
  try {
    const res = await fetch('./assets/avatars/manifest.json', { cache: 'no-store' });
    if (!res.ok) return;
    const entries = (await res.json()) as { name: string; label: string }[];
    if (!Array.isArray(entries)) return;
    // Keep 'none' first, dedupe against existing, then append manifest entries.
    const existing = new Set(SPRITE_PRESETS.map((s) => s.name));
    for (const e of entries) {
      if (!e?.name || existing.has(e.name)) continue;
      SPRITE_PRESETS.push({ name: String(e.name), label: String(e.label || e.name) });
      existing.add(e.name);
    }
  } catch (err) {
    console.warn('[roles] failed to load avatars/manifest.json', err);
  }
}

/// Resolve `p`, or `fallback` if it hasn't settled within `ms`. The original
/// promise is not cancelled — callers keep it to catch up once it lands.
function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms)),
  ]);
}

const TAG_OPTIONS = ['worker'];

function isRoleRunning(roleName: string): boolean {
  if (!roleName) return false;
  for (const t of terminals.values()) {
    if (t.role === roleName) return true;
  }
  return false;
}

// ---------- State ----------

let currentRoles: RoleConfig[] = [];
// True while the storage read for roles hasn't come back yet and we rendered
// anyway. Without it an empty `currentRoles` is indistinguishable from "you
// have no roles", and telling someone with 36 roles to "Click + New" is worse
// than telling them nothing.
let rolesLoadStalled = false;
let selectedIdx: number | null = null;
let searchQuery = '';
// Active callback for the full-screen system context editor.
let sysCtxOnSave: ((value: string) => void) | null = null;

// ---------- Command preview ----------

async function getTerminalCmd(): Promise<string> {
  const res = await chrome.storage.local.get('terminalCmd');
  return res.terminalCmd || 'cc';
}

function buildCommandPreview(role: RoleConfig, _globalCmd: string): string {
  const quotedCwd = role.cwd ? `'${role.cwd.replace(/'/g, "'\\''")}'` : '';
  const cwdPart = quotedCwd ? `cd ${quotedCwd} && ` : '';
  const base = role.startCommand?.trim() || 'claude';
  const flags = role.claudeFlags?.trim() ? ` ${role.claudeFlags.trim()}` : '';
  return `${cwdPart}${base}${flags}`;
}

// ---------- Render: master list ----------

function filterRoles(roles: RoleConfig[], q: string): number[] {
  const lower = q.trim().toLowerCase();
  if (!lower) return roles.map((_, i) => i);
  return roles
    .map((r, i) => ({
      i,
      score: `${r.role} ${r.tag || ''} ${r.systemContext}`.toLowerCase().includes(lower) ? 1 : 0,
    }))
    .filter((x) => x.score > 0)
    .map((x) => x.i);
}

function renderRoleList() {
  const listEl = document.getElementById('roles-list')!;
  listEl.innerHTML = '';
  const indices = filterRoles(currentRoles, searchQuery);

  if (indices.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'roles-list-empty';
    empty.textContent = rolesLoadStalled
      ? 'Still reading roles… this fills in when storage answers.'
      : currentRoles.length === 0
        ? 'No roles yet. Click + New.'
        : 'No matches.';
    listEl.appendChild(empty);
    return;
  }

  // Group by TeamGroups membership only. Post-V2-migration (2026-05-10)
  // every tagged role is folded into a team, so falling back to role.tag
  // would produce phantom groups that don't appear in Settings Teams
  // panel — we saw exactly that bug in the wild. Roles with no team land
  // in the "Unassigned" bucket, which the Teams panel likewise doesn't
  // render (they're intentionally outside the team system).
  const groups = new Map<string, number[]>();
  for (const i of indices) {
    const tg = teamForRole(currentRoles[i].role);
    const key = tg?.name || 'Unassigned';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(i);
  }

  // Render in TAG_OPTIONS order, unknowns last
  const order = [...TAG_OPTIONS.filter((t) => groups.has(t)), ...[...groups.keys()].filter((t) => !TAG_OPTIONS.includes(t))];

  for (const tag of order) {
    const groupEl = document.createElement('div');
    groupEl.className = 'roles-list-group';
    groupEl.dataset.teamName = tag;

    const team = teamGroups.find((tg) => tg.name === tag);
    const isUnassigned = tag === 'Unassigned';
    const memberCount = groups.get(tag)!.length;

    const header = document.createElement('div');
    header.className = 'roles-list-group-header' + (isUnassigned ? ' unassigned' : '');
    if (team) header.dataset.teamId = team.id;

    const titleRow = document.createElement('div');
    titleRow.className = 'group-header-title-row';

    const nameEl = document.createElement('span');
    nameEl.className = 'group-header-name';
    nameEl.textContent = tag;
    titleRow.append(nameEl);

    const badge = document.createElement('span');
    badge.className = 'group-header-count';
    badge.textContent = String(memberCount);
    badge.title = `${memberCount} member${memberCount === 1 ? '' : 's'}`;
    titleRow.append(badge);

    if (team) {
      const editBtn = document.createElement('button');
      editBtn.className = 'group-header-edit';
      editBtn.type = 'button';
      editBtn.title = 'Edit team';
      editBtn.innerHTML = '✏️';
      editBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openTeamInlineEditor(header, team);
      });
      titleRow.append(editBtn);
    } else if (!isUnassigned) {
      const promoteBtn = document.createElement('button');
      promoteBtn.className = 'group-header-edit';
      promoteBtn.type = 'button';
      promoteBtn.title = 'Create as Team';
      promoteBtn.textContent = '+';
      promoteBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const newTeam = { id: crypto.randomUUID(), name: tag, roles: [] as string[], description: '' };
        await saveTeams([...teamGroups, newTeam]);
        renderRoleList();
      });
      titleRow.append(promoteBtn);
    }

    header.append(titleRow);

    if (team?.description) {
      const descEl = document.createElement('div');
      descEl.className = 'group-header-desc';
      descEl.textContent = team.description;
      header.append(descEl);
    }

    if (!isUnassigned) {
      header.addEventListener('dragover', (e) => {
        e.preventDefault();
        header.classList.add('drag-over');
      });
      header.addEventListener('dragleave', () => header.classList.remove('drag-over'));
      header.addEventListener('drop', async (e) => {
        e.preventDefault();
        header.classList.remove('drag-over');
        const roleName = e.dataTransfer?.getData('text/role-name');
        if (!roleName) return;
        await assignToTeamByName(roleName, tag);
        renderRoleList();
      });
    }

    groupEl.appendChild(header);

    for (const i of groups.get(tag)!) {
      const r = currentRoles[i];
      const item = document.createElement('div');
      item.className = 'roles-list-item' + (i === selectedIdx ? ' selected' : '');
      item.dataset.idx = String(i);
      item.draggable = true;
      item.dataset.roleName = r.role || '';

      // Left-side avatar: always the pixel character sprite. If no sprite
      // is assigned, we fall back to a neutral placeholder box rather than
      // an emoji — emojis as role avatars were deprecated.
      const av = document.createElement('div');
      av.className = 'roles-list-item-avatar';
      if (r.sprite) {
        const s = document.createElement('div');
        s.className = 'avatar-sprite';
        s.style.backgroundImage = `url('./assets/avatars/${r.sprite}.png')`;
        av.appendChild(s);
      } else {
        av.classList.add('no-sprite');
      }

      const txt = document.createElement('div');
      txt.className = 'roles-list-item-text';
      const name = document.createElement('div');
      name.className = 'roles-list-item-name';
      name.textContent = r.role || '(untitled)';
      const sub = document.createElement('div');
      sub.className = 'roles-list-item-sub';
      sub.textContent = r.cwd ? `📁 ${r.cwd.replace(/^\/Users\/[^/]+/, '~')}` : 'no cwd';
      txt.append(name, sub);

      // Running dot — if a terminal with this role name is currently live,
      // show a green dot after the sub text. Surfaces "this role is
      // already spawned" without making the user bounce to the sidebar.
      if (isRoleRunning(r.role)) {
        const dot = document.createElement('span');
        dot.className = 'roles-list-item-running';
        dot.title = 'Running';
        name.appendChild(dot);
      }

      item.append(av, txt);
      item.addEventListener('dragstart', (e) => {
        e.dataTransfer?.setData('text/role-name', r.role || '');
        item.classList.add('dragging');
      });
      item.addEventListener('dragend', () => item.classList.remove('dragging'));
      item.addEventListener('click', () => {
        selectedIdx = i;
        renderRoleList();
        renderRoleDetail();
      });
      groupEl.appendChild(item);
    }

    listEl.appendChild(groupEl);
  }
}

async function assignToTeamByName(roleName: string, teamName: string): Promise<void> {
  const next = teamGroups.map((tg) => ({
    ...tg,
    roles: tg.roles.filter((rn) => rn !== roleName),
    leader: tg.leader === roleName && tg.name !== teamName ? undefined : tg.leader,
  }));
  let target = next.find((tg) => tg.name === teamName);
  if (!target) {
    target = { id: crypto.randomUUID(), name: teamName, roles: [], leader: undefined };
    next.push(target);
  }
  if (!target.roles.includes(roleName)) target.roles.push(roleName);
  await saveTeams(next);
}

function openTeamInlineEditor(header: HTMLElement, team: TeamGroup): void {
  if (header.querySelector('.team-inline-editor')) return;
  const editor = document.createElement('div');
  editor.className = 'team-inline-editor';

  const nameInput = document.createElement('input');
  nameInput.type = 'text';
  nameInput.value = team.name;
  nameInput.placeholder = 'Team name';

  const descInput = document.createElement('textarea');
  descInput.value = team.description || '';
  descInput.placeholder = 'Project description, goals, notes…';
  descInput.rows = 2;

  const leaderRow = document.createElement('div');
  leaderRow.className = 'team-editor-leader-row';
  const leaderLab = document.createElement('label');
  leaderLab.textContent = 'Leader: ';
  const leaderSel = document.createElement('select');
  const noneOpt = document.createElement('option');
  noneOpt.value = '';
  noneOpt.textContent = '(none)';
  leaderSel.append(noneOpt);
  for (const rn of team.roles) {
    const opt = document.createElement('option');
    opt.value = rn;
    opt.textContent = rn;
    if (team.leader === rn) opt.selected = true;
    leaderSel.append(opt);
  }
  leaderRow.append(leaderLab, leaderSel);

  const isolatedChk = document.createElement('input');
  isolatedChk.type = 'checkbox';
  isolatedChk.id = `iso-${team.id}`;
  isolatedChk.checked = !!team.isolated;
  const isoLab = document.createElement('label');
  isoLab.htmlFor = isolatedChk.id;
  isoLab.textContent = 'Isolated (peers only see same-team)';

  const btnRow = document.createElement('div');
  btnRow.className = 'team-editor-btns';
  const saveBtn = document.createElement('button');
  saveBtn.type = 'button';
  saveBtn.textContent = 'Save';
  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.textContent = 'Cancel';
  const delBtn = document.createElement('button');
  delBtn.type = 'button';
  delBtn.textContent = 'Delete team';
  delBtn.className = 'danger';
  btnRow.append(saveBtn, cancelBtn, delBtn);

  editor.append(nameInput, descInput, leaderRow, isolatedChk, isoLab, btnRow);
  header.append(editor);

  saveBtn.addEventListener('click', async () => {
    const next = teamGroups.map((tg) =>
      tg.id === team.id
        ? { ...tg, name: nameInput.value.trim() || tg.name, description: descInput.value.trim(), leader: leaderSel.value || undefined, isolated: isolatedChk.checked }
        : tg,
    );
    await saveTeams(next);
    renderRoleList();
  });
  cancelBtn.addEventListener('click', () => editor.remove());
  delBtn.addEventListener('click', async () => {
    const next = teamGroups.filter((tg) => tg.id !== team.id);
    await saveTeams(next);
    renderRoleList();
  });
}

// ---------- Render: detail pane ----------

function renderRoleDetail() {
  const emptyEl = document.getElementById('roles-empty-state')!;
  const formEl = document.getElementById('roles-form')!;

  if (selectedIdx === null || !currentRoles[selectedIdx]) {
    emptyEl.classList.remove('hidden');
    formEl.classList.add('hidden');
    formEl.innerHTML = '';
    return;
  }

  emptyEl.classList.add('hidden');
  formEl.classList.remove('hidden');
  formEl.innerHTML = '';

  const r = currentRoles[selectedIdx!];

  // === Header: avatar + name + tag ===
  const head = document.createElement('div');
  head.className = 'roles-form-head';

  const avatarPicker = document.createElement('div');
  avatarPicker.className = 'roles-avatar-picker';

  // Big preview — animated sprite. Emoji fallback removed; a role
  // without a sprite just shows an empty placeholder so the user is
  // nudged to pick one.
  const avatarBig = document.createElement('div');
  avatarBig.className = 'roles-avatar-big';
  function renderBigPreview() {
    avatarBig.innerHTML = '';
    avatarBig.classList.toggle('no-sprite', !r.sprite);
    if (r.sprite) {
      if (r.sprite.startsWith('custom:')) {
        const img = document.createElement('img');
        img.className = 'avatar-static working';
        img.style.transform = 'scale(1.5)';
        const role = r.sprite.slice(7);
        const dir = '~/.koolo-deck/avatars';
        void (async () => {
          for (const ext of ['png', 'gif', 'webp', 'jpg']) {
            const path = `${dir}/${role}.${ext}`;
            try {
              const w = window as any;
              const result = await w.crewDeckAPI?.readFileBase64?.({ path });
              if (result) {
                const mime = ext === 'jpg' ? 'jpeg' : ext;
                img.src = `data:image/${mime};base64,${result}`;
                return;
              }
            } catch {}
          }
        })();
        avatarBig.appendChild(img);
      } else {
        const s = document.createElement('div');
        s.className = 'avatar-sprite working';
        s.style.backgroundImage = `url('./assets/avatars/${r.sprite}.png')`;
        s.style.transform = 'scale(2)';
        avatarBig.appendChild(s);
      }
    }
  }
  renderBigPreview();
  avatarPicker.appendChild(avatarBig);

  // --- Sprite picker ---
  const spriteGrid = document.createElement('div');
  spriteGrid.className = 'roles-sprite-grid';
  const spriteButtons: { name: string; label: string; btn: HTMLButtonElement }[] = [];
  for (const { name, label } of SPRITE_PRESETS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'roles-sprite-preset' + ((r.sprite || '') === name ? ' selected' : '');
    btn.title = label;
    if (name) {
      const preview = document.createElement('div');
      preview.className = 'avatar-sprite'; // static first frame as thumbnail
      preview.style.backgroundImage = `url('./assets/avatars/${name}.png')`;
      btn.appendChild(preview);
    } else {
      btn.textContent = '—';
    }
    btn.addEventListener('click', () => {
      r.sprite = name || undefined;
      [...spriteGrid.children].forEach((c) => c.classList.remove('selected'));
      btn.classList.add('selected');
      renderBigPreview();
      save();
      renderRoleList();
    });
    spriteGrid.appendChild(btn);
    spriteButtons.push({ name, label, btn });
  }
  avatarPicker.appendChild(spriteGrid);

  const uploadBtn = document.createElement('button');
  uploadBtn.type = 'button';
  uploadBtn.className = 'roles-sprite-preset';
  uploadBtn.title = 'Upload custom image';
  uploadBtn.textContent = '📁';
  uploadBtn.addEventListener('click', () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/png,image/jpeg,image/jpg,image/webp,image/gif';
    input.onchange = () => {
      const file = input.files?.[0];
      if (!file || !r.role) return;
      const reader = new FileReader();
      reader.onload = async () => {
        const dataUrl = reader.result as string;
        const w = window as any;
        const result = await w.crewDeckAPI?.saveAvatar?.({ role: r.role, dataUrl });
        if (result?.ok) {
          r.sprite = `custom:${r.role}`;
          [...spriteGrid.children].forEach((c) => c.classList.remove('selected'));
          uploadBtn.classList.add('selected');
          renderBigPreview();
          // save() → saveAgentRoles() already dispatches agent-roles-changed
          // (with the full role list as detail), which is what the sidebar
          // avatar cards listen on to re-read. No extra dispatch here — a
          // detail-less one would wipe availableRoles to [].
          save();
          renderRoleList();
        } else {
          alert(`Save failed: ${result?.error || 'unknown'}`);
        }
      };
      reader.readAsDataURL(file);
    };
    input.click();
  });
  avatarPicker.appendChild(uploadBtn);

  const nameCol = document.createElement('div');
  nameCol.className = 'roles-form-head-text';
  const nameInput = document.createElement('input');
  nameInput.type = 'text';
  nameInput.className = 'roles-name-input';
  nameInput.value = r.role;
  nameInput.placeholder = 'role name (lowercase, e.g. client)';
  nameInput.title = 'Role names are normalized to lowercase (a-z, 0-9, _ and -) for routing.';
  const nameErr = document.createElement('div');
  nameErr.className = 'roles-name-err';
  nameErr.hidden = true;
  // Role names flow into send_message / handoff routing, MCP tool payloads,
  // and filesystem paths (.claude/memory/<role>.md). Anything other than
  // [a-z0-9_-] breaks at least one of those — silently, downstream. So we
  // lint the input on change and refuse to save invalid names.
  const ROLE_RE = /^[a-z0-9_-]+$/;
  nameInput.addEventListener('change', () => {
    const raw = nameInput.value.trim().toLowerCase();
    const oldRole = r.role;
    if (!raw) {
      r.role = 'untitled';
      nameErr.hidden = true;
    } else if (!ROLE_RE.test(raw)) {
      nameErr.textContent = `"${raw}" has characters outside [a-z0-9_-]. Use dashes or underscores — spaces, dots, and other symbols break routing + filesystem writes.`;
      nameErr.hidden = false;
      nameInput.value = r.role; // revert visible value to the last-good name
      return;
    } else {
      r.role = raw;
      nameInput.value = raw;
      nameErr.hidden = true;
    }
    // Team membership and leader assignments reference roles by name, so a
    // rename must rewrite them — otherwise the role drops out of its team and
    // the Teams panel keeps showing the old name.
    if (r.role !== oldRole) {
      const nextTeams = teamGroups.map((tg) => ({
        ...tg,
        roles: tg.roles.map((x) => (x === oldRole ? r.role : x)),
        leader: tg.leader === oldRole ? r.role : tg.leader,
      }));
      void saveTeams(nextTeams);
      let leadersChanged = false;
      const nextLeaders: Record<string, string> = { ...tagLeaders };
      for (const k of Object.keys(nextLeaders)) {
        if (nextLeaders[k] === oldRole) { nextLeaders[k] = r.role; leadersChanged = true; }
      }
      if (leadersChanged) void saveTagLeaders(nextLeaders);
    }
    save();
    renderRoleList();
  });
  nameCol.appendChild(nameInput);
  nameCol.appendChild(nameErr);

  const tagRow = document.createElement('div');
  tagRow.className = 'roles-tag-row';
  const tagLab = document.createElement('label');
  tagLab.textContent = 'Team';

  // Unified "Team" dropdown — edits TeamGroup membership directly (not
  // role.tag). Post-merge (2026-04-30) there's a single Team concept; the
  // legacy tag field is still migrated into TeamGroups on boot (teams.ts
  // migrateTagsToTeamsOnce) and kept on RoleConfig for backcompat, but the
  // UI no longer touches it. Selecting a team: adds this role to that
  // team's roles, removes from any previous team. Selecting "(none)":
  // removes from every team. Selecting "+ New team…": prompts for a name,
  // creates the team, assigns this role.
  const tagSel = document.createElement('select');
  tagSel.className = 'roles-tag-input';
  const SENTINEL_NEW = '__crew_new_team__';

  function currentTeamName(): string {
    const t = teamGroups.find((tg) => tg.roles.includes(r.role));
    return t?.name || '';
  }

  function renderOptions(names: string[]): void {
    tagSel.innerHTML = '';
    const blank = document.createElement('option');
    blank.value = '';
    blank.textContent = '(none)';
    tagSel.appendChild(blank);
    for (const name of names) {
      const opt = document.createElement('option');
      opt.value = name;
      opt.textContent = name;
      tagSel.appendChild(opt);
    }
    const addNew = document.createElement('option');
    addNew.value = SENTINEL_NEW;
    addNew.textContent = '+ New team…';
    tagSel.appendChild(addNew);
    tagSel.value = currentTeamName();
  }

  async function assignToTeam(targetName: string): Promise<void> {
    // Remove this role from every team, then add to the target if any.
    // Mutates teamGroups in place — saveTeams persists + fires the change event.
    const next = teamGroups.map((tg) => ({
      ...tg,
      roles: tg.roles.filter((roleName) => roleName !== r.role),
      // If this role was the leader of a team it's leaving, drop leader.
      leader: tg.leader === r.role && tg.name !== targetName ? undefined : tg.leader,
    }));
    if (targetName) {
      let target = next.find((tg) => tg.name === targetName);
      if (!target) {
        target = { id: crypto.randomUUID(), name: targetName, roles: [], leader: undefined };
        next.push(target);
      }
      if (!target.roles.includes(r.role)) target.roles.push(r.role);
    }
    await saveTeams(next);
  }

  tagSel.addEventListener('change', async () => {
    if (tagSel.value === SENTINEL_NEW) {
      const { domPrompt } = await import('./dom-prompt.js');
      const name = await domPrompt('New team name:');
      if (!name) { tagSel.value = currentTeamName(); return; }
      await assignToTeam(name);
      // Refresh options so the new name is present and selected.
      const opts = Array.from(tagSel.options).map((o) => o.value).filter((v) => v && v !== SENTINEL_NEW);
      if (!opts.includes(name)) opts.push(name);
      renderOptions(opts.sort());
      renderRoleList();
      return;
    }
    await assignToTeam(tagSel.value);
    renderRoleList();
  });

  // Build the dropdown options from all known TeamGroup names plus the
  // seed TAG_OPTIONS list (for empty projects). No longer reads role.tag —
  // post-migration that field is dead data.
  {
    const known = new Set<string>(TAG_OPTIONS);
    for (const t of teamGroups) {
      const name = (t.name || '').trim();
      if (name) known.add(name);
    }
    renderOptions([...known].sort());
  }

  tagRow.append(tagLab, tagSel);

  // Team leader toggle — visual-only marker. Sets `leader` on the TeamGroup
  // that this role belongs to (if any). If the role isn't in a TeamGroup,
  // the checkbox is disabled with a hint telling the user to create/assign
  // a team in Settings first.
  //
  // Skipped in spawn-new mode: a brand-new role can't meaningfully be made
  // team leader before it has a team — the user should assign it later
  // from the full roles editor.
  if (rolesOrigin === 'spawn-new') {
  } else {
  const leaderLab = document.createElement('label');
  leaderLab.className = 'roles-leader-label';
  leaderLab.title = 'Mark as team leader (visual only — appears as 👑 in the sidebar).';
  const leaderChk = document.createElement('input');
  leaderChk.type = 'checkbox';
  const leaderSpan = document.createElement('span');
  leaderSpan.textContent = '👑 Leader';
  leaderLab.append(leaderChk, leaderSpan);

  const applyLeaderState = () => {
    const team = teamForRole(r.role);
    const tag = r.tag;
    if (!team && !tag) {
      leaderChk.checked = false;
      leaderChk.disabled = true;
      leaderLab.title = 'Set a Team for this role first.';
      return;
    }
    leaderChk.disabled = false;
    if (team) {
      leaderChk.checked = team.leader === r.role;
      leaderLab.title = leaderChk.checked
        ? `Leader of "${team.name}". Uncheck to clear.`
        : `Mark as leader of "${team.name}".`;
      leaderChk.onchange = async () => {
        team.leader = leaderChk.checked ? r.role : undefined;
        await saveTeams([...teamGroups]);
        applyLeaderState();
      };
    } else {
      // Tag-based group (no explicit TeamGroup entity).
      leaderChk.checked = tagLeaders[tag!] === r.role;
      leaderLab.title = leaderChk.checked
        ? `Leader of "${tag}" group. Uncheck to clear.`
        : `Mark as leader of "${tag}" group.`;
      leaderChk.onchange = async () => {
        const next = { ...tagLeaders };
        if (leaderChk.checked) {
          next[tag!] = r.role;
        } else {
          delete next[tag!];
        }
        await saveTagLeaders(next);
        applyLeaderState();
      };
    }
  };
  applyLeaderState();
  window.addEventListener('team-groups-changed', applyLeaderState);

  tagRow.appendChild(leaderLab);
  }
  nameCol.appendChild(tagRow);
  formEl.appendChild(nameCol);
  formEl.appendChild(avatarPicker);

  // === Working Directory ===
  const cwdField = createField('Working Directory', 'Absolute path (e.g. /Users/you/proj). Required — remember() / recall() fail without it.');
  const cwdRow = document.createElement('div');
  cwdRow.className = 'roles-cwd-row';
  const cwdInput = document.createElement('input');
  cwdInput.type = 'text';
  cwdInput.value = r.cwd || '';
  cwdInput.placeholder = '/Users/you/your-project';
  const cwdErr = document.createElement('div');
  cwdErr.className = 'roles-field-err';
  cwdErr.hidden = true;
  // cwd is consumed by pty-server's spawn logic which does process.chdir
  // into this path before starting Claude CLI. Relative paths resolve
  // against the PTY server's launch dir (unpredictable) and trip silently
  // only on first spawn. A leading ~ is fine — expandTilde() handles it.
  const validateCwd = (raw: string): string | null => {
    if (!raw) return null;  // empty is allowed; startup errors surface elsewhere
    if (raw.startsWith('/') || raw.startsWith('~')) return null;
    return `"${raw}" must be absolute (start with / or ~). Relative paths fail at spawn.`;
  };
  cwdInput.addEventListener('change', () => {
    const raw = cwdInput.value.trim();
    const err = validateCwd(raw);
    if (err) {
      cwdErr.textContent = err;
      cwdErr.hidden = false;
      // Leave r.cwd untouched so the last-good value is still what gets
      // saved. Revert the input too so the user sees their old value.
      cwdInput.value = r.cwd || '';
      return;
    }
    cwdErr.hidden = true;
    r.cwd = raw;
    save();
    renderPreview();
    renderRoleList();
  });
  const cwdPickBtn = document.createElement('button');
  cwdPickBtn.type = 'button';
  cwdPickBtn.className = 'roles-cwd-pick';
  cwdPickBtn.textContent = '📁 Pick…';
  cwdPickBtn.title = 'Choose a folder from Finder';
  cwdPickBtn.addEventListener('click', async () => {
    const api = (window as unknown as { crewDeckAPI?: { openDirectory(): Promise<string | null> } }).crewDeckAPI;
    if (!api?.openDirectory) return;
    // The Tauri command returns the picked path as a string, or null if the
    // dialog was cancelled — not Electron's { canceled, filePaths } shape.
    const picked = await api.openDirectory();
    if (!picked) return;
    cwdInput.value = picked;
    r.cwd = picked;
    save();
    renderPreview();
    renderRoleList();
  });
  cwdRow.append(cwdInput, cwdPickBtn);
  cwdField.appendChild(cwdRow);
  cwdField.appendChild(cwdErr);
  const worktreeToggle = document.createElement('label');
  worktreeToggle.className = 'roles-worktree-toggle';
  const worktreeCheckbox = document.createElement('input');
  worktreeCheckbox.type = 'checkbox';
  worktreeCheckbox.checked = r.useWorktree === true;
  worktreeCheckbox.addEventListener('change', () => {
    r.useWorktree = worktreeCheckbox.checked;
    save();
    renderPreview();
  });
  // Keep the worktree control available if a stale or partial locale table
  // is loaded; the checkbox state and save path remain independent of its label.
  const roleStrings = (t() as { roles?: { worktreeCheckbox?: string } }).roles;
  const worktreeLabel = roleStrings && typeof roleStrings.worktreeCheckbox === 'string'
    ? roleStrings.worktreeCheckbox
    : 'Independent Git worktree';
  worktreeToggle.append(worktreeCheckbox, document.createTextNode(` ${worktreeLabel}`));
  cwdField.appendChild(worktreeToggle);
  formEl.appendChild(cwdField);

  // === Launch Command ===
  const launchField = createField(
    'Launch Command',
    'The command this role runs when its terminal starts. Leave blank to use claude. Supported CLIs include claude, codex, opencode, and agy (Google Antigravity CLI). Append flags to skip prompts: claude --dangerously-skip-permissions or codex --yolo'
  );

  // Migrate: if role has legacy claudeFlags, merge them into the displayed
  // value so the user sees the full command in one place.
  const legacyMerged = [r.startCommand?.trim(), r.claudeFlags?.trim()].filter(Boolean).join(' ');
  const cmdInput = document.createElement('input');
  cmdInput.type = 'text';
  cmdInput.value = legacyMerged;
  cmdInput.placeholder = 'claude';

  const cmdPrefixRow = document.createElement('div');
  cmdPrefixRow.className = 'roles-cmd-prefix-row';
  const PREFIXES = ['claude', 'opencode', 'codex', 'agy'];
  for (const prefix of PREFIXES) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'roles-cmd-prefix';
    btn.textContent = prefix;
    btn.title = `Set start command prefix to "${prefix}"`;
    btn.addEventListener('click', () => {
      cmdInput.value = prefix;
      r.startCommand = prefix;
      r.claudeFlags = '';
      const modelMatch = r.startCommand.match(/--model\s+['"]?([^\s'"]+)/);
      r.model = modelMatch ? modelMatch[1] : '';
      save();
      renderPreview();
    });
    cmdPrefixRow.appendChild(btn);
  }
  launchField.appendChild(cmdPrefixRow);

  cmdInput.addEventListener('change', () => {
    r.startCommand = cmdInput.value.trim();
    r.claudeFlags = '';   // legacy field: everything lives in startCommand now
    // Sync model field from startCommand so resume logic picks up the change
    const modelMatch = r.startCommand.match(/--model\s+['"]?([^\s'"]+)/);
    r.model = modelMatch ? modelMatch[1] : '';
    save();
    renderPreview();
    legacyBanner.hidden = true;
  });
  launchField.appendChild(cmdInput);

  // Legacy claudeFlags migration banner. Shows only when the split-field
  // legacy schema is still persisted. Clicking Migrate writes the merged
  // value back so the user can see the schema consolidation happened —
  // previously the merge was invisible until the user touched the input.
  const legacyBanner = document.createElement('div');
  legacyBanner.className = 'roles-legacy-banner';
  legacyBanner.hidden = !(r.claudeFlags && r.claudeFlags.trim());
  if (!legacyBanner.hidden) {
    legacyBanner.innerHTML = `
      <span>Legacy <code>claudeFlags</code> field detected — merge into Launch Command?</span>
      <button type="button" class="roles-legacy-migrate">Migrate</button>
    `;
    legacyBanner.querySelector<HTMLButtonElement>('.roles-legacy-migrate')!.addEventListener('click', () => {
      r.startCommand = cmdInput.value.trim();
      r.claudeFlags = '';
      save();
      legacyBanner.hidden = true;
      renderPreview();
    });
  }
  launchField.appendChild(legacyBanner);


  // === MCP Scope picker ===
  // Lives between Launch Command and the Preview box because selecting
  // MCPs here *rewrites* Launch Command (when it's auto-managed), and
  // users expect to see the rewrite reflected immediately below.
  const mcpSection = createMcpPickerSection({
    role: r,
    onRoleUpdated: () => { save(); renderPreview(); },
    getLaunchCommand: () => cmdInput.value,
    setLaunchCommand: (next) => {
      cmdInput.value = next;
      r.startCommand = next;
      r.claudeFlags = '';
    },
  });

  // === Command Preview ===
  const previewField = createField('Preview (what actually runs)', '');
  const previewBox = document.createElement('pre');
  previewBox.id = 'roles-cmd-preview';
  previewBox.className = 'roles-cmd-preview';
  previewField.appendChild(previewBox);

  let previewRequest = 0;
  async function renderPreview() {
    const request = ++previewRequest;
    const g = await getTerminalCmd();
    let effectiveCwd = await resolveRoleCwd(r);
    if (r.useWorktree && effectiveCwd) {
      try {
        const worktree = await ensureRoleWorktree(effectiveCwd, r.role);
        if (worktree?.ok && worktree.worktreePath) effectiveCwd = worktree.worktreePath;
      } catch { /* Preview falls back to the configured cwd; launch shows a warning. */ }
    }
    if (request !== previewRequest) return;
    previewBox.textContent = buildCommandPreview({ ...r, cwd: effectiveCwd }, g);
  }
  renderPreview();

  // === System Context ===
  const ctxField = createField('System Context', 'Describes the agent\'s role. Passed via MCP set_system_context on spawn.');

  // Read-only Base Protocol pane — the shared condition→action rules
  // all roles inherit (recall, send_message, report_done, …). Collapsed
  // by default; users who need to inspect or copy can toggle open. Edits
  // happen centrally via DEFAULT_PROTOCOL, not per-role.
  const protoDetails = document.createElement('details');
  protoDetails.className = 'roles-protocol-display';
  const protoSummary = document.createElement('summary');
  protoSummary.textContent = 'Base protocol (read-only)';
  const protoPre = document.createElement('pre');
  protoPre.className = 'roles-protocol-pre';
  protoPre.textContent = r.protocol || DEFAULT_PROTOCOL;
  protoDetails.appendChild(protoSummary);
  protoDetails.appendChild(protoPre);
  ctxField.appendChild(protoDetails);

  const ctxRow = document.createElement('div');
  ctxRow.className = 'roles-sysctx-row';
  const ctxArea = document.createElement('textarea');
  ctxArea.className = 'roles-sysctx-area';
  ctxArea.value = r.systemContext || '';
  ctxArea.placeholder = 'You are a...';
  ctxArea.rows = 5;
  ctxArea.addEventListener('change', () => {
    r.systemContext = ctxArea.value;
    save();
  });
  const ctxExpand = document.createElement('button');
  ctxExpand.type = 'button';
  ctxExpand.className = 'roles-sysctx-expand';
  ctxExpand.title = 'Edit full screen';
  ctxExpand.textContent = '⛶';
  ctxExpand.addEventListener('click', () => {
    openSysCtxEditor(r.systemContext || '', (v) => {
      r.systemContext = v;
      ctxArea.value = v;
      save();
    });
  });
  ctxRow.append(ctxArea, ctxExpand);
  ctxField.appendChild(ctxRow);

  formEl.appendChild(ctxField);
  formEl.appendChild(launchField);
  formEl.appendChild(previewField);
  formEl.appendChild(mcpSection);

  // === Actions (spawn / duplicate / delete) — hidden in spawn-new mode ===
  if (rolesOrigin === 'spawn-new') return;
  const actions = document.createElement('div');
  actions.className = 'roles-form-actions';

  // Spawn this role right now. Closes the editor view and dispatches
  // 'spawn-role' — sidepanel.ts wires that to handleMcpRequest({type:
  // 'spawn_worker'}), same path the sidebar + role picker use. Lets the
  // user iterate (edit → test → edit → test) without bouncing back to
  // the sidebar between passes.
  const spawnBtn = document.createElement('button');
  spawnBtn.type = 'button';
  spawnBtn.textContent = '▶ Spawn now';
  spawnBtn.className = 'roles-action-btn roles-action-primary';
  spawnBtn.title = 'Start this role in a new terminal and switch to the terminal view';
  spawnBtn.addEventListener('click', async () => {
    if (!r.cwd || !r.cwd.trim()) {
      alert('Working Directory is required before spawn.');
      return;
    }
    // Close the view first so the new terminal is the next thing the
    // user sees — same UX as the spawn-new flow's submit.
    await closeRolesView();
    window.dispatchEvent(new CustomEvent('spawn-role', { detail: { roleName: r.role } }));
  });

  const dup = document.createElement('button');
  dup.type = 'button';
  dup.textContent = 'Duplicate';
  dup.className = 'roles-action-btn';
  dup.addEventListener('click', () => {
    const copy: RoleConfig = JSON.parse(JSON.stringify(r));
    copy.role = uniqueName(copy.role + '-copy');
    // Leader status is stored on TeamGroup.leader / tagLeaders[tag] keyed
    // by role name, not on RoleConfig — so a JSON clone can't accidentally
    // inherit leadership. Team membership (teamGroups[].roles) is also
    // keyed by role name and we don't mutate teamGroups here, so the copy
    // starts team-less. Clear the legacy `tag` field explicitly so the
    // copy doesn't carry a stale tag hint that would surprise users later.
    copy.tag = undefined;
    currentRoles.push(copy);
    save();
    selectedIdx = currentRoles.length - 1;
    renderRoleList();
    renderRoleDetail();
  });

  // Reset from template — lets users restore a template's systemContext
  // + protocol + model after a template update without re-creating the
  // role and losing cwd / startCommand / sprite / team.
  const resetWrap = document.createElement('span');
  resetWrap.className = 'roles-reset-wrap';
  const resetBtn = document.createElement('button');
  resetBtn.type = 'button';
  resetBtn.textContent = '↺ Reset from template…';
  resetBtn.className = 'roles-action-btn';
  resetBtn.title = 'Re-apply a template\'s systemContext + protocol + model. Keeps role name, cwd, startCommand, sprite, team.';
  const resetMenu = document.createElement('div');
  resetMenu.className = 'roles-reset-menu';
  resetMenu.hidden = true;
  for (const tpl of ROLE_TEMPLATES) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'roles-reset-item';
    item.innerHTML = `<b>${escapeAttrText(tpl.name)}</b><span class="roles-reset-desc">${escapeAttrText(tpl.desc)}</span>`;
    item.addEventListener('click', async () => {
      if (!(await nativeConfirm(`Re-apply template "${tpl.name}" to role "${r.role}"?\n\nThis overwrites systemContext, protocol, and model. Keeps role name, cwd, sprite, team, startCommand.`))) return;
      r.systemContext = tpl.config.systemContext;
      r.protocol = tpl.config.protocol || DEFAULT_PROTOCOL;
      r.model = tpl.config.model;
      save();
      resetMenu.hidden = true;
      renderRoleDetail();
    });
    resetMenu.appendChild(item);
  }
  resetBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    resetMenu.hidden = !resetMenu.hidden;
  });
  // Dismiss menu on any outside click.
  document.addEventListener('click', (e) => {
    if (!resetWrap.contains(e.target as Node)) resetMenu.hidden = true;
  });
  resetWrap.append(resetBtn, resetMenu);

  const del = document.createElement('button');
  del.type = 'button';
  del.textContent = 'Delete';
  del.className = 'roles-action-btn danger';
  del.addEventListener('click', async () => {
    if (!(await nativeConfirm(`Delete role "${r.role}"?`))) return;
    currentRoles.splice(selectedIdx!, 1);
    selectedIdx = currentRoles.length > 0 ? 0 : null;
    save();
    renderRoleList();
    renderRoleDetail();
  });

  actions.append(spawnBtn, dup, resetWrap, del);
  formEl.appendChild(actions);
}

function escapeAttrText(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}

function createField(label: string, hint: string): HTMLDivElement {
  const f = document.createElement('div');
  f.className = 'roles-field';
  const lab = document.createElement('label');
  lab.textContent = label;
  f.appendChild(lab);
  if (hint) {
    const h = document.createElement('div');
    h.className = 'roles-field-hint';
    h.textContent = hint;
    f.appendChild(h);
  }
  return f;
}

function createSubField(label: string): HTMLDivElement {
  const f = document.createElement('div');
  f.className = 'roles-subfield';
  const lab = document.createElement('label');
  lab.textContent = label;
  f.appendChild(lab);
  return f;
}

function uniqueName(base: string): string {
  const existing = new Set(currentRoles.map((r) => r.role));
  if (!existing.has(base)) return base;
  let i = 2;
  while (existing.has(`${base}${i}`)) i++;
  return `${base}${i}`;
}

// Serialize writes from field blur, create and submit. The same array identity
// identifies our own change event, so it cannot replace a live form mid-edit.
let roleSaveQueue: Promise<void> = Promise.resolve();
function save(): Promise<void> {
  const roles = currentRoles;
  const pending = roleSaveQueue.then(() => saveAgentRoles(roles));
  roleSaveQueue = pending.catch(error => { console.error('[roles] save failed', error); });
  return pending;
}

// ---------- Templates popup ----------

function renderTemplatesPopup() {
  const popup = document.getElementById('roles-templates-popup')!;
  const list = document.getElementById('roles-templates-list')!;
  list.innerHTML = '';
  for (const tpl of getTemplates()) {
    const item = document.createElement('div');
    item.className = 'roles-template-item';
    const av = document.createElement('div');
    av.className = 'roles-template-avatar';
    av.textContent = tpl.emoji;
    const info = document.createElement('div');
    info.className = 'roles-template-info';
    const n = document.createElement('div');
    n.className = 'roles-template-name';
    n.textContent = tpl.type;
    const d = document.createElement('div');
    d.className = 'roles-template-desc';
    d.textContent = tpl.systemContext.split('\n')[0].replace(/^You are /, '');
    info.append(n, d);
    item.append(av, info);
    item.addEventListener('click', () => {
      const prefilled = applyTemplate(tpl, currentRoles);
      const copy: RoleConfig = {
        role: prefilled.role || uniqueName(tpl.type),
        cwd: prefilled.cwd || '',
        protocol: DEFAULT_PROTOCOL,
        systemContext: prefilled.systemContext || '',
        model: '',
        claudeFlags: '',
        startCommand: prefilled.startCommand || '',
        avatar: prefilled.avatar || '',
        tag: prefilled.tag || '',
        sprite: prefilled.sprite || '',
      };
      currentRoles.push(copy);
      save();
      selectedIdx = currentRoles.length - 1;
      popup.classList.add('hidden');
      renderRoleList();
      renderRoleDetail();
    });
    list.appendChild(item);
  }
}

// ---------- System Context full-screen editor ----------

export function openSysCtxEditor(initial: string, onSave: (v: string) => void) {
  const modal = document.getElementById('sysctx-editor-modal')!;
  const ta = document.getElementById('sysctx-editor-textarea') as HTMLTextAreaElement;
  const count = document.getElementById('sysctx-editor-count')!;
  ta.value = initial;
  count.textContent = `${initial.length} chars`;
  ta.oninput = () => {
    count.textContent = `${ta.value.length} chars`;
  };
  sysCtxOnSave = onSave;
  modal.classList.remove('hidden');
  setTimeout(() => ta.focus(), 50);
}

function closeSysCtxEditor() {
  document.getElementById('sysctx-editor-modal')!.classList.add('hidden');
  sysCtxOnSave = null;
}

// ---------- Public open/close ----------

// Remember which view spawned roles-view so "back" returns the user there.
// 'spawn-new' is a special mode triggered from the sidebar spawn picker's
// "+ New role" button: the view reuses all form rendering, but CSS styles
// it as a centered popup and hides everything irrelevant to creating one
// new role (list pane, teams pane, templates / export / import, dup/del).
type RolesOrigin = 'settings' | 'main' | 'spawn-new';
let rolesOrigin: RolesOrigin = 'settings';

let pendingTemplate: string | null = null;

// Track the index of the role added specifically for 'spawn-new' mode so
// we can discard it on cancel-close if the user didn't fill in anything
// substantive (no cwd). Auto-saves per-field make it impossible to tell
// "draft" from "saved" otherwise.
let spawnNewDraftIdx: number | null = null;

export async function openRolesView(origin: RolesOrigin = 'settings') {
  rolesOrigin = origin;
  const rolesView = document.getElementById('roles-view')!;
  const settingsView = document.getElementById('settings-view');
  const terminalView = document.getElementById('terminal-view');

  if (origin === 'settings') {
    settingsView?.classList.add('hidden');
  } else {
    // Opened from agent sidebar / spawn picker — hide the main working
    // view too so the roles form is the focal point.
    terminalView?.classList.add('hidden');
  }
  rolesView.classList.remove('hidden');
  rolesView.setAttribute('data-mode', origin);

  const backBtn = document.getElementById('btn-roles-back');
  if (backBtn) {
    backBtn.title = origin === 'main' ? 'Back to main view' : 'Back to Settings';
  }

  // spawn-new: inject Cancel / Create Role buttons into the header. CSS
  // hides the default back arrow + "Agent Roles" label for this mode; no
  // replacement title — the role-name input inside the form is enough
  // context, and the empty header lets the buttons sit flush right.
  document.querySelectorAll('.spawn-new-actions').forEach((el) => el.remove());
  document.querySelectorAll('.role-template-picker').forEach((el) => el.remove());
  // The sprite manifest only widens the avatar picker. It used to be awaited
  // here so the picker wouldn't briefly show just the bundled sprites — but
  // that put a `fetch` with no timeout in front of every render below,
  // including the empty-state line. A stall left this view as a bare header
  // with no list and no explanation, which reads as the app having lost every
  // role. Start it, render without it, and refresh the picker when it lands.
  const manifest = loadSpriteManifest();

  if (origin === 'spawn-new') {
    currentRoles = await loadAgentRoles();
    showTemplatePicker();
    void manifest.then(() => {
      if (!document.getElementById('roles-view')?.classList.contains('hidden')) {
        showTemplatePicker();
      }
    });
    return;
  }

  // Same reasoning for the roles themselves: render with what we have rather
  // than hold the whole view hostage to one storage read. `rolesLoadStalled`
  // keeps the empty state honest until the real answer arrives.
  const rolesPromise = loadAgentRoles();
  const loaded = await withTimeout(rolesPromise, 3000, null);
  rolesLoadStalled = loaded === null;
  if (loaded) currentRoles = loaded;

  // 'spawn-new' is handled above (showTemplatePicker). For every other
  // origin, drop any stale draft and pick a valid selection.
  spawnNewDraftIdx = null;
  if (selectedIdx !== null && selectedIdx >= currentRoles.length) selectedIdx = null;
  if (selectedIdx === null && currentRoles.length > 0) selectedIdx = 0;
  renderRoleList();
  renderRoleDetail();

  const refresh = () => {
    if (document.getElementById('roles-view')?.classList.contains('hidden')) return;
    renderRoleList();
    renderRoleDetail();
  };
  void manifest.then(refresh);
  if (rolesLoadStalled) {
    void rolesPromise.then((roles) => {
      rolesLoadStalled = false;
      currentRoles = roles;
      if (selectedIdx === null && currentRoles.length > 0) selectedIdx = 0;
      refresh();
    });
  }
}

function showTemplatePicker(): void {
  const view = document.getElementById('roles-view')!;
  const listPane = view.querySelector('.roles-list-pane') as HTMLElement | null;
  const detailPane = view.querySelector('.roles-detail-pane') as HTMLElement | null;
  const rolesBody = document.getElementById('roles-body');
  if (listPane) listPane.style.display = 'none';
  if (detailPane) detailPane.style.display = 'none';
  if (rolesBody) rolesBody.style.display = 'none';

  document.querySelectorAll('.role-template-picker').forEach((el) => el.remove());

  const picker = document.createElement('div');
  picker.className = 'role-template-picker';

  const stepBar = document.createElement('div');
  stepBar.className = 'role-template-steps';
  stepBar.innerHTML = '<span class="step on">1 Template</span><span class="step">2 Config</span>';
  picker.appendChild(stepBar);

  const grid = document.createElement('div');
  grid.className = 'role-template-grid';
  for (const tpl of getTemplates()) {
    const card = document.createElement('div');
    card.className = 'role-template-card';
    card.dataset.type = tpl.type;
    card.innerHTML = `<div class="role-template-emoji">${tpl.emoji}</div><div class="role-template-name">${tpl.type}</div><div class="role-template-desc">${tpl.desc}</div>`;
    card.addEventListener('click', () => {
      document.querySelectorAll('.role-template-card').forEach((c) => c.classList.remove('sel'));
      card.classList.add('sel');
      applyTemplateAndShowForm(tpl.type);
    });
    grid.appendChild(card);
  }
  picker.appendChild(grid);

  const header = document.getElementById('roles-header');
  if (header) {
    header.querySelectorAll('.role-template-cancel').forEach((el) => el.remove());
    const cancelBtn = document.createElement('button');
    cancelBtn.className = 'role-template-cancel spawn-new-cancel';
    cancelBtn.textContent = 'Cancel';
    cancelBtn.style.marginLeft = 'auto';
    cancelBtn.addEventListener('click', () => closeRolesView(true));
    header.appendChild(cancelBtn);
  }

  view.appendChild(picker);
}

async function applyTemplateAndShowForm(type: string): Promise<void> {
  const tpl = getTemplate(type);
  if (!tpl) return;
  pendingTemplate = type;

  document.querySelectorAll('.role-template-picker').forEach((el) => el.remove());

  const listPane = document.querySelector('.roles-list-pane') as HTMLElement | null;
  const detailPane = document.querySelector('.roles-detail-pane') as HTMLElement | null;
  const rolesBody = document.getElementById('roles-body');
  if (listPane) listPane.style.display = '';
  if (detailPane) detailPane.style.display = '';
  if (rolesBody) rolesBody.style.display = '';

  const prefilled = applyTemplate(tpl, currentRoles);
  const draft: RoleConfig = {
    role: prefilled.role || uniqueName(type),
    cwd: prefilled.cwd || '',
    protocol: DEFAULT_PROTOCOL,
    systemContext: prefilled.systemContext || '',
    model: '',
    claudeFlags: '',
    startCommand: prefilled.startCommand || '',
    avatar: prefilled.avatar || '',
    tag: prefilled.tag || '',
    sprite: prefilled.sprite || '',
  };
  currentRoles.push(draft);
  await save();
  selectedIdx = currentRoles.length - 1;
  spawnNewDraftIdx = selectedIdx;

  const header = document.getElementById('roles-header');
  if (header) {
    header.querySelectorAll('.spawn-new-back, .spawn-new-actions, .role-template-cancel').forEach((el) => el.remove());

    const backBtn = document.createElement('button');
    backBtn.className = 'spawn-new-back';
    backBtn.textContent = '← Back';
    backBtn.addEventListener('click', async () => {
      if (spawnNewDraftIdx !== null && currentRoles[spawnNewDraftIdx]) {
        currentRoles.splice(spawnNewDraftIdx, 1);
        await save();
        spawnNewDraftIdx = null;
      }
      document.querySelectorAll('.spawn-new-actions').forEach((el) => el.remove());
      renderRoleList();
      renderRoleDetail();
      showTemplatePicker();
    });
    header.insertBefore(backBtn, header.firstChild);

    const actions = document.createElement('div');
    actions.className = 'spawn-new-actions';

    const cancelBtn = document.createElement('button');
    cancelBtn.className = 'spawn-new-cancel';
    cancelBtn.textContent = 'Cancel';
    cancelBtn.addEventListener('click', () => closeRolesView(true));

    const submitBtn = document.createElement('button');
    submitBtn.className = 'spawn-new-submit';
    submitBtn.textContent = 'Create Role';
    submitBtn.addEventListener('click', async () => {
      const cwdInput = document.querySelector<HTMLInputElement>('#roles-form .roles-cwd-row input');
      const cwd = cwdInput?.value.trim() || '';
      if (!cwd || (!cwd.startsWith('/') && !cwd.startsWith('~'))) {
        cwdInput?.focus();
        cwdInput?.classList.add('input-error');
        setTimeout(() => cwdInput?.classList.remove('input-error'), 1200);
        return;
      }
      const draft = spawnNewDraftIdx === null ? undefined : currentRoles[spawnNewDraftIdx];
      if (!draft) return;
      draft.cwd = cwd;
      submitBtn.disabled = true;
      try {
        await save();
        await closeRolesView(false);
      } finally {
        submitBtn.disabled = false;
      }
    });

    actions.append(backBtn, cancelBtn, submitBtn);
    header.appendChild(actions);
  }

  renderRoleList();
  renderRoleDetail();
}

async function closeRolesView(cancel = false) {
  const view = document.getElementById('roles-view')!;
  const wasSpawnNew = rolesOrigin === 'spawn-new';
  let spawnTarget: string | null = null;

  // 'spawn-new' close logic:
  //   - Cancel button → always discard the draft, no spawn.
  //   - Submit button → cwd validation has already passed, so keep the
  //     draft and trigger the worker spawn.
  //   - Accidental close (e.g. Esc if we wire it) → treat like Cancel.
  if (wasSpawnNew && spawnNewDraftIdx !== null) {
    const draft = currentRoles[spawnNewDraftIdx];
    if (draft) {
      if (!cancel && draft.cwd && draft.cwd.trim()) {
        spawnTarget = draft.role;
      } else {
        currentRoles.splice(spawnNewDraftIdx, 1);
        await save();
      }
    }
    spawnNewDraftIdx = null;
  }

  // Clean up header elements injected specifically for spawn-new mode
  // so they don't linger when the view is reopened in another origin.
  document.querySelectorAll('.spawn-new-actions').forEach((el) => el.remove());
  document.querySelectorAll('.role-template-picker').forEach((el) => el.remove());

  view.classList.add('hidden');
  view.removeAttribute('data-mode');
  if (rolesOrigin === 'settings') {
    document.getElementById('settings-view')?.classList.remove('hidden');
  } else {
    document.getElementById('terminal-view')?.classList.remove('hidden');
  }

  // Spawn after the view is hidden so the user sees their new terminal
  // immediately rather than the fading form.
  if (spawnTarget) {
    window.dispatchEvent(new CustomEvent('spawn-role', { detail: { roleName: spawnTarget } }));
  }
}

// ---------- Protocol migration (v1 → v2 condition→action) ----------
//
// Role system prompts used to carry a narrative `**Protocol:**\n- Start
// of task: ...\n- Incoming: ...` block. We rewrote the templates to the
// terser `**Protocol (condition → action):**` shape to prime agents
// toward shorthand output. Saved roles in chrome.storage.local still
// carry the old text — they were baked in before the templates changed.
// This one-shot migration rewrites the Protocol section in-place for
// every saved role whose role name matches a known template, preserving
// the rest of systemContext (the "You are X" intro, **Focus:** section,
// plus any user edits above the Protocol header).
//
// Idempotent: once a role's systemContext contains the new marker the
// migration skips it, so running on every boot is safe (cheap too —
// just an indexOf per role). User-created roles (no matching template
// role name) are left untouched — we don't know what to replace with.
async function migrateRoleProtocols(): Promise<void> {
  try {
    const roles = await loadAgentRoles();
    if (!roles.length) return;
    let changed = false;
    const migrated = roles.map((role) => {
      // Phase 1 (one-time per role): if role.protocol is missing, either
      // split it out of systemContext (when the old concatenated format is
      // detected) or seed the new DEFAULT_PROTOCOL. This is idempotent —
      // once role.protocol is a non-empty string we never rewrite it on
      // subsequent boots, so user customisations stick.
      if (typeof role.protocol !== 'string' || role.protocol.trim() === '') {
        const { protocol, intro } = splitProtocol(role.systemContext || '');
        changed = true;
        return {
          ...role,
          protocol: protocol || DEFAULT_PROTOCOL,
          systemContext: intro,
        };
      }
      // Phase 2: legacy in-systemContext cleanup. Old code left the
      // Protocol block inside systemContext; strip it out so the two
      // fields don't double-send the same rules.
      if (role.systemContext?.includes(PROTOCOL_MARKER)) {
        const { intro } = splitProtocol(role.systemContext);
        changed = true;
        return { ...role, systemContext: intro };
      }
      // Phase 3 (2026-05-08): surgical rewrite of the "need user
      // decision" protocol line for roles created before the
      // fire-and-forget discipline landed. Matches on the two legacy
      // line formats (notify_user + plain send_message) and rewrites
      // only that line — custom intros and other protocol edits stay
      // put. Presence of `fire-and-forget` in the protocol is the
      // idempotency marker.
      if (
        typeof role.protocol === 'string' &&
        role.protocol.length > 0 &&
        !role.protocol.includes('fire-and-forget')
      ) {
        const LEGACY_LINES = [
          '- blocked, need user decision → notify_user({summary})',
          '- blocked, need user decision → send_message({to:"user", content})',
        ];
        const NEW_LINE = '- blocked, need user decision → send_message({to:"user", content}) then END TURN — sends a Telegram notification when configured. If the user replies in the app or via the enabled Telegram /send command, continue from that message.';
        let updated = role.protocol;
        let hit = false;
        for (const legacy of LEGACY_LINES) {
          if (updated.includes(legacy)) {
            updated = updated.replace(legacy, NEW_LINE);
            hit = true;
            break;
          }
        }
        if (hit) {
          changed = true;
          return { ...role, protocol: updated };
        }
      }
      return role;
    });
    if (changed) {
      await saveAgentRoles(migrated);
      const n = migrated.filter((r, i) => r !== roles[i]).length;
      console.log(`[roles] protocol split applied to ${n} role(s)`);
    }
  } catch (err) {
    console.warn('[roles] Protocol migration failed', err);
  }
}

// ---------- Init (wire events once) ----------

export function initRoles() {
  // Migrate legacy Protocol blocks before anything else touches the
  // saved role list. Fire-and-forget: if it fails, we log + move on.
  // The roles UI reads from storage on open so it'll pick up the new
  // text naturally without us needing to refresh any cached state here.
  migrateRoleProtocols();
  initTeamsSection();
  // Load sprite manifest in the background — the sprite picker inside
  // renderRoleDetail reads SPRITE_PRESETS synchronously, so we mutate it
  // in place. By the time the user opens the roles view, the manifest is
  // almost always already loaded; if not, they'll see the base list and
  // any manifest entries appear on the next render.
  loadSpriteManifest();
  const btnBack = document.getElementById('btn-roles-back')!;
  const btnNew = document.getElementById('btn-roles-new')!;
  const btnNewTeam = document.getElementById('btn-roles-new-team')!;
  const btnTemplates = document.getElementById('btn-roles-templates')!;
  const btnExport = document.getElementById('btn-roles-export')!;
  const btnImport = document.getElementById('btn-roles-import')!;
  const search = document.getElementById('roles-search') as HTMLInputElement;
  const templatesPopup = document.getElementById('roles-templates-popup')!;
  const importDialog = document.getElementById('roles-import-dialog')!;
  const importText = document.getElementById('roles-import-text') as HTMLTextAreaElement;
  const btnImportClose = document.getElementById('btn-roles-import-close')!;
  const btnImportConfirm = document.getElementById('btn-roles-import-confirm')!;

  const sysModal = document.getElementById('sysctx-editor-modal')!;
  const sysSave = document.getElementById('btn-sysctx-save')!;
  const sysClose = document.getElementById('btn-sysctx-close')!;
  const sysTa = document.getElementById('sysctx-editor-textarea') as HTMLTextAreaElement;
  const sysBackdrop = sysModal.querySelector('.roles-dialog-backdrop') as HTMLElement;

  // Wrap: closeRolesView's first arg is `cancel:boolean` — passing the
  // MouseEvent directly would coerce to truthy and always cancel.
  btnBack.addEventListener('click', () => closeRolesView(false));

  btnNew.addEventListener('click', async () => {
    const blank: RoleConfig = {
      role: uniqueName('role'),
      cwd: '', protocol: DEFAULT_PROTOCOL, systemContext: '',
      model: 'anthropic/claude-opus-4.6',
      claudeFlags: '', startCommand: '', avatar: '🤖', tag: 'worker',
    };
    currentRoles.push(blank);
    await save();
    selectedIdx = currentRoles.length - 1;
    renderRoleList();
    renderRoleDetail();
  });

  btnNewTeam.addEventListener('click', async () => {
    const name = prompt('Team name:');
    if (!name?.trim()) return;
    const existing = teamGroups.find((tg) => tg.name === name.trim());
    if (existing) {
      alert(`Team "${name.trim()}" already exists.`);
      return;
    }
    const newTeam: TeamGroup = { id: crypto.randomUUID(), name: name.trim(), roles: [], description: '' };
    await saveTeams([...teamGroups, newTeam]);
    renderRoleList();
  });

  btnTemplates.addEventListener('click', (e) => {
    e.stopPropagation();
    templatesPopup.classList.toggle('hidden');
    renderTemplatesPopup();
  });
  document.addEventListener('click', (e) => {
    if (!templatesPopup.classList.contains('hidden') &&
        !templatesPopup.contains(e.target as Node) &&
        e.target !== btnTemplates) {
      templatesPopup.classList.add('hidden');
    }
  });

  btnExport.addEventListener('click', () => {
    const data = JSON.stringify(currentRoles, null, 2);
    navigator.clipboard?.writeText(data).catch(() => {});
    // Also show in import textarea so user can see/copy manually
    importText.value = data;
    importDialog.classList.remove('hidden');
  });

  btnImport.addEventListener('click', () => {
    importText.value = '';
    importDialog.classList.remove('hidden');
  });

  btnImportClose.addEventListener('click', () => importDialog.classList.add('hidden'));
  (importDialog.querySelector('.roles-dialog-backdrop') as HTMLElement)
    ?.addEventListener('click', () => importDialog.classList.add('hidden'));

  btnImportConfirm.addEventListener('click', async () => {
    try {
      const data = JSON.parse(importText.value);
      const arr: RoleConfig[] = Array.isArray(data) ? data : [data];
      for (const rc of arr) {
        if (!rc.role) continue;
        const clean: RoleConfig = {
          role: uniqueName(String(rc.role)),
          cwd: String(rc.cwd || ''),
          systemContext: String(rc.systemContext || ''),
          model: String(rc.model || 'anthropic/claude-opus-4.6'),
          claudeFlags: String(rc.claudeFlags || ''),
          startCommand: String(rc.startCommand || ''),
          avatar: String(rc.avatar || '🤖'),
          tag: rc.tag ? String(rc.tag) : 'worker',
          useWorktree: rc.useWorktree === true,
        };
        currentRoles.push(clean);
      }
      await save();
      selectedIdx = currentRoles.length - 1;
      importDialog.classList.add('hidden');
      renderRoleList();
      renderRoleDetail();
    } catch (err) {
      importText.style.borderColor = '#FF3B30';
      setTimeout(() => { importText.style.borderColor = ''; }, 1500);
    }
  });

  search.addEventListener('input', () => {
    searchQuery = search.value;
    renderRoleList();
  });

  sysClose.addEventListener('click', closeSysCtxEditor);
  sysBackdrop?.addEventListener('click', closeSysCtxEditor);
  sysSave.addEventListener('click', () => {
    sysCtxOnSave?.(sysTa.value);
    closeSysCtxEditor();
  });

  // React to external role changes (e.g. imported via settings) while visible
  window.addEventListener('agent-roles-changed', (async (event: Event) => {
    if ((event as CustomEvent<RoleConfig[]>).detail === currentRoles) return;
    if (!document.getElementById('roles-view')!.classList.contains('hidden')) {
      currentRoles = await loadAgentRoles();
      if (selectedIdx !== null && selectedIdx >= currentRoles.length) selectedIdx = null;
      renderRoleList();
      renderRoleDetail();
    }
  }) as EventListener);

  // Re-render the role list when terminals are added/removed so the
  // "running" dot next to each role name stays in sync with the sidebar.
  window.addEventListener('agents-changed', () => {
    if (!document.getElementById('roles-view')?.classList.contains('hidden')) {
      renderRoleList();
    }
  });
}
