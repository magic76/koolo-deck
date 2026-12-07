// i18n strings — three tables (en / zh-TW / vn) + t() lookup.
//
// Add a key: add it to `en` first (source of truth), then to the other
// tables. Missing keys fall back to en; missing en falls back to the
// key string itself.

import { get, derived } from 'svelte/store';
import { effectiveLocale, type Locale } from './locale';

type HelpSection = 'quickStart' | 'features' | 'troubleshooting';

interface HelpStrings {
  sectionTitle: (s: HelpSection) => string;
  quickStart: string[];
  features: { label: string; desc: string; wiki?: string }[];
}

interface PaneMetaEntry {
  title: string;
  sub: string;
}

interface WelcomeStrings {
  title: string;
  skipTitle: string;
  skipLabel: string;
  step1Title: string;
  step1Desc: string;
  cliClaudeDesc: string;
  cliCodexDesc: string;
  customLabel: string;
  useThis: string;
  step2Title: string;
  back: string;
  reregister: string;
  continue: string;
  step3Title: string;
  step3Desc: string;
  step3Items: string[];
  start: string;
}

interface FeatureGuideStrings {
  title: string;
  cta: string;
  intro: { title: string; desc: string };
  multiAgent: { name: string; desc: string };
  browser: { name: string; desc: string };
  plans: { name: string; desc: string };
  step2: { title: string; desc: string; addRole: string };
}

interface TooltipStrings {
  forceRepaint: string;
  reloadWindow: string;
  switchMode: string;
  collapseSidebar: string;
  detachPane: string;
  showSidebar: string;
  paneDetachedHint: string;
  newTerminal: string;
  more: string;
  settings: string;
  manageRoles: string;
  browseMemory: string;
  dailyDigest: string;
  watchOffice: string;
  sendFeedback: string;
  chatMode: string;
  layoutConfig: string;
  showCrewPanel: string;
  collapseExpand: string;
  switchLayout: string;
  isolatedTeam: string;
  closeTerminal: string;
  dragResize: string;
  reload: string;
  timeWindow: string;
  send: string;
  up: string;
  down: string;
  enter: string;
  yes: string;
  no: string;
  backToSettings: string;
  exportRoles: string;
  importRoles: string;
  createTeam: string;
  teamEmptyHint: string;
  newRoleQuick: string;
  pickFolder: string;
  close: string;
  annotate: string;
}

interface SidebarStrings {
  workbenchTeam: string;
  workbenchTitle: string;
  workbenchOverview: string;
  workbenchGrid: string;
  workbenchNew: string;
  workbenchSearch: string;
  workbenchWorking: string;
  workbenchWaiting: string;
  workbenchIdle: string;
  workbenchError: string;
  workbenchOffline: string;
  workbenchNoOutput: string;
  workbenchFind: string;
  plans: string;
  activity: string;
  messages: string;
  roles: string;
  memory: string;
  digest: string;
  office: string;
  export: string;
  import: string;
  newTeam: string;
  newRole: string;
  topicBoard: string;
}

interface MyPagesStrings {
  sectionLabel: string;
  introParagraph: string;
  createFolderHint: string;
  gotIt: string;
  howToAdd: string;
  deletePage: string;
  emptyState: string;
  killAndRerun: string;
  back: string;
  helpTitleConfig: string;
  helpTitleEmpty: string;
  helpTypesLabel: string;
  helpTypeExec: string;
  helpTypeShell: string;
  helpTypeIframe: string;
  helpTypeHtml: string;
  helpExampleLabel: string;
  helpFieldsLabel: string;
}

interface LiveVoiceStrings {
  title: string;
  phaseIdle: string;
  phaseConnecting: string;
  phaseListening: string;
  phaseSpeaking: string;
  phaseDraining: string;
  phaseCooldown: string;
  settings: string;
  mute: string;
  unmute: string;
  interrupt: string;
  regionShot: string;
  latestShot: string;
  aiMute: string;
  aiUnmute: string;
  typeMode: string;
  typeModeOn: string;
  bargeIn: string;
  bargeInHint: string;
  startCall: string;
  endCall: string;
  apiKey: string;
  voice: string;
  model: string;
  style: string;
  styleConcise: string;
  styleNormal: string;
  styleDetailed: string;
  save: string;
  preview: string;
  emptyHint: string;
  connected: string;
  callEnded: string;
  callTimeout: string;
  pendingConfirm: string;
  sent: string;
  cancelled: string;
}

interface PlansStrings {
  panelTitle: string;
  newPlan: string;
  newPlanTitle: string;
  toggleDeletedTitle: string;
  showDeleted: string;
  hideDeleted: string;
  clear: string;
  clearTitle: string;
  emptyState: string;
  clickToExpand: string;
  clickToCollapse: string;
  viewOriginalTitle: string;
  restoreTitle: string;
  purgeTitle: string;
  hideTitle: string;
  doneCount: string;
  expected: string;
  approveDispatch: string;
  edit: string;
  discard: string;
  abort: string;
  markDoneTitle: string;
  markDone: string;
  dependsOn: string;
  appendedBy: string;
  unknown: string;
  dispatchSummaryTitle: string;
  replySummaryTitle: string;
  appendedMidFlowTitle: string;
  viewModalTitle: string;
  readOnlyBanner: (status: string) => string;
  ownerLabel: string;
  createdLabel: string;
  approvedLabel: string;
  statusLabelField: string;
  userDescription: string;
  workflowSelections: string;
  stepsCount: (n: number) => string;
  appendedTag: string;
  dependsOnLabel: string;
  close: string;
  statusLabels: {
    pending: string;
    dispatched: string;
    running: string;
    done: string;
    failed: string;
    skipped: string;
    approved: string;
    executing: string;
    completed: string;
    aborted: string;
    deleted: string;
  };
}

interface MsglogStrings {
  title: string;
  showingSubstantive: string;
  showingAll: string;
  showAcksTitle: string;
  hideAcksTitle: string;
  clearViewTitle: string;
  emptyNoMessages: string;
  emptyFiltered: string;
  searchPlaceholder: string;
  clearConfirm: string;
  filterByTeamTitle: string;
  clearFilterTitle: string;
  typeAll: string;
  typeReply: string;
  typeHandoff: string;
  typeBroadcast: string;
  filterByTypeTitle: (type: string) => string;
  copy: string;
  copied: string;
  broadcastLabel: string;
  jumpToParentTitle: (id: number) => string;
  peekTitle: (role: string) => string;
  expand: string;
  collapse: string;
  openFullContent: string;
}

interface TokenChipStrings {
  budgetTitle: string;
  needVerify: string;
  notVerifiedTitle: string;
  unavailableTitle: (err: string) => string;
  notConfiguredTitle: string;
  budgetDetail: (spend: string, max: string, pct: string) => string;
  resetsAt: (time: string) => string;
  cycle: (duration: string) => string;
  budgetUnavailable: string;
  percentUsed: (pct: string) => string;
  percentResets: (pct: string, reset: string) => string;
  modalTitle: string;
  cacheHitRate: string;
  assistantMessages: string;
  noTerminals: string;
  modelsInUse: string;
  rangeToday: string;
  rangeWeek: string;
  rangeMonth: string;
  rangeAll: string;
  loadingHint: string;
  reloadTitle: string;
  totalTokensLabel: (range: string) => string;
  generatedStamp: (time: string) => string;
}

interface WorkflowsStrings {
  newButton: string;
  loadDefaults: string;
  emptyState: string;
  saveButton: string;
  deleteButton: string;
  newIdPlaceholder: string;
  listEmptyState: string;
  editorPlaceholder: string;
}

interface ConsensusStrings {
  panelTitle: string;
  emptyState: string;
  recommended: string;
  viewDemo: string;
  select: string;
  rebut: string;
  rebutPlaceholder: string;
  ask: string;
  askPlaceholder: string;
  send: string;
  cancel: string;
  agent: string;
  you: string;
  reached: string;
  reset: string;
  demoTitle: string;
  decisions: string;
  clear: string;
  requestDemo: string;
  submitSelection: string;
  check: string;
}

interface ProposeTopicStrings {
  buttonLabel: string;
  placeholder: string;
  submit: string;
  waiting: string;
}

interface PresetsStrings {
  menuHeader: string;
  fabTitle: string;
  spawnWorker: { label: string; prompt: string };
  showCard: { label: string; prompt: string };
  topicBoard: { label: string; prompt: string };
  plan: { label: string; prompt: string };
  paneTitle: string;
  paneHint: string;
  builtinSection: string;
  customSection: string;
  builtinBadge: string;
  addBtn: string;
  editBtn: string;
  deleteBtn: string;
  editTitle: string;
  addTitle: string;
  fieldLabel: string;
  fieldIcon: string;
  fieldPrompt: string;
  cancelBtn: string;
  saveBtn: string;
}


interface PaneStrings {
  advanced: {
    commandsTitle: string;
    workerCmdLabel: string;
    workerCmdPlaceholder: string;
    workerCmdHint: string;
    contextPollingLabel: string;
    contextPollingToggle: string;
    contextPollingHint: string;
  };
  appearance: {
    themeTitle: string;
    themeHint: string;
    darkLabel: string;
    lightLabel: string;
  };
  claudeHooks: {
    title: string;
    installBtn: string;
    installingBtn: string;
    uninstallBtn: string;
    uninstallingBtn: string;
    loadingHint: string;
    installedHint: string;
    partialHint: string;
    notInstalledHint: string;
  };
  codexHooks: {
    title: string;
    installBtn: string;
    installingBtn: string;
    uninstallBtn: string;
    uninstallingBtn: string;
    loadingHint: string;
    codexNotInstalledHint: string;
    activeHint: string;
    partialHint: string;
    notInstalledHint: string;
    mainHint: string;
  };
  extension: {
    title: string;
    showInFinderBtn: string;
    hintIntro: string;
    installLabel: string;
    installSteps: string[];
    copyToFolderBtn: string;
    resetToBundledBtn: string;
    pathBoxTitle: string;
    pathHint: string;
    afterInstallHint: string;
    updateHint: string;
  };
  general: {
    quickStartTitle: string;
    terminalCmdLabel: string;
    terminalCmdPlaceholder: string;
    terminalCmdHint: string;
    projectRootLabel: string;
    projectRootPlaceholder: string;
    pickRootTitle: string;
    projectRootHint: string;
    onboardingLabel: string;
    showWelcomeBtn: string;
    onboardingHint: string;
    agentRolesTitle: string;
    manageBtn: string;
    agentRolesHint: string;
    helpTitle: string;
    showOnboardingBtn: string;
    helpHint: string;
  };
  mcp: {
    title: string;
    hint: string;
    loadingHint: string;
    emptyHint: string;
    savingBtn: string;
    saveBtn: string;
    cancelBtn: string;
    enabledLabel: string;
    editBtn: string;
    deleteBtn: string;
  };
  memoryScan: {
    title: string;
    emptyHint: string;
    inputPlaceholder: string;
    pickBtnTitle: string;
    addBtn: string;
    hint: string;
  };
  models: {
    claudeTitle: string;
    syncClaudeBtnTitle: string;
    syncBtn: string;
    configuredLabel: string;
    removeBtnTitle: string;
    claudeInputPlaceholder: string;
    addBtn: string;
    claudeHint: string;
    opencodeTitle: string;
    syncOpencodeBtnTitle: string;
    opencodeInputPlaceholder: string;
    opencodeHint: string;
  };
  notifications: {
    soundTitle: string;
    soundToggle: string;
    soundHint: string;
  };
  opencodeBar: {
    title: string;
    installBtn: string;
    installingBtn: string;
    uninstallBtn: string;
    uninstallingBtn: string;
    loadingHint: string;
    activeHint: string;
    installHint: string;
    notFoundHint: string;
  };
  roles: {
    title: string;
    manageBtn: string;
    hint: string;
    rolesConfiguredLabel: string;
  };
  statusline: {
    title: string;
    installBtn: string;
    installingBtn: string;
    uninstallBtn: string;
    uninstallingBtn: string;
    loadingHint: string;
    activeHint: string;
    customHint: (cmd: string) => string;
    notInstalledHint: string;
  };
  system: {
    updateTitle: string;
    downloadedTitle: (v: string) => string;
    restartNowBtn: string;
    downloadedHint: string;
    failedTitle: string;
    dismissBtn: string;
    updatesTitle: string;
    checkingBtn: string;
    checkNowBtn: string;
    downloadBtn: string;
    currentLabel: string;
    latestLabel: string;
    updateAvailableLabel: string;
    upToDateLabel: string;
    autoDownloadingLabel: string;
    downloadedReadyLabel: (v: string) => string;
    autoDownloadHint: string;
    checkingLatestLabel: string;
    downloadingLabel: string;
    installingLabel: string;
    restartingLabel: string;
    failedLabel: string;
    prereqTitle: string;
    openingBtn: string;
    installXcodeBtn: string;
    xcodeNotFoundHint: string;
    gitStubHint: string;
    gitNotFoundHint: string;
    memoryTitle: string;
    viewBtn: string;
    memoryHint: string;
    diagnosticsTitle: string;
    openBtn: string;
    diagnosticsHint: string;
    refreshBtn: string;
    refreshBtnTitle: string;
    copyJsonBtn: string;
    copyJsonBtnTitle: string;
    reregMcpBtn: string;
  };
  telegram: {
    remoteLabel: string;
    remoteHint: string;
    title: string;
    enabledLabel: string;
    hint: string;
    botTokenLabel: string;
    botTokenSavedPlaceholder: string;
    botTokenPlaceholder: string;
    botTokenHint: string;
    chatIdLabel: string;
    chatIdPlaceholder: string;
    autoDetectBtnTitle: string;
    autoDetectBtn: string;
    chatIdHint: string;
    saveBtn: string;
    testBtn: string;
  };
  workflows: {
    title: string;
    hint: string;
  };
  workspaceIO: {
    title: string;
    hint: string;
    exportBtn: string;
    importBtn: string;
  };
}

interface Strings {
  help: HelpStrings;
  settings: {
    langLabel: string;
    langAuto: string;
    langEn: string;
    langZhTW: string;
    langZhCN: string;
    langVn: string;
    title: string;
    backLabel: string;
    searchPlaceholder: string;
    navGroups: {
      appearance: string;
      agents: string;
      integrations: string;
      advanced: string;
    };
    navItems: {
      appearance: string;
      general: string;
      roles: string;
      models: string;
      workflows: string;
      integrations: string;
      mcpServers: string;
      notifications: string;
      advanced: string;
      hooks: string;
      system: string;
      workspaceIO: string;
      help: string;
    };
    paneMeta: Record<string, PaneMetaEntry>;
  };
  welcome: WelcomeStrings;
  featureGuide: FeatureGuideStrings;
  tooltip: TooltipStrings;
  sidebar: SidebarStrings;
  pane: PaneStrings;
  myPages: MyPagesStrings;
  liveVoice: LiveVoiceStrings;
  plans: PlansStrings;
  annotate: {
    permissionTitle: string;
    permissionMsg: string;
    permissionBtn: string;
    monitorFabLabel: string;
    monitorPrompt: string;
  };
  msglog: MsglogStrings;
  tokenChip: TokenChipStrings;
  workflows: WorkflowsStrings;
  consensus: ConsensusStrings;
  proposeTopic: ProposeTopicStrings;
  presets: PresetsStrings;
}

const en: Strings = {
  help: {
    sectionTitle: (s) => s === 'quickStart' ? 'Quick Start'
      : s === 'features' ? 'Features'
      : 'Troubleshooting',
    quickStart: [
      '`+` sidebar → pick role → **Start** — spawn agent (Claude Code by default)',
      'Type in the terminal — that\'s the conversation',
      '`Cmd+K` — switch role (recently used float to top)',
      '`handoff(to, summary)` — manager dispatches a task to a worker; worker calls `report_done` when done',
    ],
    features: [
      { label: 'Memory', desc: 'Knowledge that survives across sessions.<br>`remember()` writes, `recall()` reads — four scopes: role / shared / crew-role / crew-shared.<br>e.g. save "BE returns A not B" as a gotcha; the next agent reads it automatically, no re-explaining.' },
      { label: 'Plans', desc: 'Manager splits work into steps, dispatches to multiple workers, tracks progress.<br>Each step can carry a `verify` hook running `npm test` to catch self-report blind spots.<br>e.g. a 5-step migration fanned out to 3 workers in parallel — see who\'s stuck at a glance.' },
      { label: 'Cmd+K palette', desc: 'Quick role switch or message dispatch.<br>Cmd+K opens it, type to filter by role / tag / cwd; Send mode uses `to <role> <msg>` without switching focus.<br>e.g. ask worker-B about progress while watching worker-A, no need to switch over.' },
      { label: 'switch_model', desc: 'Swap model mid-session without losing conversation history.<br>Use the sidebar switcher, or the agent\'s `switch_model` tool.<br>e.g. explore on Sonnet to save cost, switch to Opus to wrap up with precision.' },
      { label: 'Chrome Extension', desc: 'Lets an agent drive the browser and inspect the page you\'re looking at.<br>`inspect_react` reads props/hooks, `mock_api` intercepts fetch, draw a box to get `file:line`.<br>e.g. say "this button is too small", draw a box, the agent edits the source directly.' },
    ],
  },
  settings: {
    langLabel: 'Language',
    langAuto: 'Follow system',
    langEn: 'English',
    langZhTW: '繁體中文',
    langZhCN: '简体中文',
    langVn: 'Tiếng Việt',
    title: 'Settings',
    backLabel: 'Back',
    searchPlaceholder: 'Search settings…',
    navGroups: {
      appearance: 'Appearance',
      agents: 'Agents',
      integrations: 'Integrations',
      advanced: 'Advanced',
    },
    navItems: {
      appearance: 'Theme',
      general: 'General',
      roles: 'Roles',
      models: 'Models',
      workflows: 'Workflows',
      integrations: 'Browser Extension',
      mcpServers: 'MCP Servers',
      notifications: 'Notifications',
      advanced: 'Commands',
      hooks: 'Hooks',
      system: 'System',
      workspaceIO: 'Workspace I/O',
      help: 'Help',
    },
    paneMeta: {
      'appearance':     { title: 'Theme', sub: 'Appearance preferences' },
      'general':        { title: 'General', sub: 'Quick start, agent behaviour, onboarding' },
      'roles':          { title: 'Roles', sub: 'Pre-configured agent role cards' },
      'models':         { title: 'Models', sub: 'Claude and OpenCode model lists' },
      'workflows':      { title: 'Workflows', sub: 'Workflow templates for plan creation' },
      'presets':        { title: 'Presets', sub: 'Quick prompt presets for the 💭 FAB' },
      'integrations':   { title: 'Browser Extension', sub: 'Chrome companion extension' },
      'mcp-servers':    { title: 'MCP Servers', sub: 'Model Context Protocol server registry' },
      'notifications':  { title: 'Notifications', sub: 'Sound and Telegram delivery' },
      'advanced':       { title: 'Commands', sub: 'Worker defaults, context bar, statusline' },
      'hooks':          { title: 'Hooks', sub: 'Claude Code and Codex CLI hook bridges' },
      'system':         { title: 'System', sub: 'Updates, memory, diagnostics' },
      'workspace-io':   { title: 'Workspace I/O', sub: 'Export and import workspace settings' },
      'help':           { title: 'Help', sub: 'Feature guide / 功能手冊' },
    },
  },
  welcome: {
    title: 'Welcome to Koolo Deck',
    skipTitle: 'Skip — you can re-open this from Settings',
    skipLabel: 'Skip',
    step1Title: 'Pick your CLI',
    step1Desc: 'Which command should open in each new terminal? Pick the CLI that matches your backend model. Both work side-by-side.',
    cliClaudeDesc: 'Claude Code CLI',
    cliCodexDesc: 'OpenAI Codex CLI',
    customLabel: 'Or type your own:',
    useThis: 'Use this',
    step2Title: 'MCP — connect CLIs to Koolo Deck',
    back: '← Back',
    reregister: 'Re-register',
    continue: 'Continue →',
    step3Title: "You're all set",
    step3Desc: 'A few things to try next:',
    step3Items: [
      'Click <b>+</b> in the agent sidebar to spawn a terminal, then <b>Start</b> to launch your CLI.',
      'Open <b>Manage Roles</b> to create a <i>manager</i> role that dispatches to workers. Pre-built templates (Frontend, Backend, Security, Growth, …) are a click away.',
      'Check the ☑ box on any card to add it to the tile grid; drag card order in the sidebar to rearrange. <b>Shift+Cmd+Enter</b> zooms the focused pane.',
      'When you need to audit agent memory, open <b>Settings → Memory</b>.',
    ],
    start: 'Start using Koolo Deck',
  },
  featureGuide: {
    title: 'Koolo Deck Features',
    cta: 'Get started →',
    intro: { title: 'Multi-agent terminal workspace', desc: 'Koolo Deck runs multiple AI agents side by side. They share memory, message each other, and coordinate tasks.' },
    multiAgent: { name: 'Multi-Agent', desc: 'Run Claude, Codex, or OpenCode side by side in one workspace. Agents share memory, message each other, and coordinate tasks — e.g. a manager agent splits work and dispatches to worker agents that run in parallel.' },
    browser: { name: 'Browser', desc: 'Chrome companion extension lets an agent drive the page you are viewing — inspect React props/hooks, mock API responses, take screenshots, or draw a box on an element to resolve it straight to source file:line for editing.' },
    plans: { name: 'Plans & Topics', desc: 'Multi-step plans let a manager split work into steps, dispatch to workers, and track progress — each step can run a verify hook like npm test. The topic board surfaces ambiguous decisions for your sign-off before agents act.' },
    step2: { title: 'Create your first agent', desc: 'Click below to add a new role. Pick a template, fill in the details, and launch your first AI agent.', addRole: '+ Add new role' },
  },
  tooltip: {
    forceRepaint: 'Force repaint (fix black-screen glitch)',
    reloadWindow: 'Refresh window layout',
    switchMode: 'Switch Lite/Pro mode',
    collapseSidebar: 'Collapse sidebar',
    detachPane: 'Detach this pane to its own window',
    showSidebar: 'Hide / show sidebar',
    paneDetachedHint: 'Detached to its own window — close that window to bring it back.',
    newTerminal: 'New terminal',
    more: 'More',
    settings: 'Settings',
    manageRoles: 'Manage agent roles',
    browseMemory: 'Browse agent memory files',
    dailyDigest: "Daily digest (today's team activity)",
    watchOffice: 'Watch agents in the office',
    sendFeedback: 'Send feedback / report a bug',
    chatMode: 'Chat mode (hide terminals, focus on messages)',
    layoutConfig: 'Layout config',
    showCrewPanel: 'Show crew panel',
    collapseExpand: 'Collapse / expand (Cmd+\\)',
    switchLayout: 'Switch layout',
    isolatedTeam: 'Isolated — peers only see this team',
    closeTerminal: 'Close terminal',
    dragResize: 'Drag to resize',
    reload: 'Reload',
    timeWindow: 'Time window',
    send: 'Send',
    up: 'Up',
    down: 'Down',
    enter: 'Enter',
    yes: 'Yes',
    no: 'No',
    backToSettings: 'Back to Settings',
    exportRoles: 'Export all roles as JSON',
    importRoles: 'Import roles from JSON',
    createTeam: 'Create new team',
    teamEmptyHint: 'Drag roles here to add to this team',
    newRoleQuick: 'Create a new role quickly (name + cwd only)',
    pickFolder: 'Pick folder…',
    close: 'Close',
    annotate: 'Screen monitor — select region for agent to watch',
  },
  sidebar: {
    workbenchTeam: "Agent team",
    workbenchTitle: "Terminal workbench",
    workbenchOverview: "Overview",
    workbenchGrid: "Grid",
    workbenchNew: "New terminal",
    workbenchSearch: "Quick search",
    workbenchWorking: "Working",
    workbenchWaiting: "Waiting",
    workbenchIdle: "Idle",
    workbenchError: "Error",
    workbenchOffline: "Offline",
    workbenchNoOutput: "No terminal output yet",
    workbenchFind: "Find",
    plans: 'Plans',
    activity: 'Activity',
    messages: 'Messages',
    roles: 'Roles',
    memory: 'Memory',
    digest: 'Digest',
    office: 'Office',
    export: 'Export',
    import: 'Import',
    newTeam: 'New',
    newRole: 'New role…',
    topicBoard: 'Topic Board',
  },
  pane: {
    advanced: {
      commandsTitle: 'Commands',
      workerCmdLabel: 'Worker Default Command',
      workerCmdPlaceholder: 'leave blank to inherit from Terminal Command',
      workerCmdHint: 'Ad-hoc workers spawned by a manager (via <code>spawn_adhoc_worker</code>) use this unless the manager passes <code>startCommand</code>.',
      contextPollingLabel: 'Context Polling',
      contextPollingToggle: 'Enable context % polling (reads Claude transcripts every 10 s)',
      contextPollingHint: 'Uncheck if you have many terminals and notice CPU usage. Terminals with <strong>crew-statusline</strong> installed are never polled regardless.',
    },
    appearance: {
      themeTitle: 'Theme',
      themeHint: 'Switch between dark and light colour schemes. Stored locally; applied on next launch. Most UI uses the design tokens so it follows the theme automatically — a few decorative surfaces (office view, message-fly animation) keep their own colours for now.',
      darkLabel: 'Dark',
      lightLabel: 'Light',
    },
    claudeHooks: {
      title: 'Claude Code Hooks',
      installBtn: 'Install',
      installingBtn: 'Installing…',
      uninstallBtn: 'Uninstall',
      uninstallingBtn: 'Uninstalling…',
      loadingHint: 'Loading…',
      installedHint: 'Hook installed. Bridges Claude Code\'s Stop event into Koolo Deck so the agent grid knows when a turn actually ended (instead of inferring idleness from PTY silence). Also forwards idle alerts to Telegram when configured.',
      partialHint: 'Partially installed — click Install to repair (overwrites any prior install of the same hooks).',
      notInstalledHint: 'Bridges Claude Code\'s Stop event into Koolo Deck so the agent grid knows when a turn actually ended (instead of inferring idleness from PTY silence). Also forwards idle alerts to Telegram when configured. Click Install to wire the hook into ~/.claude/settings.json.',
    },
    codexHooks: {
      title: 'Codex Hooks',
      installBtn: 'Install',
      installingBtn: 'Installing…',
      uninstallBtn: 'Uninstall',
      uninstallingBtn: 'Uninstalling…',
      loadingHint: 'Loading…',
      codexNotInstalledHint: 'Codex CLI not detected. Install Codex CLI first, then reload.',
      activeHint: '✓ Codex hooks are active. Stop, SessionStart, and PermissionRequest events bridge into Koolo Deck.',
      partialHint: '⚠ Partially installed — click Install to repair (overwrites any prior install of the same hooks).',
      notInstalledHint: 'ⓘ Not installed. Click Install to bridge Codex CLI hooks into Koolo Deck.',
      mainHint: 'Bridges Codex CLI\'s Stop, SessionStart, and PermissionRequest events into Koolo Deck so the agent grid tracks turn-end and permission prompts. On first Codex launch after install, open Codex and run <code>/hooks</code> to approve crew-deck hooks (trust gate).',
    },
    extension: {
      title: 'Browser Extension',
      showInFinderBtn: 'Show in Finder →',
      hintIntro: 'Koolo Deck ships a Chrome extension that lets you send web-page questions into the app.<br><br>',
      installLabel: '<b>Install:</b>',
      installSteps: [
        'Copy the extension path — click the box below (or use <b>Show in Finder</b> above)',
        'Open <code>chrome://extensions</code> in Chrome',
        'Turn on <b>Developer mode</b> (top-right toggle)',
        'Click <b>Load unpacked</b>',
        'In the file picker, press <kbd>⇧ ⌘ G</kbd> → paste the path → <kbd>Enter</kbd> → click <b>Select</b>',
      ],
      copyToFolderBtn: 'Copy to folder…',
      resetToBundledBtn: 'Reset to bundled',
      pathBoxTitle: 'Click to copy',
      pathHint: 'The default path is inside the <code>.app</code> bundle — moves on reinstall. <b>Copy to folder</b> clones the extension to a stable location you pick (e.g. <code>~/Documents</code>), and Koolo Deck will re-sync there on every launch so updates auto-propagate (after <code>chrome://extensions</code> reload).',
      afterInstallHint: 'After install, pin the Koolo Deck icon and click it on any web page to open the floating companion panel.',
      updateHint: '<b>When Koolo Deck updates:</b> return to <code>chrome://extensions</code> and click the 🔄 reload icon on the Koolo Deck card so the new extension bits take effect.',
    },
    general: {
      quickStartTitle: 'Quick start',
      terminalCmdLabel: 'Terminal Command',
      terminalCmdPlaceholder: 'e.g. claude, codex, claude',
      terminalCmdHint: 'The CLI Koolo Deck runs in each new terminal. <code>claude</code> launches Claude Code; use <code>codex</code> for Codex CLI.',
      projectRootLabel: 'Default Working Directory',
      projectRootPlaceholder: '~ (home directory)',
      pickRootTitle: 'Choose folder…',
      projectRootHint: 'Where new terminals open. Click 📁 to browse. Leave blank for your home directory. Role-specific cwds still override this.',
      onboardingLabel: 'Onboarding',
      showWelcomeBtn: 'Show welcome walkthrough',
      onboardingHint: 'Re-opens the first-launch 3-step walkthrough (Pick CLI → MCP registration → Done). Handy for testing fresh-install flows.',
      agentRolesTitle: 'Agent Roles',
      manageBtn: 'Manage →',
      agentRolesHint: 'Pre-configured role cards in the sidebar (manager, worker, …). Each role can have its own working directory, system prompt, and launch command.',
      helpTitle: 'Help',
      showOnboardingBtn: 'Show onboarding →',
      helpHint: 'Re-run the welcome checklist — useful after re-installing or when something seems off.',
    },
    mcp: {
      title: 'MCP Servers',
      hint: 'MCP (Model Context Protocol) — third-party tool servers that your agents can call from any Koolo Deck terminal. The crew MCP server (built-in) is auto-registered; this panel lists servers from <code>~/.claude.json</code>, <code>~/.config/opencode/opencode.jsonc</code>, and <code>~/.codex/config.toml</code>. Toggle, edit config, or delete. Install new ones via your agent or by editing those files. Restart agents after changes.',
      loadingHint: 'Loading…',
      emptyHint: 'No MCP servers installed.',
      savingBtn: 'Saving…',
      saveBtn: 'Save',
      cancelBtn: 'Cancel',
      enabledLabel: 'enabled',
      editBtn: 'Edit',
      deleteBtn: 'Delete',
    },
    memoryScan: {
      title: 'Additional Memory Scan Folders',
      emptyHint: 'None — using Default Working Directory + any role cwds.',
      inputPlaceholder: '/Users/you/some-project',
      pickBtnTitle: 'Pick folder…',
      addBtn: 'Add',
      hint: 'Other project folders to include when scanning memory. Useful when you work across <code>crew</code>, <code>mono</code>, etc. without switching the Default Working Directory.',
    },
    models: {
      claudeTitle: 'Claude models',
      syncClaudeBtnTitle: 'Spawn `claude` and replace this list with its model menu',
      syncBtn: 'Sync models',
      configuredLabel: 'Configured model IDs',
      removeBtnTitle: 'Remove',
      claudeInputPlaceholder: 'e.g. bedrock-claude-4-6-sonnet',
      addBtn: 'Add',
      claudeHint: 'Available in the sidebar model switcher, and the agent <code>switch_model</code> MCP tool. Used by roles with <code>claude</code> startCommand.',
      opencodeTitle: 'OpenCode models',
      syncOpencodeBtnTitle: 'Spawn `opencode` and replace this list with its model menu',
      opencodeInputPlaceholder: 'e.g. GLM-5.2',
      opencodeHint: 'Used by roles with <code>opencode</code> startCommand. Pass bare model id (e.g. <code>GLM-5.2</code>) — no provider prefix needed.',
    },
    notifications: {
      soundTitle: 'Sound',
      soundToggle: 'Play a short Glass ding when an agent calls <code>notify_user</code>',
      soundHint: 'Uncheck for quiet mode — you\'ll still get the dock bounce, window flash, and Telegram push (if configured), just without audio. macOS only.',
    },
    opencodeBar: {
      title: 'Opencode Context Bar',
      installBtn: 'Install',
      installingBtn: 'Installing…',
      uninstallBtn: 'Uninstall',
      uninstallingBtn: 'Uninstalling…',
      loadingHint: 'Loading…',
      activeHint: 'Opencode TUI shows 🧠 NN% at the bottom of each agent. Restart opencode agents to apply.',
      installHint: 'Installs a context-bar plugin into ~/.config/opencode/. When active, the opencode TUI shows a 🧠 NN% indicator at the bottom of each agent so you can see context usage without leaving opencode. Restart opencode agents after install.',
      notFoundHint: 'Bundled plugin not found — rebuild the app.',
    },
    roles: {
      title: 'Agent Roles',
      manageBtn: 'Manage →',
      hint: 'Pre-configured role cards in the sidebar (manager, worker, …). Each role can have its own working directory, system prompt, and launch command.',
      rolesConfiguredLabel: 'role(s) configured:',
    },
    statusline: {
      title: 'Claude Code Statusline',
      installBtn: 'Install',
      installingBtn: 'Installing…',
      uninstallBtn: 'Uninstall',
      uninstallingBtn: 'Uninstalling…',
      loadingHint: 'Loading…',
      activeHint: 'Koolo Deck statusline is active — each agent card will show context % from Claude\'s output.',
      customHint: (cmd) => `You have a custom statusline (${cmd}…). Install to add Crew's context marker — your existing statusline is chained, visual stays the same.`,
      notInstalledHint: 'No Claude statusline detected. Install Koolo Deck\'s minimal statusline so Claude Code reports its context % on every turn — the sidebar agent card reads that and shows the bar. Distinct from the Opencode Context Bar (which does the same for opencode agents).',
    },
    system: {
      updateTitle: '↻ Update',
      downloadedTitle: (v) => `✓ Downloaded v${v}`,
      restartNowBtn: 'Restart now',
      downloadedHint: 'Update ready. Click <strong>Restart now</strong> to swap the app and relaunch. All running agents will be killed; sessions resume on next launch.',
      failedTitle: '✗ Update failed',
      dismissBtn: 'Dismiss',
      updatesTitle: 'Updates',
      checkingBtn: 'Checking…',
      checkNowBtn: 'Check now',
      downloadBtn: 'Download',
      currentLabel: 'Current:',
      latestLabel: 'Latest:',
      updateAvailableLabel: '↑ update available',
      upToDateLabel: '✓ up to date',
      autoDownloadingLabel: 'Auto-downloading…',
      downloadedReadyLabel: (v) => `v${v} downloaded and ready.`,
      autoDownloadHint: 'Will auto-download in background when a new version is detected.',
      checkingLatestLabel: 'Checking latest version…',
      downloadingLabel: 'Downloading…',
      installingLabel: 'Installing…',
      restartingLabel: 'Restarting…',
      failedLabel: 'Failed',
      prereqTitle: '⚠ Prerequisites',
      openingBtn: 'Opening…',
      installXcodeBtn: 'Install Xcode CLI Tools',
      xcodeNotFoundHint: 'Xcode Command Line Tools not found. Agent CLIs (Claude, Codex, opencode) use <code>git</code> internally — without these tools macOS shows <code>xcode-select: note: No developer tools were found</code>. Click Install to open the macOS system dialog.',
      gitStubHint: '<code>git</code> resolves to <code>/usr/bin/git</code> (Apple stub) — Xcode CLI tools installed but <code>git</code> is still the stub. Restart Koolo Deck (the app inherited a stale PATH before the install completed). If still broken, run <code>xcode-select --install</code> in Terminal and reboot.',
      gitNotFoundHint: '<code>git</code> not found in PATH. Install via <code>xcode-select --install</code> or <code>brew install git</code>.',
      memoryTitle: 'Memory',
      viewBtn: 'View →',
      memoryHint: 'Browse and edit what agents have <code>remember()</code>\'d across your projects — one <code>.claude/memory/&lt;role&gt;.md</code> per role, plus <code>shared.md</code>. Prune stale entries here to keep context lean.',
      diagnosticsTitle: 'Diagnostics',
      openBtn: 'Open ▾',
      diagnosticsHint: 'Check if pty-server is running on port 18316, whether MCP is registered in Claude Code &amp; Codex, and troubleshoot when terminals won\'t connect.',
      refreshBtn: '↻ Refresh',
      refreshBtnTitle: 'Re-collect',
      copyJsonBtn: 'Copy JSON',
      copyJsonBtnTitle: 'Copy JSON to clipboard',
      reregMcpBtn: 'Re-register MCP',
    },
    telegram: {
      remoteLabel: 'Allow remote commands',
      remoteHint: 'Private chat only. Commands: /help, /peers (/p, /status), /list, /send (or @role / to role), /s (screenshot), /d (live dashboard), /check, /press, /explain, /cancel, /model, /restart, /sticky, /plans, /retro. Start the agent locally first; do not share the bot with other services.',
      title: 'Telegram',
      enabledLabel: 'Enabled',
      hint: 'Receive agent <code>notify_user</code> events on your phone via a Telegram bot. Setup flow: message <code>@BotFather</code> in Telegram → create a new bot → paste the bot token below → message your bot from Telegram → click <b>Auto-detect</b> to fill the chat id. Stored locally in <code>~/.koolo-deck/state.json</code>.',
      botTokenLabel: 'Bot Token',
      botTokenSavedPlaceholder: '(saved — leave masked to keep)',
      botTokenPlaceholder: '12345:AAH-xxxxxxxx (from @BotFather)',
      botTokenHint: 'Paste once; stored locally in <code>~/.koolo-deck/state.json</code>. Re-opens show it masked (<code>••••</code>) — editing replaces, leaving it masked keeps the saved value.',
      chatIdLabel: 'Chat ID',
      chatIdPlaceholder: 'numeric id, e.g. 719328994',
      autoDetectBtnTitle: 'Pick the chat id of whoever most recently messaged your bot',
      autoDetectBtn: 'Auto-detect',
      chatIdHint: 'If blank: message your bot from Telegram first, then click <b>Auto-detect</b>.',
      saveBtn: 'Save',
      testBtn: 'Send test ping',
    },
    workflows: {
      title: 'Workflow templates',
      hint: 'Markdown files under <code>~/.koolo-deck/workflows/</code>. Used by the <strong>+ New Plan</strong> modal\'s Workflow picker — selected templates get inlined into the plan\'s Context.',
    },
    workspaceIO: {
      title: 'Workspace',
      hint: '<strong>Export</strong> — bundle all workspace settings into a single JSON download. Includes: <ul style="margin:6px 0 6px 18px; line-height:1.6"><li>Agent role config (cwd, system context, model, start command, avatar)</li><li>Sidebar layout (role ordering, groups, teams)</li><li>Header profiles (terminal command, project root)</li><li>All app settings (context poller, worker cmd, workflows, MCP servers)</li></ul> <strong>Import</strong> — pick a JSON file → confirm → overwrite chrome.storage.local. Reload the app to apply. <br><br><strong>Not included</strong>: memory files (<code>~/.claude/memory/</code> are per-project, not workspace-level). <br><br>Use cases: migrate settings to a new machine without re-configuring, commit the JSON for version control, share config across a team.',
      exportBtn: 'Export workspace',
      importBtn: 'Import workspace…',
    },
  },
  myPages: {
    sectionLabel: 'My Pages',
    introParagraph: 'My Pages lets you pin shell output, exec commands, iframe URLs, or local HTML to the sidebar.',
    createFolderHint: 'Create a folder at <code>~/.config/crew-deck/user-pages/&lt;slug&gt;/config.json</code>',
    gotIt: 'Got it',
    howToAdd: 'How to add pages',
    deletePage: 'Delete page',
    emptyState: 'No pages configured — click ? to add one',
    killAndRerun: 'Kill and rerun',
    back: 'Back',
    helpTitleConfig: 'My Pages config format',
    helpTitleEmpty: 'No pages yet',
    helpTypesLabel: 'Types',
    helpTypeExec: 'one-shot command.',
    helpTypeShell: 'long-running (tail -f, watchers). App only.',
    helpTypeIframe: 'embed a remote URL.',
    helpTypeHtml: 'embed a local HTML file.',
    helpExampleLabel: 'Example (exec)',
    helpFieldsLabel: 'Fields',
  },
  liveVoice: {
    title: 'Live',
    phaseIdle: 'Idle',
    phaseConnecting: 'Connecting…',
    phaseListening: 'Listening',
    phaseSpeaking: 'AI responding',
    phaseDraining: 'Finishing',
    phaseCooldown: 'Waiting',
    settings: 'Settings',
    mute: 'Mute',
    unmute: 'Unmute',
    interrupt: 'Interrupt',
    regionShot: 'Snip',
    latestShot: 'Latest view',
    aiMute: 'Silence AI',
    aiUnmute: 'Unmute AI',
    typeMode: 'Type mode',
    typeModeOn: 'Typing',
    bargeIn: 'Barge-in',
    bargeInHint: 'When enabled, mic stays on while AI speaks — speak to interrupt',
    startCall: 'Start call',
    endCall: 'End call',
    apiKey: 'Gemini API Key',
    voice: 'Voice',
    model: 'Model',
    style: 'Style',
    styleConcise: 'Concise',
    styleNormal: 'Normal',
    styleDetailed: 'Detailed',
    save: 'Save',
    preview: 'Preview',
    emptyHint: 'Click 📞 to start a call. Say "tell [role] to [task]" to assign work.',
    connected: 'Connected — you can speak now',
    callEnded: 'Call ended',
    callTimeout: 'Call reached 15 min limit',
    pendingConfirm: 'Pending confirmation',
    sent: 'Sent',
    cancelled: 'Cancelled',
  },
  plans: {
    panelTitle: 'Plans',
    newPlan: '+ New Plan',
    newPlanTitle: 'Create a plan and assign it to a role — opens form, one click to dispatch',
    toggleDeletedTitle: 'Toggle soft-deleted plans (hidden by default)',
    showDeleted: 'Show deleted',
    hideDeleted: 'Hide deleted',
    clear: 'Clear',
    clearTitle: 'Hide every completed / failed / aborted plan (soft-delete — restorable)',
    emptyState: 'No plans yet. When an agent calls plan(), the tree appears here.',
    clickToExpand: 'Click to expand',
    clickToCollapse: 'Click to collapse',
    viewOriginalTitle: 'View original plan spec (read-only)',
    restoreTitle: 'Restore this plan',
    purgeTitle: 'Purge permanently (unrecoverable)',
    hideTitle: 'Hide this plan (file stays on disk — toggle "Show deleted" to restore)',
    doneCount: 'done',
    expected: 'Expected:',
    approveDispatch: '✓ Approve & dispatch',
    edit: '✏ Edit',
    discard: '✖ Discard',
    abort: '✖ Abort',
    markDoneTitle: 'Force this step to done (use when the worker finished but forgot report_done)',
    markDone: '✓ Mark done',
    dependsOn: 'depends on',
    appendedBy: 'appended by',
    unknown: 'unknown',
    dispatchSummaryTitle: "Dispatcher's handoff summary",
    replySummaryTitle: "Worker's report_done summary",
    appendedMidFlowTitle: 'Added mid-flow on',
    viewModalTitle: 'Plan — original spec',
    readOnlyBanner: (status) => `🔒 Read-only — plan is ${status}. Mid-flight edits don't reach already-dispatched workers.`,
    ownerLabel: 'Owner',
    createdLabel: 'Created',
    approvedLabel: 'Approved',
    statusLabelField: 'Status',
    userDescription: 'User description',
    workflowSelections: 'Workflow selections',
    stepsCount: (n) => `Steps (${n})`,
    appendedTag: 'appended',
    dependsOnLabel: 'depends on:',
    close: 'Close',
    statusLabels: {
      pending: 'Pending',
      dispatched: 'Dispatched',
      running: 'Running',
      done: 'Done',
      failed: 'Failed',
      skipped: 'Skipped',
      approved: 'Approved',
      executing: 'Executing',
      completed: 'Completed',
      aborted: 'Aborted',
      deleted: 'Deleted',
    },
  },
  msglog: {
    title: 'Messages',
    showingSubstantive: 'Showing substantive',
    showingAll: 'Showing all',
    showAcksTitle: 'Click to also show short ack-like replies (≤20 chars)',
    hideAcksTitle: 'Click to hide short ack-like replies',
    clearViewTitle: 'Clear current view (log file on disk is untouched)',
    emptyNoMessages: 'No messages yet — agent-to-agent send_message events appear here.',
    emptyFiltered: 'No messages match the current filter.',
    searchPlaceholder: 'Search messages…',
    clearConfirm: 'Clear Messages?\n\nOK       — wipe in-memory AND the persistent log file on disk\nCancel   — keep as-is',
    filterByTeamTitle: 'Filter by team',
    clearFilterTitle: 'Clear filter',
    typeAll: 'All',
    typeReply: 'Reply',
    typeHandoff: 'Handoff',
    typeBroadcast: 'Broadcast',
    filterByTypeTitle: (type) => `Filter by ${type} messages`,
    copy: 'Copy',
    copied: '✓',
    broadcastLabel: '* broadcast',
    jumpToParentTitle: (id) => `Jump to parent #${id}`,
    peekTitle: (role) => `Peek ${role}`,
    expand: 'expand',
    collapse: 'collapse',
    openFullContent: '📎 Open full content',
  },
  tokenChip: {
    budgetTitle: 'Token budget',
    needVerify: 'Need verify',
    notVerifiedTitle: 'Not verified — click to start verification',
    unavailableTitle: (err) => `Token budget unavailable: ${err}`,
    notConfiguredTitle: 'Token budget not configured',
    budgetDetail: (spend, max, pct) => `Usage: $${spend} of $${max} used (${pct}%)`,
    resetsAt: (time) => `resets at ${time}`,
    cycle: (duration) => `${duration} cycle`,
    budgetUnavailable: 'budget unavailable',
    percentUsed: (pct) => `${pct}% used`,
    percentResets: (pct, reset) => `${pct}% · resets ${reset}`,
    modalTitle: 'Token Usage',
    cacheHitRate: 'Cache hit rate',
    assistantMessages: 'Assistant messages',
    noTerminals: 'No terminals with token usage in this range.',
    modelsInUse: 'Models in use:',
    rangeToday: 'Today',
    rangeWeek: 'Past 7 days',
    rangeMonth: 'Past 30 days',
    rangeAll: 'All sessions',
    loadingHint: 'Loading…',
    reloadTitle: 'Reload',
    totalTokensLabel: (range) => `${range} · total tokens`,
    generatedStamp: (time) => `Generated ${time} · token volume from transcripts (not billing)`,
  },
  workflows: {
    newButton: '+ New',
    loadDefaults: 'Load defaults…',
    emptyState: 'Pick a workflow on the left, or create a new one.',
    saveButton: 'Save',
    deleteButton: 'Delete',
    newIdPlaceholder: 'new-workflow-id',
    listEmptyState: 'No workflows yet — create one below.',
    editorPlaceholder: '# Workflow title\n\n`Scope: one-line description of what layer this covers`\n\n...',
  },
  consensus: {
    panelTitle: 'Topic Board',
    emptyState: 'Waiting for agent to propose options…',
    recommended: 'Recommended',
    viewDemo: 'Demo',
    select: 'Select this',
    rebut: 'Rebut',
    rebutPlaceholder: 'Your rebuttal / disagreement…',
    ask: 'Ask a follow-up',
    askPlaceholder: 'Your follow-up question…',
    send: 'Send',
    cancel: 'Cancel',
    agent: 'AGENT',
    you: 'YOU',
    reached: 'All decisions resolved — consensus reached',
    reset: 'Clear',
    demoTitle: 'Demo preview',
    decisions: 'decisions',
    clear: 'Clear this',
    requestDemo: 'Request demo',
    submitSelection: 'Submit selection',
    check: 'Check',
  },
  proposeTopic: {
    buttonLabel: '＋ Topic',
    placeholder: 'Propose a topic to the active agent…',
    submit: 'Submit',
    waiting: 'Waiting for agent to propose options…',
  },
  presets: {
    menuHeader: 'Quick Presets',
    fabTitle: 'Quick presets',
    spawnWorker: { label: 'Spawn new role', prompt: 'Create a new role using mcp__crew__spawn_worker, roleName: <new-name>, cwd: <path>' },
    showCard: { label: 'Explain it as a card', prompt: 'Explain your last answer to me properly as a card (mcp__crew__show_card with markdown): conclusion first, then why, then detail; draw a flow or a comparison table where it helps.' },
    topicBoard: { label: 'New topic', prompt: 'Open a new topic using mcp__crew__topic_board_push, question:' },
    plan: { label: 'Create plan', prompt: 'Create a plan using mcp__crew__plan, goal:, steps:' },
    paneTitle: 'Presets',
    paneHint: 'Quick prompt panel. Click the 💭 icon → select a preset → text goes into terminal → edit params → Enter. Built-in presets showcase crew MCP features and cannot be deleted. You can add custom presets.',
    builtinSection: 'Built-in',
    customSection: 'Custom',
    builtinBadge: 'built-in',
    addBtn: '+ Add Preset',
    editBtn: 'Edit',
    deleteBtn: 'Delete',
    editTitle: 'Edit Preset',
    addTitle: 'Add Preset',
    fieldLabel: 'Label',
    fieldIcon: 'Icon (emoji)',
    fieldPrompt: 'Prompt text',
    cancelBtn: 'Cancel',
    saveBtn: 'Save',
  },
  annotate: {
    permissionTitle: 'Screen Recording Permission Required',
    permissionMsg: 'Koolo Deck needs Screen Recording permission to capture your screen. Click below to open System Settings, then enable Koolo Deck under Privacy & Security → Screen Recording, and relaunch the app.',
    permissionBtn: 'Open System Settings',
    monitorFabLabel: 'Capture monitored region & ask agent',
    monitorPrompt: 'Use `crew_capture_region` to capture',
  },
};

const zhTW: Strings = {
  help: {
    sectionTitle: (s) => s === 'quickStart' ? '30 秒上手'
      : s === 'features' ? '常用功能'
      : '出問題',
    quickStart: [
      '`+` sidebar → 選 role → **Start** — spawn agent（預設 Claude Code）',
      '在 terminal 直接打字 — 那就是對話',
      '`Cmd+K` — 切 role（最近用過的排最上面）',
      '`handoff(to, summary)` — manager 派工給 worker；worker 做完呼叫 `report_done`',
    ],
    features: [
      { label: 'Memory', desc: '記住跨 session 不掉的知識。<br>`remember()` 寫、`recall()` 讀，四種 scope：role / shared / crew-role / crew-shared。<br>例：把「BE 回 A 不回 B」存成 gotcha，下個 agent 開工自動讀到，不用你重講。' },
      { label: 'Plans', desc: 'manager 拆工作成步驟、派給多個 worker、追蹤進度。<br>每步驟可帶 `verify` hook 跑 `npm test`，防 worker 自評盲點。<br>例：一次遷移拆 5 步給 3 個 worker 並行，誰卡住一眼看到。' },
      { label: 'Cmd+K palette', desc: '快速切 role 或傳訊。<br>Cmd+K 開、打字過濾 role / tag / cwd，Send mode 用 `to <role> <msg>` 不切 focus 直接傳。<br>例：盯 worker-A 時想問 worker-B 進度，不用切過去。' },
      { label: 'switch_model', desc: 'session 中換 model，不丟對話 history。<br>側欄切換器、或 agent `switch_model` 都行。<br>例：探索階段用 Sonnet 省錢、收尾用 Opus 補精度。' },
      { label: 'Chrome Extension', desc: '讓 agent 操作瀏覽器、查改你正在看的頁面。<br>`inspect_react` 讀 props/hooks、`mock_api` 攔 fetch、畫框拿 `file:line`。<br>例：你說「這按鈕太小」畫個框，agent 直接改到源碼。' },
    ],
  },
  settings: {
    langLabel: '語言',
    langAuto: '跟隨系統',
    langEn: 'English',
    langZhTW: '繁體中文',
    langZhCN: '简体中文',
    langVn: 'Tiếng Việt',
    title: '設定',
    backLabel: '返回',
    searchPlaceholder: '搜尋設定…',
    navGroups: {
      appearance: '外觀',
      agents: 'Agents',
      integrations: '整合',
      advanced: '進階',
    },
    navItems: {
      appearance: '主題',
      general: '一般',
      roles: 'Roles',
      models: 'Models',
      workflows: 'Workflows',
      integrations: '瀏覽器擴充',
      mcpServers: 'MCP Servers',
      notifications: '通知',
      advanced: '指令',
      hooks: 'Hooks',
      system: '系統',
      workspaceIO: 'Workspace I/O',
      help: '說明',
    },
    paneMeta: {
      'appearance':     { title: '主題', sub: '外觀偏好' },
      'general':        { title: '一般', sub: '快速開始、agent 行為、onboarding' },
      'roles':          { title: 'Roles', sub: '預設 agent role 卡片' },
      'models':         { title: 'Models', sub: 'Claude 與 OpenCode model 清單' },
      'workflows':      { title: 'Workflows', sub: 'plan 建立用的 workflow 模板' },
      'integrations':   { title: '瀏覽器擴充', sub: 'Chrome companion 擴充' },
      'mcp-servers':    { title: 'MCP Servers', sub: 'Model Context Protocol server 登錄' },
      'notifications':  { title: '通知', sub: '音效與 Telegram 推送' },
      'advanced':       { title: '指令', sub: 'Worker 預設、context bar、statusline' },
      'hooks':          { title: 'Hooks', sub: 'Claude Code 與 Codex CLI hook 橋接' },
      'system':         { title: '系統', sub: '更新、記憶、診斷' },
      'workspace-io':   { title: 'Workspace I/O', sub: '匯出與匯入 workspace 設定' },
      'help':           { title: '說明', sub: '功能手冊 / 功能手冊' },
    },
  },
  welcome: {
    title: '歡迎使用 Koolo Deck',
    skipTitle: '略過 — 之後可從 Settings 重新開啟',
    skipLabel: '略過',
    step1Title: '選擇你的 CLI',
    step1Desc: '每個新 terminal 要用哪個指令？選符合你後端 model 的 CLI，兩者可並存。',
    cliClaudeDesc: 'Claude Code CLI',
    cliCodexDesc: 'OpenAI Codex CLI',
    customLabel: '或輸入你自己的：',
    useThis: '使用這個',
    step2Title: 'MCP — 把 CLI 接上 Koolo Deck',
    back: '← 上一步',
    reregister: '重新註冊',
    continue: '繼續 →',
    step3Title: '一切就緒',
    step3Desc: '接下來可以試試：',
    step3Items: [
      '在 agent 側欄點 <b>+</b> 開 terminal，再按 <b>Start</b> 啟動 CLI。',
      '打開 <b>Manage Roles</b> 建一個 <i>manager</i> role 來派工給 worker。預設模板（Frontend、Backend、Security…）一鍵即用。',
      '勾任何卡片的 ☑ 加入 tile grid；在側欄拖曳卡片排序。<b>Shift+Cmd+Enter</b> 放大聚焦的 pane。',
      '需要查看 agent 記憶時，打開 <b>Settings → Memory</b>。',
    ],
    start: '開始使用 Koolo Deck',
  },
  featureGuide: {
    title: 'Koolo Deck 功能',
    cta: '開始使用 →',
    intro: { title: '多 Agent 終端工作區', desc: 'Koolo Deck 同時運行多個 AI agent，共享記憶、互傳訊息、協調任務。' },
    multiAgent: { name: '多 Agent', desc: '同一工作區同時跑 Claude、Codex 或 OpenCode。Agent 間共享記憶、互傳訊息、協調任務，例如 manager agent 拆工作後派給多個 worker agent 並行處理。' },
    browser: { name: '瀏覽器', desc: 'Chrome companion extension 讓 agent 操作你正在看的頁面：inspect React props/hooks、mock API 回應、截圖，或在元素上畫框直接定位到源碼 file:line 來改。' },
    plans: { name: '計畫 & 議題版', desc: '多步驟計畫讓 manager 拆工作、派 worker、追蹤進度，每步驟可跑 verify hook 如 npm test。議題版把模糊決策推給你簽核，agent 才動手。' },
    step2: { title: '建立你的第一個 agent', desc: '點下方新增角色。選模板、填資料、啟動你的第一個 AI agent。', addRole: '+ 新增角色' },
  },
  tooltip: {
    forceRepaint: '強制重繪（修黑屏）',
    reloadWindow: '重新整理視窗版面',
    switchMode: '切換 Lite/Pro 模式',
    collapseSidebar: '收合側欄',
    detachPane: '把這個 pane 分離到獨立視窗',
    showSidebar: '隱藏／顯示側欄',
    paneDetachedHint: '已分離到另一個視窗 — 關掉那個視窗即可收回。',
    newTerminal: '新 terminal',
    more: '更多',
    settings: '設定',
    manageRoles: '管理 agent roles',
    browseMemory: '瀏覽 agent 記憶檔',
    dailyDigest: '每日摘要（今日團隊動態）',
    watchOffice: '看 agent 在辦公室',
    sendFeedback: '回報問題 / 送 feedback',
    chatMode: 'Chat 模式（隱藏 terminal，專注訊息）',
    layoutConfig: '版面設定',
    showCrewPanel: '顯示 crew 面板',
    collapseExpand: '收合 / 展開 (Cmd+\\)',
    switchLayout: '切換版面',
    isolatedTeam: '隔離 — peers 只看到這個 team',
    closeTerminal: '關閉 terminal',
    dragResize: '拖曳調整大小',
    reload: '重新載入',
    timeWindow: '時間範圍',
    send: '傳送',
    up: '上',
    down: '下',
    enter: 'Enter',
    yes: '是',
    no: '否',
    backToSettings: '返回設定',
    exportRoles: '匯出所有 role 為 JSON',
    importRoles: '從 JSON 匯入 role',
    createTeam: '建立新 team',
    teamEmptyHint: '拖曳 role 到此加入 team',
    newRoleQuick: '快速建立新 role（僅名稱 + cwd）',
    pickFolder: '選擇資料夾…',
    close: '關閉',
    annotate: '螢幕監控 — 選取區塊讓 agent 監看',
  },
  sidebar: {
    workbenchTeam: "Agent 團隊",
    workbenchTitle: "終端工作台",
    workbenchOverview: "總覽",
    workbenchGrid: "格線",
    workbenchNew: "新終端",
    workbenchSearch: "快速搜尋",
    workbenchWorking: "工作中",
    workbenchWaiting: "等待中",
    workbenchIdle: "閒置",
    workbenchError: "錯誤",
    workbenchOffline: "離線",
    workbenchNoOutput: "尚無終端輸出",
    workbenchFind: "尋找",
    plans: '計畫',
    activity: '活動',
    messages: '訊息',
    roles: '角色',
    memory: '記憶',
    digest: '摘要',
    office: '辦公室',
    export: '匯出',
    import: '匯入',
    newTeam: '新增',
    newRole: '新增 role…',
    topicBoard: '議題版',
  },
  pane: {
    advanced: {
      commandsTitle: '指令',
      workerCmdLabel: 'Worker 預設指令',
      workerCmdPlaceholder: '留空則繼承自 Terminal Command',
      workerCmdHint: 'manager 透過 <code>spawn_adhoc_worker</code> 生成的臨時 worker 會使用此指令，除非 manager 帶了 <code>startCommand</code>。',
      contextPollingLabel: 'Context 輪詢',
      contextPollingToggle: '啟用 context % 輪詢（每 10 秒讀取 Claude transcript）',
      contextPollingHint: '若你有很多 terminal 且注意到 CPU 用量偏高，取消勾選。已安裝 <strong>crew-statusline</strong> 的 terminal 無論如何都不會被輪詢。',
    },
    appearance: {
      themeTitle: '主題',
      themeHint: '切換深色與淺色配色。儲存於本機；下次啟動時套用。大部分 UI 使用 design tokens 所以會自動跟隨主題 — 少數裝飾性表面（office view、message-fly 動畫）暫時保留自己的顏色。',
      darkLabel: '深色',
      lightLabel: '淺色',
    },
    claudeHooks: {
      title: 'Claude Code Hooks',
      installBtn: '安裝',
      installingBtn: '安裝中…',
      uninstallBtn: '解除安裝',
      uninstallingBtn: '解除安裝中…',
      loadingHint: '載入中…',
      installedHint: 'Hook 已安裝。將 Claude Code 的 Stop 事件橋接進 Koolo Deck，讓 agent grid 知道一個 turn 何時真正結束（而非從 PTY 靜默推論閒置）。同時在設定後轉發閒置警報到 Telegram。',
      partialHint: '部分安裝 — 點擊安裝來修復（會覆寫先前相同 hook 的安裝）。',
      notInstalledHint: '將 Claude Code 的 Stop 事件橋接進 Koolo Deck，讓 agent grid 知道一個 turn 何時真正結束（而非從 PTY 靜默推論閒置）。同時在設定後轉發閒置警報到 Telegram。點擊安裝將 hook 寫入 ~/.claude/settings.json。',
    },
    codexHooks: {
      title: 'Codex Hooks',
      installBtn: '安裝',
      installingBtn: '安裝中…',
      uninstallBtn: '解除安裝',
      uninstallingBtn: '解除安裝中…',
      loadingHint: '載入中…',
      codexNotInstalledHint: '未偵測到 Codex CLI。請先安裝 Codex CLI，再重新載入。',
      activeHint: '✓ Codex hooks 已啟用。Stop、SessionStart 和 PermissionRequest 事件已橋接進 Koolo Deck。',
      partialHint: '⚠ 部分安裝 — 點擊安裝來修復（會覆寫先前相同 hook 的安裝）。',
      notInstalledHint: 'ⓘ 尚未安裝。點擊安裝將 Codex CLI hooks 橋接進 Koolo Deck。',
      mainHint: '將 Codex CLI 的 Stop、SessionStart 和 PermissionRequest 事件橋接進 Koolo Deck，讓 agent grid 追蹤 turn 結束與 permission 提示。安裝後首次啟動 Codex 時，請開啟 Codex 並執行 <code>/hooks</code> 來核准 crew-deck hooks（信任閘道）。',
    },
    extension: {
      title: '瀏覽器擴充',
      showInFinderBtn: '在 Finder 中顯示 →',
      hintIntro: 'Koolo Deck 隨附 Chrome 擴充，讓你把網頁問題送進 app。<br><br>',
      installLabel: '<b>安裝：</b>',
      installSteps: [
        '複製擴充路徑 — 點擊下方框（或用上方的 <b>在 Finder 中顯示</b>）',
        '在 Chrome 開啟 <code>chrome://extensions</code>',
        '開啟右上角的 <b>開發者模式</b>',
        '點擊 <b>載入未封裝擴充</b>',
        '在檔案選擇器中按 <kbd>⇧ ⌘ G</kbd> → 貼上路徑 → <kbd>Enter</kbd> → 點擊 <b>選擇</b>',
      ],
      copyToFolderBtn: '複製到資料夾…',
      resetToBundledBtn: '重設為內建',
      pathBoxTitle: '點擊複製',
      pathHint: '預設路徑在 <code>.app</code> bundle 內 — 重新安裝時會移動。<b>複製到資料夾</b> 將擴充複製到你選的穩定位置（例如 <code>~/Documents</code>），Koolo Deck 每次啟動都會重新同步，更新自動傳播（需在 <code>chrome://extensions</code> 重新載入）。',
      afterInstallHint: '安裝後，釘選 Koolo Deck 圖示並在任何網頁點擊它來開啟浮動 companion 面板。',
      updateHint: '<b>Koolo Deck 更新後：</b>回到 <code>chrome://extensions</code> 並點擊 Koolo Deck 卡片上的 🔄 重新載入圖示，讓新的擴充生效。',
    },
    general: {
      quickStartTitle: '快速開始',
      terminalCmdLabel: 'Terminal 指令',
      terminalCmdPlaceholder: '例如 claude, codex, claude',
      terminalCmdHint: 'Koolo Deck 在每個新 terminal 執行的 CLI。<code>claude</code> 啟動 Claude Code；用 <code>codex</code> 啟動 Codex CLI。',
      projectRootLabel: '預設工作目錄',
      projectRootPlaceholder: '~（家目錄）',
      pickRootTitle: '選擇資料夾…',
      projectRootHint: '新 terminal 開啟的位置。點擊 📁 瀏覽。留空則使用家目錄。Role 專屬 cwd 仍會覆寫此設定。',
      onboardingLabel: 'Onboarding',
      showWelcomeBtn: '顯示歡迎導覽',
      onboardingHint: '重新開啟首次啟動的 3 步導覽（選 CLI → MCP 註冊 → 完成）。方便測試全新安裝流程。',
      agentRolesTitle: 'Agent Roles',
      manageBtn: '管理 →',
      agentRolesHint: '側欄中預設的 role 卡片（manager、worker…）。每個 role 可以有自己的工作目錄、system prompt 和啟動指令。',
      helpTitle: '說明',
      showOnboardingBtn: '顯示 onboarding →',
      helpHint: '重跑歡迎檢查清單 — 重新安裝後或覺得哪裡怪怪的時很有用。',
    },
    mcp: {
      title: 'MCP Servers',
      hint: 'MCP（Model Context Protocol）— 你的 agent 可以從任何 Koolo Deck terminal 呼叫的第三方工具 server。內建的 crew MCP server 會自動註冊；此面板列出 <code>~/.claude.json</code>、<code>~/.config/opencode/opencode.jsonc</code> 和 <code>~/.codex/config.toml</code> 中的 server。可切換、編輯設定或刪除。透過 agent 或直接編輯這些檔案來安裝新的。修改後請重啟 agent。',
      loadingHint: '載入中…',
      emptyHint: '尚未安裝 MCP server。',
      savingBtn: '儲存中…',
      saveBtn: '儲存',
      cancelBtn: '取消',
      enabledLabel: '啟用',
      editBtn: '編輯',
      deleteBtn: '刪除',
    },
    memoryScan: {
      title: '額外 Memory 掃描資料夾',
      emptyHint: '無 — 使用預設工作目錄 + 任何 role cwd。',
      inputPlaceholder: '/Users/you/some-project',
      pickBtnTitle: '選擇資料夾…',
      addBtn: '新增',
      hint: '掃描 memory 時要額外包含的專案資料夾。當你跨 <code>crew</code>、<code>mono</code> 等多個專案工作但不想切換預設工作目錄時很有用。',
    },
    models: {
      claudeTitle: 'Claude models',
      syncClaudeBtnTitle: '執行 `claude` 並用其 model 選單取代此清單',
      syncBtn: '同步模型',
      configuredLabel: '已設定的 model ID',
      removeBtnTitle: '移除',
      claudeInputPlaceholder: '例如 bedrock-claude-4-6-sonnet',
      addBtn: '新增',
      claudeHint: '可用於側欄 model 切換器和 agent 的 <code>switch_model</code> MCP 工具。供使用 <code>claude</code> startCommand 的 role 使用。',
      opencodeTitle: 'OpenCode models',
      syncOpencodeBtnTitle: '執行 `opencode` 並用其 model 選單取代此清單',
      opencodeInputPlaceholder: '例如 GLM-5.2',
      opencodeHint: '供使用 <code>opencode</code> startCommand 的 role 使用。傳入純 model id（例如 <code>GLM-5.2</code>）— 不需 provider 前綴。',
    },
    notifications: {
      soundTitle: '音效',
      soundToggle: '當 agent 呼叫 <code>notify_user</code> 時播放短促的 Glass 叮聲',
      soundHint: '取消勾選進入靜音模式 — 你仍會收到 dock 跳動、視窗閃爍和 Telegram 推送（若有設定），只是沒有音效。僅限 macOS。',
    },
    opencodeBar: {
      title: 'Opencode Context Bar',
      installBtn: '安裝',
      installingBtn: '安裝中…',
      uninstallBtn: '解除安裝',
      uninstallingBtn: '解除安裝中…',
      loadingHint: '載入中…',
      activeHint: 'Opencode TUI 在每個 agent 底部顯示 🧠 NN%。重啟 opencode agent 以套用。',
      installHint: '將 context-bar plugin 安裝到 ~/.config/opencode/。啟用後 opencode TUI 會在每個 agent 底部顯示 🧠 NN% 指示器，讓你不用離開 opencode 就能看到 context 用量。安裝後請重啟 opencode agent。',
      notFoundHint: '找不到內建 plugin — 請重新建置 app。',
    },
    roles: {
      title: 'Agent Roles',
      manageBtn: '管理 →',
      hint: '側欄中預設的 role 卡片（manager、worker…）。每個 role 可以有自己的工作目錄、system prompt 和啟動指令。',
      rolesConfiguredLabel: '個 role 已設定：',
    },
    statusline: {
      title: 'Claude Code Statusline',
      installBtn: '安裝',
      installingBtn: '安裝中…',
      uninstallBtn: '解除安裝',
      uninstallingBtn: '解除安裝中…',
      loadingHint: '載入中…',
      activeHint: 'Koolo Deck statusline 已啟用 — 每張 agent 卡片會顯示來自 Claude 輸出的 context %。',
      customHint: (cmd) => `你有一個自訂 statusline（${cmd}…）。安裝來加入 Crew 的 context 標記 — 你現有的 statusline 會被串接，視覺保持不變。`,
      notInstalledHint: '未偵測到 Claude statusline。安裝 Koolo Deck 的精簡 statusline，讓 Claude Code 在每個 turn 回報 context % — 側欄 agent 卡片讀取後顯示進度條。與 Opencode Context Bar（為 opencode agent 做同樣的事）不同。',
    },
    system: {
      updateTitle: '↻ 更新',
      downloadedTitle: (v) => `✓ 已下載 v${v}`,
      restartNowBtn: '立即重啟',
      downloadedHint: '更新就緒。點擊 <strong>立即重啟</strong> 來替換 app 並重新啟動。所有執行中的 agent 會被終止；session 在下次啟動時恢復。',
      failedTitle: '✗ 更新失敗',
      dismissBtn: '關閉',
      updatesTitle: '更新',
      checkingBtn: '檢查中…',
      checkNowBtn: '立即檢查',
      downloadBtn: '下載',
      currentLabel: '目前：',
      latestLabel: '最新：',
      updateAvailableLabel: '↑ 有更新',
      upToDateLabel: '✓ 已是最新',
      autoDownloadingLabel: '自動下載中…',
      downloadedReadyLabel: (v) => `v${v} 已下載就緒。`,
      autoDownloadHint: '偵測到新版本時會在背景下載。',
      checkingLatestLabel: '檢查最新版本中…',
      downloadingLabel: '下載中…',
      installingLabel: '安裝中…',
      restartingLabel: '重啟中…',
      failedLabel: '失敗',
      prereqTitle: '⚠ 先決條件',
      openingBtn: '開啟中…',
      installXcodeBtn: '安裝 Xcode CLI Tools',
      xcodeNotFoundHint: '找不到 Xcode Command Line Tools。Agent CLI（Claude、Codex、opencode）內部使用 <code>git</code> — 沒有這些工具 macOS 會顯示 <code>xcode-select: note: No developer tools were found</code>。點擊安裝來開啟 macOS 系統對話框。',
      gitStubHint: '<code>git</code> 解析到 <code>/usr/bin/git</code>（Apple stub）— Xcode CLI tools 已安裝但 <code>git</code> 仍是 stub。重啟 Koolo Deck（app 在安裝完成前繼承了舊的 PATH）。若仍無法使用，在 Terminal 執行 <code>xcode-select --install</code> 並重開機。',
      gitNotFoundHint: 'PATH 中找不到 <code>git</code>。透過 <code>xcode-select --install</code> 或 <code>brew install git</code> 安裝。',
      memoryTitle: '記憶',
      viewBtn: '檢視 →',
      memoryHint: '瀏覽和編輯 agent 在你的專案中 <code>remember()</code> 的內容 — 每個 role 一個 <code>.claude/memory/&lt;role&gt;.md</code>，加上 <code>shared.md</code>。在這裡清理過時項目以保持 context 精簡。',
      diagnosticsTitle: '診斷',
      openBtn: '開啟 ▾',
      diagnosticsHint: '檢查 pty-server 是否在 port 18316 上執行、MCP 是否已註冊到 Claude Code &amp; Codex，以及 troubleshoot terminal 無法連線的問題。',
      refreshBtn: '↻ 重新整理',
      refreshBtnTitle: '重新收集',
      copyJsonBtn: '複製 JSON',
      copyJsonBtnTitle: '複製 JSON 到剪貼簿',
      reregMcpBtn: '重新註冊 MCP',
    },
    telegram: {
      remoteLabel: '允許遠端指令',
      remoteHint: '僅限私人聊天室本人。指令：/help、/peers（/p、/status）、/list、/send（或 @角色 / to 角色）、/s（截圖）、/d（即時監控）、/check、/press、/explain、/cancel、/model、/restart、/sticky、/plans、/retro。先在本機啟動 Agent；請勿與其他服務共用此 Bot。',
      title: 'Telegram',
      enabledLabel: '啟用',
      hint: '透過 Telegram bot 在手機接收 agent 的 <code>notify_user</code> 事件。設定流程：在 Telegram 中傳訊給 <code>@BotFather</code> → 建立新 bot → 將 bot token 貼到下方 → 從 Telegram 傳訊給你的 bot → 點擊 <b>自動偵測</b> 填入 chat id。儲存在本機 <code>~/.koolo-deck/state.json</code>。',
      botTokenLabel: 'Bot Token',
      botTokenSavedPlaceholder: '（已儲存 — 留空遮罩以保留）',
      botTokenPlaceholder: '12345:AAH-xxxxxxxx（來自 @BotFather）',
      botTokenHint: '貼上一次即可；儲存在本機 <code>~/.koolo-deck/state.json</code>。重新開啟時顯示為遮罩（<code>••••</code>）— 編輯會取代，留遮罩則保留已存值。',
      chatIdLabel: 'Chat ID',
      chatIdPlaceholder: '數字 id，例如 719328994',
      autoDetectBtnTitle: '挑選最近傳訊給你 bot 的人的 chat id',
      autoDetectBtn: '自動偵測',
      chatIdHint: '若為空：先從 Telegram 傳訊給你的 bot，再點擊 <b>自動偵測</b>。',
      saveBtn: '儲存',
      testBtn: '發送測試 ping',
    },
    workflows: {
      title: 'Workflow 模板',
      hint: '<code>~/.koolo-deck/workflows/</code> 下的 Markdown 檔案。供 <strong>+ New Plan</strong> 模態的 Workflow 選擇器使用 — 選中的模板會被內嵌到 plan 的 Context。',
    },
    workspaceIO: {
      title: 'Workspace',
      hint: '<strong>匯出</strong> — 將所有 workspace 設定打包成單一 JSON 下載。包含：<ul style="margin:6px 0 6px 18px; line-height:1.6"><li>Agent role 設定（cwd、system context、model、start command、avatar）</li><li>側欄版面（role 排序、group、team）</li><li>Header profile（terminal 指令、project root）</li><li>所有 app 設定（context poller、worker cmd、workflow、MCP server）</li></ul> <strong>匯入</strong> — 選擇 JSON 檔 → 確認 → 覆寫 chrome.storage.local。重新載入 app 以套用。<br><br><strong>不包含</strong>：memory 檔案（<code>~/.claude/memory/</code> 是 per-project，非 workspace 層級）。<br><br>使用情境：遷移設定到新機器免重新設定、commit JSON 做版本控制、跨 team 共享設定。',
      exportBtn: '匯出 workspace',
      importBtn: '匯入 workspace…',
    },
  },
  myPages: {
    sectionLabel: 'My Pages',
    introParagraph: 'My Pages 讓你把 shell 輸出、exec 指令、iframe URL 或本地 HTML 釘到側欄。',
    createFolderHint: '在 <code>~/.config/crew-deck/user-pages/&lt;slug&gt;/config.json</code> 建立資料夾',
    gotIt: '知道了',
    howToAdd: '如何新增頁面',
    deletePage: '刪除頁面',
    emptyState: '尚未設定頁面 — 點擊 ? 來新增',
    killAndRerun: '終止並重跑',
    back: '返回',
    helpTitleConfig: 'My Pages 設定格式',
    helpTitleEmpty: '尚無頁面',
    helpTypesLabel: '類型',
    helpTypeExec: '一次性指令。',
    helpTypeShell: '長時間執行（tail -f、watcher）。僅 app 內。',
    helpTypeIframe: '嵌入遠端 URL。',
    helpTypeHtml: '嵌入本地 HTML 檔。',
    helpExampleLabel: '範例（exec）',
    helpFieldsLabel: '欄位',
  },
  liveVoice: {
    title: 'Live',
    phaseIdle: '待命',
    phaseConnecting: '連線中…',
    phaseListening: '聽你說話',
    phaseSpeaking: 'AI 回覆中',
    phaseDraining: '收尾中',
    phaseCooldown: '等待中',
    settings: '設定',
    mute: '靜音',
    unmute: '取消靜音',
    interrupt: '打斷',
    regionShot: '框選截圖',
    latestShot: '最新畫面',
    aiMute: 'AI 靜音',
    aiUnmute: '恢復語音',
    typeMode: '打字模式',
    typeModeOn: '打字中',
    bargeIn: '可打斷',
    bargeInHint: '啟用時，AI 說話中麥克風保持開啟，可直接開口打斷',
    startCall: '開始通話',
    endCall: '結束通話',
    apiKey: 'Gemini API Key',
    voice: '音色',
    model: '模型',
    style: '風格',
    styleConcise: '簡潔',
    styleNormal: '正常',
    styleDetailed: '詳細',
    save: '儲存',
    preview: '試聽',
    emptyHint: '點 📞 開始通話，說出「叫 [角色] 做 [任務]」即可派工',
    connected: '連線完成，可以開始說話',
    callEnded: '通話結束',
    callTimeout: '通話已達 15 分鐘上限',
    pendingConfirm: '待確認',
    sent: '已送出',
    cancelled: '已取消',
  },
  plans: {
    panelTitle: 'Plans',
    newPlan: '+ New Plan',
    newPlanTitle: '建立 plan 並指派給 role — 開啟表單，一鍵派發',
    toggleDeletedTitle: '切換顯示已刪除的 plan（預設隱藏）',
    showDeleted: '顯示已刪除',
    hideDeleted: '隱藏已刪除',
    clear: '清除',
    clearTitle: '隱藏所有已完成 / 失敗 / 中止的 plan（軟刪除 — 可還原）',
    emptyState: '尚無 plan。當 agent 呼叫 plan() 時，樹狀結構會出現在這裡。',
    clickToExpand: '點擊展開',
    clickToCollapse: '點擊收合',
    viewOriginalTitle: '檢視原始 plan 規格（唯讀）',
    restoreTitle: '還原此 plan',
    purgeTitle: '永久清除（無法復原）',
    hideTitle: '隱藏此 plan（檔案仍在磁碟 — 切換「顯示已刪除」來還原）',
    doneCount: '完成',
    expected: '預期參與：',
    approveDispatch: '✓ 核准並派發',
    edit: '✏ 編輯',
    discard: '✖ 捨棄',
    abort: '✖ 中止',
    markDoneTitle: '強制將此步驟標為完成（用於 worker 完成但忘記 report_done 時）',
    markDone: '✓ 標為完成',
    dependsOn: '依賴於',
    appendedBy: '附加者',
    unknown: '未知',
    dispatchSummaryTitle: 'Dispatcher 的交接摘要',
    replySummaryTitle: 'Worker 的 report_done 摘要',
    appendedMidFlowTitle: '中途新增於',
    viewModalTitle: 'Plan — 原始規格',
    readOnlyBanner: (status) => `🔒 唯讀 — plan 狀態為 ${status}。中途編輯不會傳達到已派發的 worker。`,
    ownerLabel: '擁有者',
    createdLabel: '建立時間',
    approvedLabel: '核准時間',
    statusLabelField: '狀態',
    userDescription: '使用者描述',
    workflowSelections: 'Workflow 選擇',
    stepsCount: (n) => `步驟 (${n})`,
    appendedTag: '已附加',
    dependsOnLabel: '依賴於：',
    close: '關閉',
    statusLabels: {
      pending: '待處理',
      dispatched: '已派發',
      running: '執行中',
      done: '完成',
      failed: '失敗',
      skipped: '已跳過',
      approved: '已核准',
      executing: '執行中',
      completed: '已完成',
      aborted: '已中止',
      deleted: '已刪除',
    },
  },
  msglog: {
    title: '訊息',
    showingSubstantive: '顯示有內容的',
    showingAll: '顯示全部',
    showAcksTitle: '點擊也顯示短回覆（≤20 字）',
    hideAcksTitle: '點擊隱藏短回覆',
    clearViewTitle: '清除目前檢視（磁碟上的 log 檔不受影響）',
    emptyNoMessages: '尚無訊息 — agent 間的 send_message 事件會出現在這裡。',
    emptyFiltered: '沒有訊息符合目前的篩選條件。',
    searchPlaceholder: '搜尋訊息…',
    clearConfirm: '清除訊息？\n\nOK       — 清除記憶體及磁碟上的 log 檔\nCancel   — 保持不變',
    filterByTeamTitle: '依 team 篩選',
    clearFilterTitle: '清除篩選',
    typeAll: '全部',
    typeReply: '回覆',
    typeHandoff: '交接',
    typeBroadcast: '廣播',
    filterByTypeTitle: (type) => `依 ${type} 訊息篩選`,
    copy: '複製',
    copied: '✓',
    broadcastLabel: '* 廣播',
    jumpToParentTitle: (id) => `跳到父訊息 #${id}`,
    peekTitle: (role) => `偷看 ${role}`,
    expand: '展開',
    collapse: '收合',
    openFullContent: '📎 開啟完整內容',
  },
  tokenChip: {
    budgetTitle: 'Token budget',
    needVerify: '需驗證',
    notVerifiedTitle: '未驗證 — 點擊開始驗證',
    unavailableTitle: (err) => `Token budget 無法使用：${err}`,
    notConfiguredTitle: 'Token budget 未設定',
    budgetDetail: (spend, max, pct) => `已用 $${spend} / $${max}（${pct}%）`,
    resetsAt: (time) => `重置時間 ${time}`,
    cycle: (duration) => `${duration} 週期`,
    budgetUnavailable: 'budget 無法使用',
    percentUsed: (pct) => `已用 ${pct}%`,
    percentResets: (pct, reset) => `${pct}% · 重置 ${reset}`,
    modalTitle: 'Token 用量',
    cacheHitRate: 'Cache 命中率',
    assistantMessages: 'Assistant 訊息數',
    noTerminals: '此範圍內沒有 token 用量的 terminal。',
    modelsInUse: '使用中的 model：',
    rangeToday: '今天',
    rangeWeek: '過去 7 天',
    rangeMonth: '過去 30 天',
    rangeAll: '所有 session',
    loadingHint: '載入中…',
    reloadTitle: '重新載入',
    totalTokensLabel: (range) => `${range} · 總 token`,
    generatedStamp: (time) => `產生於 ${time} · token 量來自 transcript（非計費）`,
  },
  workflows: {
    newButton: '+ 新增',
    loadDefaults: '載入預設…',
    emptyState: '從左側選擇 workflow，或建立一個新的。',
    saveButton: '儲存',
    deleteButton: '刪除',
    newIdPlaceholder: 'new-workflow-id',
    listEmptyState: '尚無 workflow — 在下方建立一個。',
    editorPlaceholder: '# Workflow 標題\n\n`Scope: 一行描述此 workflow 涵蓋的層級`\n\n...',
  },
  consensus: {
    panelTitle: '議題版',
    emptyState: '等 agent 出選項…',
    recommended: '推薦',
    viewDemo: '示意',
    select: '選這個',
    rebut: '反駁',
    rebutPlaceholder: '你的反駁 / 不同意見…',
    ask: '追問',
    askPlaceholder: '你的追問…',
    send: '送出',
    cancel: '取消',
    agent: 'AGENT',
    you: '你',
    reached: '全部定案 — 共識達成',
    reset: '清除',
    demoTitle: '示意預覽',
    decisions: '個決定',
    clear: '清除此題',
    requestDemo: '要示意',
    submitSelection: '送出選擇',
    check: 'Check',
  },
  proposeTopic: {
    buttonLabel: '＋ 議題',
    placeholder: '向目前 agent 提一個議題…',
    submit: '送出',
    waiting: '等 agent 出選項…',
  },
  presets: {
    menuHeader: '快捷 Presets',
    fabTitle: '快捷 Presets',
    spawnWorker: { label: '建立新角色', prompt: '幫我建立新角色，用 mcp__crew__spawn_worker，roleName：<新名>, cwd：<路徑>' },
    showCard: { label: '用卡片說明', prompt: '把你剛才的回答用卡片好好跟我說明（mcp__crew__show_card，用 markdown）：先講結論，再講原因和細節，需要時畫流程圖或比較表。' },
    topicBoard: { label: '建立新議題', prompt: '幫我開一個新議題，用 mcp__crew__topic_board_push，問題：' },
    plan: { label: '建立計畫', prompt: '幫我建一個計畫，用 mcp__crew__plan，目標：，步驟：' },
    paneTitle: 'Presets',
    paneHint: '快捷 prompt 面板。點右下角 💭 icon 選 preset → 句子塞進 terminal → 改參數 → Enter。Default presets 展示 crew MCP 功能，不可刪除。可新增自訂 presets。',
    builtinSection: '內建',
    customSection: '自訂',
    builtinBadge: '內建',
    addBtn: '+ 新增 Preset',
    editBtn: '編輯',
    deleteBtn: '刪除',
    editTitle: '編輯 Preset',
    addTitle: '新增 Preset',
    fieldLabel: '名稱',
    fieldIcon: 'Icon（emoji）',
    fieldPrompt: 'Prompt 句子',
    cancelBtn: '取消',
    saveBtn: '儲存',
  },
  annotate: {
    permissionTitle: '需要螢幕錄製權限',
    permissionMsg: 'Koolo Deck 需要螢幕錄製權限才能擷取螢幕。點下方按鈕開啟系統設定，在「隱私權與安全性 → 螢幕錄製」啟用 Koolo Deck，再重開 app。',
    permissionBtn: '開啟系統設定',
    monitorFabLabel: '擷取監控區域並詢問 agent',
    monitorPrompt: '請用 `crew_capture_region` 擷取',
  },
};
const vn: Strings = {
  help: {
    sectionTitle: (s) => s === 'quickStart' ? 'Bắt đầu trong 30 giây'
      : s === 'features' ? 'Tính năng chính'
      : 'Xử lý sự cố',
    quickStart: [
      '`+` ở sidebar → chọn role → **Start** — khởi tạo agent (mặc định Claude Code)',
      'Gõ trực tiếp trong terminal — đó chính là cuộc trò chuyện',
      '`Cmd+K` — chuyển role (mới dùng nhiều hiện lên đầu)',
      '`handoff(to, summary)` — manager giao việc cho worker; worker gọi `report_done` khi xong',
    ],
    features: [
      { label: 'Memory', desc: 'Kiến thức tồn tại qua các session.<br>`remember()` ghi, `recall()` đọc — bốn scope: role / shared / crew-role / crew-shared.<br>vd: lưu "BE trả A không trả B" làm gotcha; agent sau tự đọc, không cần giải thích lại.' },
      { label: 'Plans', desc: 'Manager chia việc thành bước, giao cho nhiều worker, theo dõi tiến độ.<br>Mỗi bước có thể gắn `verify` hook chạy `npm test` để chặn tự báo cáo sai.<br>vd: một migration 5 bước chia 3 worker song song — nhìn một cái biết ai kẹt.' },
      { label: 'Cmd+K palette', desc: 'Chuyển role hoặc gửi tin nhanh.<br>Cmd+K mở, gõ lọc role / tag / cwd; Send mode dùng `to <role> <msg>` không chuyển focus.<br>vd: hỏi worker-B tiến độ khi đang theo dõi worker-A, không cần chuyển qua.' },
      { label: 'switch_model', desc: 'Đổi model giữa session mà không mất lịch sử trò chuyện.<br>Dùng bộ chuyển sidebar, hoặc `switch_model` của agent.<br>vd: khám phá bằng Sonnet tiết kiệm, đổi sang Opus khi hoàn tất cho chính xác.' },
      { label: 'Chrome Extension', desc: 'Cho agent điều khiển trình duyệt, xem/sửa trang bạn đang mở.<br>`inspect_react` đọc props/hooks, `mock_api` chặn fetch, vẽ khung lấy `file:line`.<br>vd: nói "nút này nhỏ quá", vẽ khung, agent sửa luôn ở mã nguồn.' },
    ],
  },
  settings: {
    langLabel: 'Ngôn ngữ',
    langAuto: 'Theo hệ thống',
    langEn: 'English',
    langZhTW: '繁體中文',
    langZhCN: '简体中文',
    langVn: 'Tiếng Việt',
    title: 'Cài đặt',
    backLabel: 'Quay lại',
    searchPlaceholder: 'Tìm kiếm cài đặt…',
    navGroups: {
      appearance: 'Giao diện',
      agents: 'Agents',
      integrations: 'Tích hợp',
      advanced: 'Nâng cao',
    },
    navItems: {
      appearance: 'Chủ đề',
      general: 'Chung',
      roles: 'Roles',
      models: 'Models',
      workflows: 'Workflows',
      integrations: 'Tiện ích trình duyệt',
      mcpServers: 'MCP Servers',
      notifications: 'Thông báo',
      advanced: 'Lệnh',
      hooks: 'Hooks',
      system: 'Hệ thống',
      workspaceIO: 'Workspace I/O',
      help: 'Trợ giúp',
    },
    paneMeta: {
      'appearance':     { title: 'Chủ đề', sub: 'Tùy chọn giao diện' },
      'general':        { title: 'Chung', sub: 'Bắt đầu nhanh, hành vi agent, onboarding' },
      'roles':          { title: 'Roles', sub: 'Thẻ agent role đã cấu hình sẵn' },
      'models':         { title: 'Models', sub: 'Danh sách model Claude và OpenCode' },
      'workflows':      { title: 'Workflows', sub: 'Mẫu workflow để tạo plan' },
      'integrations':   { title: 'Tiện ích trình duyệt', sub: 'Tiện ích companion Chrome' },
      'mcp-servers':    { title: 'MCP Servers', sub: 'Đăng ký server Model Context Protocol' },
      'notifications':  { title: 'Thông báo', sub: 'Âm thanh và gửi qua Telegram' },
      'advanced':       { title: 'Lệnh', sub: 'Mặc định worker, context bar, statusline' },
      'hooks':          { title: 'Hooks', sub: 'Cầu nối hook Claude Code và Codex CLI' },
      'system':         { title: 'Hệ thống', sub: 'Cập nhật, bộ nhớ, chẩn đoán' },
      'workspace-io':   { title: 'Workspace I/O', sub: 'Xuất và nhập cài đặt workspace' },
      'help':           { title: 'Trợ giúp', sub: 'Hướng dẫn tính năng / 功能手冊' },
    },
  },
  welcome: {
    title: 'Chào mừng đến với Koolo Deck',
    skipTitle: 'Bỏ qua — bạn có thể mở lại từ Settings',
    skipLabel: 'Bỏ qua',
    step1Title: 'Chọn CLI của bạn',
    step1Desc: 'Lệnh nào sẽ mở trong mỗi terminal mới? Chọn CLI phù hợp với model backend của bạn. Cả hai chạy song song.',
    cliClaudeDesc: 'Claude Code CLI',
    cliCodexDesc: 'OpenAI Codex CLI',
    customLabel: 'Hoặc nhập của riêng bạn:',
    useThis: 'Dùng cái này',
    step2Title: 'MCP — kết nối CLI với Koolo Deck',
    back: '← Quay lại',
    reregister: 'Đăng ký lại',
    continue: 'Tiếp tục →',
    step3Title: 'Mọi thứ đã sẵn sàng',
    step3Desc: 'Vài việc để thử tiếp theo:',
    step3Items: [
      'Nhấn <b>+</b> trong sidebar agent để mở terminal, rồi <b>Start</b> để khởi chạy CLI.',
      'Mở <b>Manage Roles</b> để tạo role <i>manager</i> giao việc cho worker. Mẫu sẵn (Frontend, Backend, Security, Growth, …) chỉ một click.',
      'Đánh dấu ☑ trên bất kỳ thẻ để thêm vào tile grid; kéo thẻ trong sidebar để sắp xếp. <b>Shift+Cmd+Enter</b> phóng to pane đang focus.',
      'Khi cần xem bộ nhớ agent, mở <b>Settings → Memory</b>.',
    ],
    start: 'Bắt đầu dùng Koolo Deck',
  },
  featureGuide: {
    title: 'Tính năng Koolo Deck',
    cta: 'Bắt đầu →',
    intro: { title: 'Workspace terminal đa agent', desc: 'Koolo Deck chạy nhiều AI agent song song. Chia sẻ bộ nhớ, nhắn tin qua agent, phối hợp nhiệm vụ.' },
    multiAgent: { name: 'Đa Agent', desc: 'Chạy Claude, Codex, hoặc OpenCode song song trong một workspace. Các agent chia sẻ bộ nhớ, nhắn tin cho nhau, phối hợp nhiệm vụ — vd manager agent chia việc rồi giao cho nhiều worker agent chạy song song.' },
    browser: { name: 'Trình duyệt', desc: 'Chrome companion extension cho agent điều khiển trang bạn đang xem: inspect props/hooks React, mock phản hồi API, chụp màn hình, hoặc vẽ khung trên phần tử để định vị thẳng về file:line nguồn mà sửa.' },
    plans: { name: 'Kế hoạch & Chủ đề', desc: 'Kế hoạch nhiều bước cho manager chia việc, giao worker, theo dõi tiến độ — mỗi bước có thể chạy verify hook như npm test. Bảng chủ đề đưa quyết định mơ hồ cho bạn duyệt trước khi agent hành động.' },
    step2: { title: 'Tạo agent đầu tiên', desc: 'Nhấn bên dưới để thêm role mới. Chọn template, điền thông tin, khởi động agent.', addRole: '+ Thêm role mới' },
  },
  tooltip: {
    forceRepaint: 'Vẽ lại (sửa lỗi đen màn hình)',
    reloadWindow: 'Làm mới bố cục cửa sổ',
    switchMode: 'Chuyển chế độ Lite/Pro',
    collapseSidebar: 'Thu gọn sidebar',
    detachPane: 'Tách pane này sang cửa sổ riêng',
    showSidebar: 'Ẩn / hiện sidebar',
    paneDetachedHint: 'Đã tách sang cửa sổ riêng — đóng cửa sổ đó để đưa về.',
    newTerminal: 'Terminal mới',
    more: 'Thêm',
    settings: 'Cài đặt',
    manageRoles: 'Quản lý agent roles',
    browseMemory: 'Duyệt file bộ nhớ agent',
    dailyDigest: 'Tóm tắt hàng ngày (hoạt động team hôm nay)',
    watchOffice: 'Xem agent trong văn phòng',
    sendFeedback: 'Gửi phản hồi / báo lỗi',
    chatMode: 'Chế độ chat (ẩn terminal, tập trung tin nhắn)',
    layoutConfig: 'Cấu hình bố cục',
    showCrewPanel: 'Hiển thị panel crew',
    collapseExpand: 'Thu gọn / mở rộng (Cmd+\\)',
    switchLayout: 'Chuyển bố cục',
    isolatedTeam: 'Cô lập — peers chỉ thấy team này',
    closeTerminal: 'Đóng terminal',
    dragResize: 'Kéo để đổi kích thước',
    reload: 'Tải lại',
    timeWindow: 'Khoảng thời gian',
    send: 'Gửi',
    up: 'Lên',
    down: 'Xuống',
    enter: 'Enter',
    yes: 'Có',
    no: 'Không',
    backToSettings: 'Quay lại Cài đặt',
    exportRoles: 'Xuất tất cả role ra JSON',
    importRoles: 'Nhập role từ JSON',
    createTeam: 'Tạo team mới',
    teamEmptyHint: 'Kéo role vào đây để thêm vào team',
    newRoleQuick: 'Tạo role mới nhanh (chỉ tên + cwd)',
    pickFolder: 'Chọn thư mục…',
    close: 'Đóng',
    annotate: 'Theo dõi màn hình — chọn vùng để agent theo dõi',
  },
  sidebar: {
    workbenchTeam: "Nhóm agent",
    workbenchTitle: "Bàn làm việc terminal",
    workbenchOverview: "Tổng quan",
    workbenchGrid: "Lưới",
    workbenchNew: "Terminal mới",
    workbenchSearch: "Tìm nhanh",
    workbenchWorking: "Đang làm việc",
    workbenchWaiting: "Đang chờ",
    workbenchIdle: "Rảnh",
    workbenchError: "Lỗi",
    workbenchOffline: "Ngoại tuyến",
    workbenchNoOutput: "Chưa có dữ liệu terminal",
    workbenchFind: "Tìm",
    plans: 'Kế hoạch',
    activity: 'Hoạt động',
    messages: 'Tin nhắn',
    roles: 'Vai trò',
    memory: 'Bộ nhớ',
    digest: 'Tóm tắt',
    office: 'Văn phòng',
    export: 'Xuất',
    import: 'Nhập',
    newTeam: 'Mới',
    newRole: 'Role mới…',
    topicBoard: 'Bảng chủ đề',
  },
  // vn: needs review
  pane: {
    advanced: {
      commandsTitle: 'Lệnh',
      workerCmdLabel: 'Lệnh mặc định Worker',
      workerCmdPlaceholder: 'để trống để kế thừa từ Terminal Command',
      workerCmdHint: 'Worker tạm thời được manager tạo qua <code>spawn_adhoc_worker</code> sẽ dùng lệnh này trừ khi manager truyền <code>startCommand</code>.',
      contextPollingLabel: 'Thăm dò Context',
      contextPollingToggle: 'Bật thăm dò context % (đọc transcript Claude mỗi 10 giây)',
      contextPollingHint: 'Bỏ chọn nếu bạn có nhiều terminal và thấy CPU tăng cao. Terminal đã cài <strong>crew-statusline</strong> sẽ không bị thăm dò bất kể.',
    },
    appearance: {
      themeTitle: 'Chủ đề',
      themeHint: 'Chuyển giữa giao diện tối và sáng. Lưu cục bộ; áp dụng khi khởi động lại. Hầu hết UI dùng design tokens nên tự theo chủ đề — một vài bề mặt trang trí (office view, animation message-fly) giữ màu riêng.',
      darkLabel: 'Tối',
      lightLabel: 'Sáng',
    },
    claudeHooks: {
      title: 'Claude Code Hooks',
      installBtn: 'Cài đặt',
      installingBtn: 'Đang cài…',
      uninstallBtn: 'Gỡ cài đặt',
      uninstallingBtn: 'Đang gỡ…',
      loadingHint: 'Đang tải…',
      installedHint: 'Hook đã cài. Chuyển Stop event của Claude Code vào Koolo Deck để agent grid biết khi một turn thực sự kết thúc (thay vì suy luận nhàn rỗi từ PTY im lặng). Cũng chuyển tiếp cảnh báo idle đến Telegram khi được cấu hình.',
      partialHint: 'Cài một phần — nhấn Cài đặt để sửa (ghi đè mọi lần cài trước của cùng hook).',
      notInstalledHint: 'Chuyển Stop event của Claude Code vào Koolo Deck để agent grid biết khi một turn thực sự kết thúc (thay vì suy luận nhàn rỗi từ PTY im lặng). Cũng chuyển tiếp cảnh báo idle đến Telegram khi được cấu hình. Nhấn Cài đặt để kết nối hook vào ~/.claude/settings.json.',
    },
    codexHooks: {
      title: 'Codex Hooks',
      installBtn: 'Cài đặt',
      installingBtn: 'Đang cài…',
      uninstallBtn: 'Gỡ cài đặt',
      uninstallingBtn: 'Đang gỡ…',
      loadingHint: 'Đang tải…',
      codexNotInstalledHint: 'Không phát hiện Codex CLI. Cài Codex CLI trước, rồi tải lại.',
      activeHint: '✓ Codex hooks đang hoạt động. Sự kiện Stop, SessionStart, và PermissionRequest đã chuyển vào Koolo Deck.',
      partialHint: '⚠ Cài một phần — nhấn Cài đặt để sửa (ghi đè mọi lần cài trước của cùng hook).',
      notInstalledHint: 'ⓘ Chưa cài. Nhấn Cài đặt để chuyển Codex CLI hooks vào Koolo Deck.',
      mainHint: 'Chuyển sự kiện Stop, SessionStart, và PermissionRequest của Codex CLI vào Koolo Deck để agent grid theo dõi kết thúc turn và prompt permission. Khi khởi động Codex lần đầu sau khi cài, mở Codex và chạy <code>/hooks</code> để duyệt crew-deck hooks (cổng tin cậy).',
    },
    extension: {
      title: 'Tiện ích trình duyệt',
      showInFinderBtn: 'Hiện trong Finder →',
      hintIntro: 'Koolo Deck kèm tiện ích Chrome cho phép bạn gửi câu hỏi trang web vào app.<br><br>',
      installLabel: '<b>Cài đặt:</b>',
      installSteps: [
        'Sao chép đường dẫn tiện ích — nhấn hộp bên dưới (hoặc dùng <b>Hiện trong Finder</b> ở trên)',
        'Mở <code>chrome://extensions</code> trong Chrome',
        'Bật <b>Chế độ nhà phát triển</b> (góc trên bên phải)',
        'Nhấn <b>Tải tiện ích đã giải nén</b>',
        'Trong hộp chọn tệp, nhấn <kbd>⇧ ⌘ G</kbd> → dán đường dẫn → <kbd>Enter</kbd> → nhấn <b>Chọn</b>',
      ],
      copyToFolderBtn: 'Sao chép vào thư mục…',
      resetToBundledBtn: 'Đặt lại về bản kèm',
      pathBoxTitle: 'Nhấn để sao chép',
      pathHint: 'Đường dẫn mặc định nằm trong bundle <code>.app</code> — di chuyển khi cài lại. <b>Sao chép vào thư mục</b> nhân tiện ích đến vị trí ổn định bạn chọn (vd <code>~/Documents</code>), Koolo Deck sẽ đồng bộ lại mỗi lần khởi động để cập nhật tự lan truyền (sau khi tải lại <code>chrome://extensions</code>).',
      afterInstallHint: 'Sau khi cài, ghim biểu tượng Koolo Deck và nhấn nó trên bất kỳ trang web để mở bảng companion nổi.',
      updateHint: '<b>Khi Koolo Deck cập nhật:</b> quay lại <code>chrome://extensions</code> và nhấn biểu tượng 🔄 tải lại trên thẻ Koolo Deck để tiện ích mới có hiệu lực.',
    },
    general: {
      quickStartTitle: 'Bắt đầu nhanh',
      terminalCmdLabel: 'Lệnh Terminal',
      terminalCmdPlaceholder: 'vd claude, codex, claude',
      terminalCmdHint: 'CLI mà Koolo Deck chạy trong mỗi terminal mới. <code>claude</code> khởi chạy Claude Code; dùng <code>codex</code> cho Codex CLI.',
      projectRootLabel: 'Thư mục làm việc mặc định',
      projectRootPlaceholder: '~ (thư mục home)',
      pickRootTitle: 'Chọn thư mục…',
      projectRootHint: 'Nơi terminal mới mở. Nhấn 📁 để duyệt. Để trống cho thư mục home. Cwd theo role vẫn ghi đè.',
      onboardingLabel: 'Onboarding',
      showWelcomeBtn: 'Hiện hướng dẫn chào mừng',
      onboardingHint: 'Mở lại hướng dẫn 3 bước khi khởi động lần đầu (Chọn CLI → đăng ký MCP → Xong). Tiện để test luồng cài mới.',
      agentRolesTitle: 'Agent Roles',
      manageBtn: 'Quản lý →',
      agentRolesHint: 'Thẻ role预设 trong sidebar (manager, worker…). Mỗi role có thể có thư mục làm việc, system prompt, và lệnh khởi động riêng.',
      helpTitle: 'Trợ giúp',
      showOnboardingBtn: 'Hiện onboarding →',
      helpHint: 'Chạy lại checklist chào mừng — hữu ích sau khi cài lại hoặc khi thấy gì đó lạ.',
    },
    mcp: {
      title: 'MCP Servers',
      hint: 'MCP (Model Context Protocol) — server công cụ bên thứ ba mà agent của bạn có thể gọi từ bất kỳ terminal Koolo Deck nào. Server crew MCP (tích hợp) tự đăng ký; bảng này liệt kê server từ <code>~/.claude.json</code>, <code>~/.config/opencode/opencode.jsonc</code>, và <code>~/.codex/config.toml</code>. Bật/tắt, sửa config, hoặc xóa. Cài mới qua agent hoặc chỉnh các tệp đó. Khởi động lại agent sau khi thay đổi.',
      loadingHint: 'Đang tải…',
      emptyHint: 'Chưa cài MCP server nào.',
      savingBtn: 'Đang lưu…',
      saveBtn: 'Lưu',
      cancelBtn: 'Hủy',
      enabledLabel: 'bật',
      editBtn: 'Sửa',
      deleteBtn: 'Xóa',
    },
    memoryScan: {
      title: 'Thư mục quét Memory bổ sung',
      emptyHint: 'Không — dùng Thư mục làm việc mặc định + mọi cwd theo role.',
      inputPlaceholder: '/Users/you/some-project',
      pickBtnTitle: 'Chọn thư mục…',
      addBtn: 'Thêm',
      hint: 'Thư mục dự án khác để bao gồm khi quét memory. Hữu ích khi bạn làm việc trên <code>crew</code>, <code>mono</code>, v.v. mà không đổi Thư mục làm việc mặc định.',
    },
    models: {
      claudeTitle: 'Claude models',
      syncClaudeBtnTitle: 'Chạy `claude` và thay danh sách này bằng menu model của nó',
      syncBtn: 'Đồng bộ model',
      configuredLabel: 'Model ID đã cấu hình',
      removeBtnTitle: 'Xóa',
      claudeInputPlaceholder: 'vd bedrock-claude-4-6-sonnet',
      addBtn: 'Thêm',
      claudeHint: 'Có trong bộ chuyển model sidebar, và MCP tool <code>switch_model</code> của agent. Dùng cho role có startCommand <code>claude</code>.',
      opencodeTitle: 'OpenCode models',
      syncOpencodeBtnTitle: 'Chạy `opencode` và thay danh sách này bằng menu model của nó',
      opencodeInputPlaceholder: 'vd GLM-5.2',
      opencodeHint: 'Dùng cho role có startCommand <code>opencode</code>. Truyền model id thuần (vd <code>GLM-5.2</code>) — không cần tiền tố provider.',
    },
    notifications: {
      soundTitle: 'Âm thanh',
      soundToggle: 'Phát tiếng Glass ding ngắn khi agent gọi <code>notify_user</code>',
      soundHint: 'Bỏ chọn cho chế độ yên tĩnh — bạn vẫn nhận dock bounce, cửa sổ nhấp nháy, và Telegram push (nếu đã cấu hình), chỉ không có âm. Chỉ macOS.',
    },
    opencodeBar: {
      title: 'Opencode Context Bar',
      installBtn: 'Cài đặt',
      installingBtn: 'Đang cài…',
      uninstallBtn: 'Gỡ cài đặt',
      uninstallingBtn: 'Đang gỡ…',
      loadingHint: 'Đang tải…',
      activeHint: 'Opencode TUI hiện 🧠 NN% ở cuối mỗi agent. Khởi động lại agent opencode để áp dụng.',
      installHint: 'Cài plugin context-bar vào ~/.config/opencode/. Khi hoạt động, opencode TUI hiện chỉ báo 🧠 NN% ở cuối mỗi agent để bạn xem usage context mà không rời opencode. Khởi động lại agent opencode sau khi cài.',
      notFoundHint: 'Không tìm thấy plugin kèm — build lại app.',
    },
    roles: {
      title: 'Agent Roles',
      manageBtn: 'Quản lý →',
      hint: 'Thẻ role预设 trong sidebar (manager, worker…). Mỗi role có thể có thư mục làm việc, system prompt, và lệnh khởi động riêng.',
      rolesConfiguredLabel: 'role đã cấu hình:',
    },
    statusline: {
      title: 'Claude Code Statusline',
      installBtn: 'Cài đặt',
      installingBtn: 'Đang cài…',
      uninstallBtn: 'Gỡ cài đặt',
      uninstallingBtn: 'Đang gỡ…',
      loadingHint: 'Đang tải…',
      activeHint: 'Koolo Deck statusline đang hoạt động — mỗi thẻ agent sẽ hiện context % từ output Claude.',
      customHint: (cmd) => `Bạn có statusline tùy chỉnh (${cmd}…). Cài để thêm context marker của Crew — statusline hiện tại được xâu nối, giao diện giữ nguyên.`,
      notInstalledHint: 'Không phát hiện Claude statusline. Cài statusline tối giản của Koolo Deck để Claude Code báo context % mỗi turn — thẻ agent sidebar đọc và hiện thanh. Khác với Opencode Context Bar (làm tương tự cho agent opencode).',
    },
    system: {
      updateTitle: '↻ Cập nhật',
      downloadedTitle: (v) => `✓ Đã tải v${v}`,
      restartNowBtn: 'Khởi động lại ngay',
      downloadedHint: 'Cập nhật sẵn sàng. Nhấn <strong>Khởi động lại ngay</strong> để đổi app và khởi động lại. Mọi agent đang chạy sẽ bị kill; session tiếp tục khi khởi động lại.',
      failedTitle: '✗ Cập nhật thất bại',
      dismissBtn: 'Bỏ qua',
      updatesTitle: 'Cập nhật',
      checkingBtn: 'Đang kiểm tra…',
      checkNowBtn: 'Kiểm tra ngay',
      downloadBtn: 'Tải xuống',
      currentLabel: 'Hiện tại:',
      latestLabel: 'Mới nhất:',
      updateAvailableLabel: '↑ có cập nhật',
      upToDateLabel: '✓ đã mới nhất',
      autoDownloadingLabel: 'Đang tự tải…',
      downloadedReadyLabel: (v) => `v${v} đã tải và sẵn sàng.`,
      autoDownloadHint: 'Sẽ tự tải nền khi phát hiện phiên bản mới.',
      checkingLatestLabel: 'Đang kiểm tra phiên bản mới nhất…',
      downloadingLabel: 'Đang tải…',
      installingLabel: 'Đang cài…',
      restartingLabel: 'Đang khởi động lại…',
      failedLabel: 'Thất bại',
      prereqTitle: '⚠ Điều kiện tiên quyết',
      openingBtn: 'Đang mở…',
      installXcodeBtn: 'Cài Xcode CLI Tools',
      xcodeNotFoundHint: 'Không tìm thấy Xcode Command Line Tools. Agent CLI (Claude, Codex, opencode) dùng <code>git</code> nội bộ — không có công cụ này macOS hiện <code>xcode-select: note: No developer tools were found</code>. Nhấn Cài đặt để mở hộp thoại hệ thống macOS.',
      gitStubHint: '<code>git</code> trỏ đến <code>/usr/bin/git</code> (Apple stub) — Xcode CLI tools đã cài nhưng <code>git</code> vẫn là stub. Khởi động lại Koolo Deck (app kế thừa PATH cũ trước khi cài xong). Nếu vẫn hỏng, chạy <code>xcode-select --install</code> trong Terminal và khởi động lại máy.',
      gitNotFoundHint: 'Không tìm thấy <code>git</code> trong PATH. Cài qua <code>xcode-select --install</code> hoặc <code>brew install git</code>.',
      memoryTitle: 'Bộ nhớ',
      viewBtn: 'Xem →',
      memoryHint: 'Duyệt và sửa những gì agent đã <code>remember()</code> trong dự án của bạn — một <code>.claude/memory/&lt;role&gt;.md</code> mỗi role, cộng <code>shared.md</code>. Cắt bỏ mục cũ ở đây để giữ context gọn.',
      diagnosticsTitle: 'Chẩn đoán',
      openBtn: 'Mở ▾',
      diagnosticsHint: 'Kiểm tra pty-server có chạy trên port 18316 không, MCP có đăng ký trong Claude Code &amp; Codex không, và xử lý khi terminal không kết nối.',
      refreshBtn: '↻ Tải lại',
      refreshBtnTitle: 'Thu thập lại',
      copyJsonBtn: 'Sao chép JSON',
      copyJsonBtnTitle: 'Sao chép JSON vào clipboard',
      reregMcpBtn: 'Đăng ký lại MCP',
    },
    telegram: {
      remoteLabel: 'Cho phép lệnh từ xa',
      remoteHint: 'Chỉ chat riêng. Lệnh: /help, /peers (/p, /status), /list, /send (hoặc @role / to role), /s (chụp màn hình), /d (dashboard trực tiếp), /check, /press, /explain, /cancel, /model, /restart, /sticky, /plans, /retro. Khởi động agent tại máy trước; không dùng chung bot với dịch vụ khác.',
      title: 'Telegram',
      enabledLabel: 'Bật',
      hint: 'Nhận sự kiện <code>notify_user</code> của agent trên điện thoại qua Telegram bot. Luồng thiết lập: nhắn tin <code>@BotFather</code> trong Telegram → tạo bot mới → dán bot token bên dưới → nhắn tin bot từ Telegram → nhấn <b>Tự động phát hiện</b> để điền chat id. Lưu cục bộ trong <code>~/.koolo-deck/state.json</code>.',
      botTokenLabel: 'Bot Token',
      botTokenSavedPlaceholder: '(đã lưu — để masked để giữ)',
      botTokenPlaceholder: '12345:AAH-xxxxxxxx (từ @BotFather)',
      botTokenHint: 'Dán một lần; lưu cục bộ trong <code>~/.koolo-deck/state.json</code>. Mở lại hiện masked (<code>••••</code>) — sửa sẽ thay thế, để masked giữ giá trị đã lưu.',
      chatIdLabel: 'Chat ID',
      chatIdPlaceholder: 'id số, vd 719328994',
      autoDetectBtnTitle: 'Chọn chat id của người gần đây nhất nhắn tin cho bot của bạn',
      autoDetectBtn: 'Tự động phát hiện',
      chatIdHint: 'Nếu trống: nhắn tin bot từ Telegram trước, rồi nhấn <b>Tự động phát hiện</b>.',
      saveBtn: 'Lưu',
      testBtn: 'Gửi ping test',
    },
    workflows: {
      title: 'Mẫu Workflow',
      hint: 'Tệp Markdown trong <code>~/.koolo-deck/workflows/</code>. Dùng bởi bộ chọn Workflow trong modal <strong>+ New Plan</strong> — mẫu được chọn sẽ được nhúng vào Context của plan.',
    },
    workspaceIO: {
      title: 'Workspace',
      hint: '<strong>Xuất</strong> — đóng gói tất cả cài đặt workspace thành một JSON tải xuống. Bao gồm: <ul style="margin:6px 0 6px 18px; line-height:1.6"><li>Cấu hình agent role (cwd, system context, model, lệnh start, avatar)</li><li>Bố cục sidebar (thứ tự role, group, team)</li><li>Header profile (lệnh terminal, project root)</li><li>Tất cả cài đặt app (context poller, worker cmd, workflow, MCP server)</li></ul> <strong>Nhập</strong> — chọn tệp JSON → xác nhận → ghi đè chrome.storage.local. Tải lại app để áp dụng.<br><br><strong>Không bao gồm</strong>: tệp memory (<code>~/.claude/memory/</code> là per-project, không workspace-level).<br><br>Trường hợp: di chuyển cài đặt sang máy mới mà không cấu hình lại, commit JSON cho version control, chia sẻ config trong team.',
      exportBtn: 'Xuất workspace',
      importBtn: 'Nhập workspace…',
    },
  },
  myPages: {
    sectionLabel: 'My Pages',
    introParagraph: 'My Pages cho phép bạn ghim output shell, lệnh exec, URL iframe, hoặc HTML cục bộ lên sidebar.',
    createFolderHint: 'Tạo thư mục tại <code>~/.config/crew-deck/user-pages/&lt;slug&gt;/config.json</code>',
    gotIt: 'Đã hiểu',
    howToAdd: 'Cách thêm trang',
    deletePage: 'Xóa trang',
    emptyState: 'Chưa cấu hình trang — nhấn ? để thêm',
    killAndRerun: 'Dừng và chạy lại',
    back: 'Quay lại',
    helpTitleConfig: 'Định dạng cấu hình My Pages',
    helpTitleEmpty: 'Chưa có trang',
    helpTypesLabel: 'Loại',
    helpTypeExec: 'lệnh một lần.',
    helpTypeShell: 'chạy dài hạn (tail -f, watcher). Chỉ trong app.',
    helpTypeIframe: 'nhúng URL từ xa.',
    helpTypeHtml: 'nhúng tệp HTML cục bộ.',
    helpExampleLabel: 'Ví dụ (exec)',
    helpFieldsLabel: 'Trường',
  },
  liveVoice: {
    title: 'Live',
    phaseIdle: 'Chờ',
    phaseConnecting: 'Đang kết nối…',
    phaseListening: 'Đang nghe',
    phaseSpeaking: 'AI đang trả lời',
    phaseDraining: 'Đang kết thúc',
    phaseCooldown: 'Đang chờ',
    settings: 'Cài đặt',
    mute: 'Tắt mic',
    unmute: 'Bật mic',
    interrupt: 'Ngắt',
    regionShot: 'Chụp vùng',
    latestShot: 'Màn hình mới',
    aiMute: 'Tắt tiếng AI',
    aiUnmute: 'Bật tiếng AI',
    typeMode: 'Chế độ gõ',
    typeModeOn: 'Đang gõ',
    bargeIn: 'Ngắt lời',
    bargeInHint: 'Bật mic khi AI nói — nói để ngắt',
    startCall: 'Bắt đầu gọi',
    endCall: 'Kết thúc gọi',
    apiKey: 'Gemini API Key',
    voice: 'Giọng',
    model: 'Mô hình',
    style: 'Phong cách',
    styleConcise: 'Ngắn gọn',
    styleNormal: 'Bình thường',
    styleDetailed: 'Chi tiết',
    save: 'Lưu',
    preview: 'Nghe thử',
    emptyHint: 'Nhấn 📞 để gọi. Nói "bảo [role] làm [task]" để giao việc.',
    connected: 'Đã kết nối — bạn có thể nói',
    callEnded: 'Kết thúc cuộc gọi',
    callTimeout: 'Đã đạt giới hạn 15 phút',
    pendingConfirm: 'Chờ xác nhận',
    sent: 'Đã gửi',
    cancelled: 'Đã hủy',
  },
  plans: {
    panelTitle: 'Plans',
    newPlan: '+ New Plan',
    newPlanTitle: 'Tạo plan và gán cho role — mở form, một click để dispatch',
    toggleDeletedTitle: 'Bật/tắt plan đã xóa (ẩn theo mặc định)',
    showDeleted: 'Hiện đã xóa',
    hideDeleted: 'Ẩn đã xóa',
    clear: 'Xóa',
    clearTitle: 'Ẩn mọi plan đã hoàn thành / thất bại / hủy (xóa mềm — có thể khôi phục)',
    emptyState: 'Chưa có plan. Khi agent gọi plan(), cây sẽ xuất hiện ở đây.',
    clickToExpand: 'Nhấn để mở rộng',
    clickToCollapse: 'Nhấn để thu gọn',
    viewOriginalTitle: 'Xem spec plan gốc (chỉ đọc)',
    restoreTitle: 'Khôi phục plan này',
    purgeTitle: 'Xóa vĩnh viễn (không thể phục hồi)',
    hideTitle: 'Ẩn plan này (tệp vẫn trên đĩa — bật "Hiện đã xóa" để khôi phục)',
    doneCount: 'xong',
    expected: 'Dự kiến:',
    approveDispatch: '✓ Duyệt & dispatch',
    edit: '✏ Sửa',
    discard: '✖ Bỏ',
    abort: '✖ Hủy',
    markDoneTitle: 'Buộc bước này thành xong (dùng khi worker xong nhưng quên report_done)',
    markDone: '✓ Đánh dấu xong',
    dependsOn: 'phụ thuộc vào',
    appendedBy: 'thêm bởi',
    unknown: 'không xác định',
    dispatchSummaryTitle: 'Tóm tắt handoff của dispatcher',
    replySummaryTitle: 'Tóm tắt report_done của worker',
    appendedMidFlowTitle: 'Thêm giữa luồng vào',
    viewModalTitle: 'Plan — spec gốc',
    readOnlyBanner: (status) => `🔒 Chỉ đọc — plan đang ${status}. Chỉnh sửa giữa luồng không đến worker đã dispatch.`,
    ownerLabel: 'Chủ sở hữu',
    createdLabel: 'Tạo lúc',
    approvedLabel: 'Duyệt lúc',
    statusLabelField: 'Trạng thái',
    userDescription: 'Mô tả người dùng',
    workflowSelections: 'Lựa chọn workflow',
    stepsCount: (n) => `Bước (${n})`,
    appendedTag: 'đã thêm',
    dependsOnLabel: 'phụ thuộc vào:',
    close: 'Đóng',
    statusLabels: {
      pending: 'Chờ xử lý',
      dispatched: 'Đã dispatch',
      running: 'Đang chạy',
      done: 'Xong',
      failed: 'Thất bại',
      skipped: 'Bỏ qua',
      approved: 'Đã duyệt',
      executing: 'Đang thực thi',
      completed: 'Hoàn thành',
      aborted: 'Đã hủy',
      deleted: 'Đã xóa',
    },
  },
  msglog: {
    title: 'Tin nhắn',
    showingSubstantive: 'Hiện nội dung',
    showingAll: 'Hiện tất cả',
    showAcksTitle: 'Nhấn để cũng hiện trả lời ngắn (≤20 ký tự)',
    hideAcksTitle: 'Nhấn để ẩn trả lời ngắn',
    clearViewTitle: 'Xóa chế độ xem hiện tại (file log trên đĩa không bị ảnh hưởng)',
    emptyNoMessages: 'Chưa có tin nhắn — sự kiện send_message giữa các agent sẽ xuất hiện ở đây.',
    emptyFiltered: 'Không có tin nhắn khớp bộ lọc hiện tại.',
    searchPlaceholder: 'Tìm tin nhắn…',
    clearConfirm: 'Xóa tin nhắn?\n\nOK       — xóa trong bộ nhớ VÀ file log trên đĩa\nCancel   — giữ nguyên',
    filterByTeamTitle: 'Lọc theo team',
    clearFilterTitle: 'Xóa bộ lọc',
    typeAll: 'Tất cả',
    typeReply: 'Trả lời',
    typeHandoff: 'Bàn giao',
    typeBroadcast: 'Phát rộng',
    filterByTypeTitle: (type) => `Lọc theo tin ${type}`,
    copy: 'Sao chép',
    copied: '✓',
    broadcastLabel: '* phát rộng',
    jumpToParentTitle: (id) => `Nhảy đến tin cha #${id}`,
    peekTitle: (role) => `Xem ${role}`,
    expand: 'mở rộng',
    collapse: 'thu gọn',
    openFullContent: '📎 Mở toàn bộ nội dung',
  },
  tokenChip: {
    budgetTitle: 'Token budget',
    needVerify: 'Cần xác minh',
    notVerifiedTitle: 'Chưa xác minh — nhấn để bắt đầu xác minh',
    unavailableTitle: (err) => `Token budget không khả dụng: ${err}`,
    notConfiguredTitle: 'Token budget chưa cấu hình',
    budgetDetail: (spend, max, pct) => `Usage: đã dùng $${spend} / $${max} (${pct}%)`,
    resetsAt: (time) => `đặt lại lúc ${time}`,
    cycle: (duration) => `${duration} chu kỳ`,
    budgetUnavailable: 'budget không khả dụng',
    percentUsed: (pct) => `đã dùng ${pct}%`,
    percentResets: (pct, reset) => `${pct}% · đặt lại ${reset}`,
    modalTitle: 'Sử dụng Token',
    cacheHitRate: 'Tỷ lệ cache hit',
    assistantMessages: 'Tin nhắn assistant',
    noTerminals: 'Không có terminal với usage token trong khoảng này.',
    modelsInUse: 'Model đang dùng:',
    rangeToday: 'Hôm nay',
    rangeWeek: '7 ngày qua',
    rangeMonth: '30 ngày qua',
    rangeAll: 'Tất cả session',
    loadingHint: 'Đang tải…',
    reloadTitle: 'Tải lại',
    totalTokensLabel: (range) => `${range} · tổng token`,
    generatedStamp: (time) => `Tạo lúc ${time} · lượng token từ transcript (không phải hóa đơn)`,
  },
  workflows: {
    newButton: '+ Mới',
    loadDefaults: 'Tải mặc định…',
    emptyState: 'Chọn workflow bên trái, hoặc tạo mới.',
    saveButton: 'Lưu',
    deleteButton: 'Xóa',
    newIdPlaceholder: 'new-workflow-id',
    listEmptyState: 'Chưa có workflow — tạo một cái bên dưới.',
    editorPlaceholder: '# Tiêu đề Workflow\n\n`Scope: mô tả một dòng về lớp mà workflow này bao phủ`\n\n...',
  },
  consensus: {
    panelTitle: 'Bảng chủ đề',
    emptyState: 'Đợi agent đề xuất tùy chọn…',
    recommended: 'Đề xuất',
    viewDemo: 'Demo',
    select: 'Chọn cái này',
    rebut: 'Phản biện',
    rebutPlaceholder: 'Phản biện / bất đồng của bạn…',
    ask: 'Hỏi thêm',
    askPlaceholder: 'Câu hỏi thêm của bạn…',
    send: 'Gửi',
    cancel: 'Hủy',
    agent: 'AGENT',
    you: 'BẠN',
    reached: 'Tất cả đã quyết — đồng thuận đạt được',
    reset: 'Xóa',
    demoTitle: 'Xem trước demo',
    decisions: 'quyết định',
    clear: 'Xóa mục này',
    requestDemo: 'Yêu cầu demo',
    submitSelection: 'Gửi lựa chọn',
    check: 'Kiểm tra',
  },
  proposeTopic: {
    buttonLabel: '＋ Chủ đề',
    placeholder: 'Đề xuất một chủ đề với agent đang hoạt động…',
    submit: 'Gửi',
    waiting: 'Đợi agent đề xuất tùy chọn…',
  },
  presets: {
    menuHeader: 'Presets nhanh',
    fabTitle: 'Presets nhanh',
    spawnWorker: { label: 'Tạo vai trò mới', prompt: 'Tạo vai trò mới bằng mcp__crew__spawn_worker, roleName: <tên-mới>, cwd: <đường-dẫn>' },
    showCard: { label: 'Giải thích bằng thẻ', prompt: 'Giải thích câu trả lời vừa rồi của bạn cho tôi bằng một thẻ (mcp__crew__show_card với markdown): kết luận trước, rồi lý do, rồi chi tiết; vẽ sơ đồ hoặc bảng so sánh khi cần.' },
    topicBoard: { label: 'Chủ đề mới', prompt: 'Mở chủ đề mới bằng mcp__crew__topic_board_push, câu hỏi:' },
    plan: { label: 'Tạo kế hoạch', prompt: 'Tạo kế hoạch bằng mcp__crew__plan, mục tiêu:, bước:' },
    paneTitle: 'Presets',
    paneHint: 'Bảng prompt nhanh. Nhấn icon 💭 → chọn preset → văn bản vào terminal → chỉnh tham số → Enter. Presets tích hợp sẵn giới thiệu tính năng crew MCP, không thể xóa. Bạn có thể thêm preset tùy chỉnh.',
    builtinSection: 'Tích hợp sẵn',
    customSection: 'Tùy chỉnh',
    builtinBadge: 'tích hợp',
    addBtn: '+ Thêm Preset',
    editBtn: 'Sửa',
    deleteBtn: 'Xóa',
    editTitle: 'Sửa Preset',
    addTitle: 'Thêm Preset',
    fieldLabel: 'Tên',
    fieldIcon: 'Icon (emoji)',
    fieldPrompt: 'Văn bản prompt',
    cancelBtn: 'Hủy',
    saveBtn: 'Lưu',
  },
  annotate: {
    permissionTitle: 'Cần quyền Quay màn hình',
    permissionMsg: 'Koolo Deck cần quyền Quay màn hình để chụp màn hình của bạn. Nhấn bên dưới để mở Cài đặt hệ thống, bật Koolo Deck trong Quyền riêng tư & Bảo mật → Quay màn hình, rồi khởi động lại ứng dụng.',
    permissionBtn: 'Mở Cài đặt hệ thống',
    monitorFabLabel: 'Chụp vùng theo dõi và hỏi agent',
    monitorPrompt: 'Dùng `crew_capture_region` để chụp',
  },
};

const zhCN: Strings = {
  help: {
    sectionTitle: (s) => s === 'quickStart' ? '30 秒上手'
      : s === 'features' ? '常用功能'
      : '出问题',
    quickStart: [
      '`+` sidebar → 选 role → **Start** — 生成 agent（默认 Claude Code）',
      '在 terminal 直接打字 — 那就是对话',
      '`Cmd+K` — 切 role（最近用过的排最上面）',
      '`handoff(to, summary)` — manager 派工给 worker；worker 做完调用 `report_done`',
    ],
    features: [
      { label: 'Memory', desc: '记住跨 session 不丢的知识。<br>`remember()` 写、`recall()` 读，四种 scope：role / shared / crew-role / crew-shared。<br>例：把「BE 回 A 不回 B」存成 gotcha，下个 agent 开工自动读到，不用你重讲。' },
      { label: 'Plans', desc: 'manager 拆工作成步骤、派给多个 worker、跟踪进度。<br>每步骤可带 `verify` hook 跑 `npm test`，防 worker 自评盲点。<br>例：一次迁移拆 5 步给 3 个 worker 并行，谁卡住一眼看到。' },
      { label: 'Cmd+K palette', desc: '快速切 role 或传讯。<br>Cmd+K 打开、打字过滤 role / tag / cwd，Send mode 用 `to <role> <msg>` 不切 focus 直接传。<br>例：盯 worker-A 时想问 worker-B 进度，不用切过去。' },
      { label: 'switch_model', desc: 'session 中换 model，不丢对话 history。<br>侧栏切换器、或 agent `switch_model` 都行。<br>例：探索阶段用 Sonnet 省钱、收尾用 Opus 补精度。' },
      { label: 'Chrome Extension', desc: '让 agent 操作浏览器、查改你正在看的页面。<br>`inspect_react` 读 props/hooks、`mock_api` 拦 fetch、画框拿 `file:line`。<br>例：你说「这按钮太小」画个框，agent 直接改到源码。' },
    ],
  },
  settings: {
    langLabel: '语言',
    langAuto: '跟随系统',
    langEn: 'English',
    langZhTW: '繁體中文',
    langZhCN: '简体中文',
    langVn: 'Tiếng Việt',
    title: '设置',
    backLabel: '返回',
    searchPlaceholder: '搜索设置…',
    navGroups: {
      appearance: '外观',
      agents: 'Agents',
      integrations: '集成',
      advanced: '高级',
    },
    navItems: {
      appearance: '主题',
      general: '通用',
      roles: 'Roles',
      models: 'Models',
      workflows: 'Workflows',
      integrations: '浏览器扩展',
      mcpServers: 'MCP Servers',
      notifications: '通知',
      advanced: '命令',
      hooks: 'Hooks',
      system: '系统',
      workspaceIO: 'Workspace I/O',
      help: '帮助',
    },
    paneMeta: {
      'appearance':     { title: '主题', sub: '外观偏好' },
      'general':        { title: '通用', sub: '快速开始、agent 行为、onboarding' },
      'roles':          { title: 'Roles', sub: '预设 agent role 卡片' },
      'models':         { title: 'Models', sub: 'Claude 与 OpenCode model 清单' },
      'workflows':      { title: 'Workflows', sub: 'plan 建立用的 workflow 模板' },
      'integrations':   { title: '浏览器扩展', sub: 'Chrome companion 扩展' },
      'mcp-servers':    { title: 'MCP Servers', sub: 'Model Context Protocol server 注册' },
      'notifications':  { title: '通知', sub: '音效與 Telegram 推送' },
      'advanced':       { title: '命令', sub: 'Worker 默认、context bar、statusline' },
      'hooks':          { title: 'Hooks', sub: 'Claude Code 与 Codex CLI hook 桥接' },
      'system':         { title: '系统', sub: '更新、记忆、诊断' },
      'workspace-io':   { title: 'Workspace I/O', sub: '导出与导入 workspace 设置' },
      'help':           { title: '帮助', sub: '功能手册 / 功能手冊' },
    },
  },
  welcome: {
    title: '欢迎使用 Koolo Deck',
    skipTitle: '跳过 — 之后可从 Settings 重新打开',
    skipLabel: '跳过',
    step1Title: '选择你的 CLI',
    step1Desc: '每个新 terminal 要用哪个指令？选符合你后端 model 的 CLI，两者可并存。',
    cliClaudeDesc: 'Claude Code CLI',
    cliCodexDesc: 'OpenAI Codex CLI',
    customLabel: '或输入你自己的：',
    useThis: '使用这个',
    step2Title: 'MCP — 把 CLI 接上 Koolo Deck',
    back: '← 上一步',
    reregister: '重新注册',
    continue: '继续 →',
    step3Title: '一切就绪',
    step3Desc: '接下来可以试试：',
    step3Items: [
      '在 agent 侧栏点 <b>+</b> 开 terminal，再按 <b>Start</b> 启动 CLI。',
      '打开 <b>Manage Roles</b> 建一个 <i>manager</i> role 来派工给 worker。预设模板（Frontend、Backend、Security…）一键即用。',
      '勾任何卡片的 ☑ 加入 tile grid；在侧栏拖曳卡片排序。<b>Shift+Cmd+Enter</b> 放大聚焦的 pane。',
      '需要查看 agent 记忆时，打开 <b>Settings → Memory</b>。',
    ],
    start: '开始使用 Koolo Deck',
  },
  featureGuide: {
    title: 'Koolo Deck 功能',
    cta: '开始使用 →',
    intro: { title: '多 Agent 终端工作区', desc: 'Koolo Deck 同时运行多个 AI agent，共享记忆、互传消息、协调任务。' },
    multiAgent: { name: '多 Agent', desc: '同一工作区同时跑 Claude、Codex 或 OpenCode。Agent 间共享记忆、互传消息、协调任务，例如 manager agent 拆工作后派给多个 worker agent 并行处理。' },
    browser: { name: '浏览器', desc: 'Chrome companion extension 让 agent 操作你正在看的页面：inspect React props/hooks、mock API 回应、截图，或在元素上画框直接定位到源码 file:line 来改。' },
    plans: { name: '计划 & 议题版', desc: '多步骤计划让 manager 拆工作、派 worker、跟踪进度，每步骤可跑 verify hook 如 npm test。议题版把模糊决策推给你签核，agent 才动手。' },
    step2: { title: '建立你的第一个 agent', desc: '点下方新增角色。选模板、填资料、启动你的第一个 AI agent。', addRole: '+ 新增角色' },
  },
  tooltip: {
    forceRepaint: '强制重绘（修黑屏）',
    reloadWindow: '重新整理窗口布局',
    switchMode: '切换 Lite/Pro 模式',
    collapseSidebar: '收合侧栏',
    detachPane: '把这个 pane 分离到独立窗口',
    showSidebar: '隐藏／显示侧栏',
    paneDetachedHint: '已分离到另一个窗口 — 关闭该窗口即可收回。',
    newTerminal: '新 terminal',
    more: '更多',
    settings: '设置',
    manageRoles: '管理 agent roles',
    browseMemory: '浏览 agent 记忆档',
    dailyDigest: '每日摘要（今日团队动态）',
    watchOffice: '看 agent 在办公室',
    sendFeedback: '回报问题 / 送 feedback',
    chatMode: 'Chat 模式（隐藏 terminal，专注讯息）',
    layoutConfig: '版面设定',
    showCrewPanel: '显示 crew 面板',
    collapseExpand: '收合 / 展开 (Cmd+\\)',
    switchLayout: '切换版面',
    isolatedTeam: '隔离 — peers 只看到这个 team',
    closeTerminal: '关闭 terminal',
    dragResize: '拖曳调整大小',
    reload: '重新加载',
    timeWindow: '时间范围',
    send: '发送',
    up: '上',
    down: '下',
    enter: 'Enter',
    yes: '是',
    no: '否',
    backToSettings: '返回设置',
    exportRoles: '导出所有 role 为 JSON',
    importRoles: '从 JSON 导入 role',
    createTeam: '创建新 team',
    teamEmptyHint: '拖曳 role 到此加入 team',
    newRoleQuick: '快速创建新 role（仅名称 + cwd）',
    pickFolder: '选择文件夹…',
    close: '关闭',
    annotate: '屏幕监控 — 选取区块让 agent 监看',
  },
  sidebar: {
    workbenchTeam: "Agent 团队",
    workbenchTitle: "终端工作台",
    workbenchOverview: "总览",
    workbenchGrid: "网格",
    workbenchNew: "新终端",
    workbenchSearch: "快速搜索",
    workbenchWorking: "工作中",
    workbenchWaiting: "等待中",
    workbenchIdle: "空闲",
    workbenchError: "错误",
    workbenchOffline: "离线",
    workbenchNoOutput: "尚无终端输出",
    workbenchFind: "查找",
    plans: '计划',
    activity: '活动',
    messages: '消息',
    roles: '角色',
    memory: '记忆',
    digest: '摘要',
    office: '办公室',
    export: '导出',
    import: '导入',
    newTeam: '新增',
    newRole: '新增 role…',
    topicBoard: '议题板',
  },
  pane: {
    advanced: {
      commandsTitle: '命令',
      workerCmdLabel: 'Worker 默认命令',
      workerCmdPlaceholder: '留空则继承自 Terminal Command',
      workerCmdHint: 'manager 通过 <code>spawn_adhoc_worker</code> 生成的临时 worker 会使用此命令，除非 manager 带了 <code>startCommand</code>。',
      contextPollingLabel: 'Context 轮询',
      contextPollingToggle: '启用 context % 轮询（每 10 秒读取 Claude transcript）',
      contextPollingHint: '若你有很多 terminal 且注意到 CPU 用量偏高，取消勾选。已安装 <strong>crew-statusline</strong> 的 terminal 无论如何都不会被轮询。',
    },
    appearance: {
      themeTitle: '主题',
      themeHint: '切换深色与浅色配色。保存于本机；下次启动时套用。大部分 UI 使用 design tokens 所以会自动跟随主题 — 少数装饰性表面（office view、message-fly 动画）暂时保留自己的颜色。',
      darkLabel: '深色',
      lightLabel: '浅色',
    },
    claudeHooks: {
      title: 'Claude Code Hooks',
      installBtn: '安装',
      installingBtn: '安装中…',
      uninstallBtn: '卸载',
      uninstallingBtn: '卸载中…',
      loadingHint: '加载中…',
      installedHint: 'Hook 已安装。将 Claude Code 的 Stop 事件桥接进 Koolo Deck，让 agent grid 知道一个 turn 何时真正结束（而非从 PTY 静默推论闲置）。同时在配置后转发闲置警报到 Telegram。',
      partialHint: '部分安装 — 点击安装来修复（会覆盖先前相同 hook 的安装）。',
      notInstalledHint: '将 Claude Code 的 Stop 事件桥接进 Koolo Deck，让 agent grid 知道一个 turn 何时真正结束（而非从 PTY 静默推论闲置）。同时在配置后转发闲置警报到 Telegram。点击安装将 hook 写入 ~/.claude/settings.json。',
    },
    codexHooks: {
      title: 'Codex Hooks',
      installBtn: '安装',
      installingBtn: '安装中…',
      uninstallBtn: '卸载',
      uninstallingBtn: '卸载中…',
      loadingHint: '加载中…',
      codexNotInstalledHint: '未检测到 Codex CLI。请先安装 Codex CLI，再重新加载。',
      activeHint: '✓ Codex hooks 已启用。Stop、SessionStart 和 PermissionRequest 事件已桥接进 Koolo Deck。',
      partialHint: '⚠ 部分安装 — 点击安装来修复（会覆盖先前相同 hook 的安装）。',
      notInstalledHint: 'ⓘ 尚未安装。点击安装将 Codex CLI hooks 桥接进 Koolo Deck。',
      mainHint: '将 Codex CLI 的 Stop、SessionStart 和 PermissionRequest 事件桥接进 Koolo Deck，让 agent grid 追踪 turn 结束与 permission 提示。安装后首次启动 Codex 时，请打开 Codex 并执行 <code>/hooks</code> 来核准 crew-deck hooks（信任网关）。',
    },
    extension: {
      title: '浏览器扩展',
      showInFinderBtn: '在 Finder 中显示 →',
      hintIntro: 'Koolo Deck 随附 Chrome 扩展，让你把网页问题送进 app。<br><br>',
      installLabel: '<b>安装：</b>',
      installSteps: [
        '复制扩展路径 — 点击下方框（或用上方的 <b>在 Finder 中显示</b>）',
        '在 Chrome 打开 <code>chrome://extensions</code>',
        '开启右上角的 <b>开发者模式</b>',
        '点击 <b>加载未封装扩展</b>',
        '在文件选择器中按 <kbd>⇧ ⌘ G</kbd> → 粘贴路径 → <kbd>Enter</kbd> → 点击 <b>选择</b>',
      ],
      copyToFolderBtn: '复制到文件夹…',
      resetToBundledBtn: '重置为内置',
      pathBoxTitle: '点击复制',
      pathHint: '默认路径在 <code>.app</code> bundle 内 — 重新安装时会移动。<b>复制到文件夹</b> 将扩展复制到你选的稳定位置（例如 <code>~/Documents</code>），Koolo Deck 每次启动都会重新同步，更新自动传播（需在 <code>chrome://extensions</code> 重新加载）。',
      afterInstallHint: '安装后，钉选 Koolo Deck 图标并在任何网页点击它来打开浮动 companion 面板。',
      updateHint: '<b>Koolo Deck 更新后：</b>回到 <code>chrome://extensions</code> 并点击 Koolo Deck 卡片上的 🔄 重新加载图标，让新的扩展生效。',
    },
    general: {
      quickStartTitle: '快速开始',
      terminalCmdLabel: 'Terminal 命令',
      terminalCmdPlaceholder: '例如 claude, codex, claude',
      terminalCmdHint: 'Koolo Deck 在每个新 terminal 执行的 CLI。<code>claude</code> 启动 Claude Code；用 <code>codex</code> 启动 Codex CLI。',
      projectRootLabel: '默认工作目录',
      projectRootPlaceholder: '~（家目录）',
      pickRootTitle: '选择文件夹…',
      projectRootHint: '新 terminal 开启的位置。点击 📁 浏览。留空则使用家目录。Role 专属 cwd 仍会覆盖此设置。',
      onboardingLabel: 'Onboarding',
      showWelcomeBtn: '显示欢迎引导',
      onboardingHint: '重新打开首次启动的 3 步引导（选 CLI → MCP 注册 → 完成）。方便测试全新安装流程。',
      agentRolesTitle: 'Agent Roles',
      manageBtn: '管理 →',
      agentRolesHint: '侧栏中预设的 role 卡片（manager、worker…）。每个 role 可以有自己的工作目录、system prompt 和启动命令。',
      helpTitle: '帮助',
      showOnboardingBtn: '显示 onboarding →',
      helpHint: '重跑欢迎检查清单 — 重新安装后或觉得哪里怪怪的时候很有用。',
    },
    mcp: {
      title: 'MCP Servers',
      hint: 'MCP（Model Context Protocol）— 你的 agent 可以从任何 Koolo Deck terminal 调用的第三方工具 server。内置的 crew MCP server 会自动注册；此面板列出 <code>~/.claude.json</code>、<code>~/.config/opencode/opencode.jsonc</code> 和 <code>~/.codex/config.toml</code> 中的 server。可切换、编辑设置或删除。通过 agent 或直接编辑这些文件来安装新的。修改后请重启 agent。',
      loadingHint: '加载中…',
      emptyHint: '尚未安装 MCP server。',
      savingBtn: '保存中…',
      saveBtn: '保存',
      cancelBtn: '取消',
      enabledLabel: '启用',
      editBtn: '编辑',
      deleteBtn: '删除',
    },
    memoryScan: {
      title: '额外 Memory 扫描文件夹',
      emptyHint: '无 — 使用默认工作目录 + 任何 role cwd。',
      inputPlaceholder: '/Users/you/some-project',
      pickBtnTitle: '选择文件夹…',
      addBtn: '添加',
      hint: '扫描 memory 时要额外包含的项目文件夹。当你跨 <code>crew</code>、<code>mono</code> 等多个项目工作但不想切换默认工作目录时很有用。',
    },
    models: {
      claudeTitle: 'Claude models',
      syncClaudeBtnTitle: '运行 `claude` 并用其 model 菜单替换此列表',
      syncBtn: '同步模型',
      configuredLabel: '已设定的 model ID',
      removeBtnTitle: '移除',
      claudeInputPlaceholder: '例如 bedrock-claude-4-6-sonnet',
      addBtn: '添加',
      claudeHint: '可用于侧栏 model 切换器和 agent 的 <code>switch_model</code> MCP 工具。供使用 <code>claude</code> startCommand 的 role 使用。',
      opencodeTitle: 'OpenCode models',
      syncOpencodeBtnTitle: '运行 `opencode` 并用其 model 菜单替换此列表',
      opencodeInputPlaceholder: '例如 GLM-5.2',
      opencodeHint: '供使用 <code>opencode</code> startCommand 的 role 使用。传入纯 model id（例如 <code>GLM-5.2</code>）— 不需 provider 前缀。',
    },
    notifications: {
      soundTitle: '音效',
      soundToggle: '当 agent 调用 <code>notify_user</code> 时播放短促的 Glass 叮声',
      soundHint: '取消勾选进入静音模式 — 你仍会收到 dock 跳动、窗口闪烁和 Telegram 推送（若有设置），只是没有音效。仅限 macOS。',
    },
    opencodeBar: {
      title: 'Opencode Context Bar',
      installBtn: '安装',
      installingBtn: '安装中…',
      uninstallBtn: '卸载',
      uninstallingBtn: '卸载中…',
      loadingHint: '加载中…',
      activeHint: 'Opencode TUI 在每个 agent 底部显示 🧠 NN%。重启 opencode agent 以套用。',
      installHint: '将 context-bar plugin 安装到 ~/.config/opencode/。启用后 opencode TUI 会在每个 agent 底部显示 🧠 NN% 指示器，让你不用离开 opencode 就能看到 context 用量。安装后请重启 opencode agent。',
      notFoundHint: '找不到内置 plugin — 请重新构建 app。',
    },
    roles: {
      title: 'Agent Roles',
      manageBtn: '管理 →',
      hint: '侧栏中预设的 role 卡片（manager、worker…）。每个 role 可以有自己的工作目录、system prompt 和启动命令。',
      rolesConfiguredLabel: '个 role 已设定：',
    },
    statusline: {
      title: 'Claude Code Statusline',
      installBtn: '安装',
      installingBtn: '安装中…',
      uninstallBtn: '卸载',
      uninstallingBtn: '卸载中…',
      loadingHint: '加载中…',
      activeHint: 'Koolo Deck statusline 已启用 — 每张 agent 卡片会显示来自 Claude 输出的 context %。',
      customHint: (cmd) => `你有一个自定义 statusline（${cmd}…）。安装来加入 Crew 的 context 标记 — 你现有的 statusline 会被串接，视觉保持不变。`,
      notInstalledHint: '未检测到 Claude statusline。安装 Koolo Deck 的精简 statusline，让 Claude Code 在每个 turn 回报 context % — 侧栏 agent 卡片读取后显示进度条。与 Opencode Context Bar（为 opencode agent 做同样的事）不同。',
    },
    system: {
      updateTitle: '↻ 更新',
      downloadedTitle: (v) => `✓ 已下载 v${v}`,
      restartNowBtn: '立即重启',
      downloadedHint: '更新就绪。点击 <strong>立即重启</strong> 来替换 app 并重新启动。所有运行中的 agent 会被终止；session 在下次启动时恢复。',
      failedTitle: '✗ 更新失败',
      dismissBtn: '关闭',
      updatesTitle: '更新',
      checkingBtn: '检查中…',
      checkNowBtn: '立即检查',
      downloadBtn: '下载',
      currentLabel: '当前：',
      latestLabel: '最新：',
      updateAvailableLabel: '↑ 有更新',
      upToDateLabel: '✓ 已是最新',
      autoDownloadingLabel: '自动下载中…',
      downloadedReadyLabel: (v) => `v${v} 已下载就绪。`,
      autoDownloadHint: '检测到新版本时会在后台下载。',
      checkingLatestLabel: '检查最新版本中…',
      downloadingLabel: '下载中…',
      installingLabel: '安装中…',
      restartingLabel: '重启中…',
      failedLabel: '失败',
      prereqTitle: '⚠ 先决条件',
      openingBtn: '打开中…',
      installXcodeBtn: '安装 Xcode CLI Tools',
      xcodeNotFoundHint: '找不到 Xcode Command Line Tools。Agent CLI（Claude、Codex、opencode）内部使用 <code>git</code> — 没有这些工具 macOS 会显示 <code>xcode-select: note: No developer tools were found</code>。点击安装来打开 macOS 系统对话框。',
      gitStubHint: '<code>git</code> 解析到 <code>/usr/bin/git</code>（Apple stub）— Xcode CLI tools 已安装但 <code>git</code> 仍是 stub。重启 Koolo Deck（app 在安装完成前继承了旧的 PATH）。若仍无法使用，在 Terminal 执行 <code>xcode-select --install</code> 并重启。',
      gitNotFoundHint: 'PATH 中找不到 <code>git</code>。通过 <code>xcode-select --install</code> 或 <code>brew install git</code> 安装。',
      memoryTitle: '记忆',
      viewBtn: '查看 →',
      memoryHint: '浏览和编辑 agent 在你的项目中 <code>remember()</code> 的内容 — 每个 role 一个 <code>.claude/memory/&lt;role&gt;.md</code>，加上 <code>shared.md</code>。在这里清理过时项目以保持 context 精简。',
      diagnosticsTitle: '诊断',
      openBtn: '打开 ▾',
      diagnosticsHint: '检查 pty-server 是否在 port 18316 上运行、MCP 是否已注册到 Claude Code &amp; Codex，以及 troubleshoot terminal 无法连线的问题。',
      refreshBtn: '↻ 刷新',
      refreshBtnTitle: '重新收集',
      copyJsonBtn: '复制 JSON',
      copyJsonBtnTitle: '复制 JSON 到剪贴簿',
      reregMcpBtn: '重新注册 MCP',
    },
    telegram: {
      remoteLabel: '允许远程指令',
      remoteHint: '仅限私人聊天本人。指令：/help、/peers（/p、/status）、/list、/send（或 @角色 / to 角色）、/s（截图）、/d（实时监控）、/check、/press、/explain、/cancel、/model、/restart、/sticky、/plans、/retro。先在本机启动 Agent；请勿与其他服务共用此 Bot。',
      title: 'Telegram',
      enabledLabel: '启用',
      hint: '通过 Telegram bot 在手机接收 agent 的 <code>notify_user</code> 事件。设置流程：在 Telegram 中传讯给 <code>@BotFather</code> → 建立新 bot → 将 bot token 贴到下方 → 从 Telegram 传讯给你的 bot → 点击 <b>自动检测</b> 填入 chat id。保存在本机 <code>~/.koolo-deck/state.json</code>。',
      botTokenLabel: 'Bot Token',
      botTokenSavedPlaceholder: '（已保存 — 留空遮罩以保留）',
      botTokenPlaceholder: '12345:AAH-xxxxxxxx（来自 @BotFather）',
      botTokenHint: '贴上一次即可；保存在本机 <code>~/.koolo-deck/state.json</code>。重新打开时显示为遮罩（<code>••••</code>）— 编辑会取代，留遮罩则保留已存值。',
      chatIdLabel: 'Chat ID',
      chatIdPlaceholder: '数字 id，例如 719328994',
      autoDetectBtnTitle: '挑选最近传讯给你 bot 的人的 chat id',
      autoDetectBtn: '自动检测',
      chatIdHint: '若为空：先从 Telegram 传讯给你的 bot，再点击 <b>自动检测</b>。',
      saveBtn: '保存',
      testBtn: '发送测试 ping',
    },
    workflows: {
      title: 'Workflow 模板',
      hint: '<code>~/.koolo-deck/workflows/</code> 下的 Markdown 档案。供 <strong>+ New Plan</strong> 模态的 Workflow 选择器使用 — 选中的模板会被内嵌到 plan 的 Context。',
    },
    workspaceIO: {
      title: 'Workspace',
      hint: '<strong>导出</strong> — 将所有 workspace 设定打包成单一 JSON 下载。包含：<ul style="margin:6px 0 6px 18px; line-height:1.6"><li>Agent role 设定（cwd、system context、model、start command、avatar）</li><li>侧栏版面（role 排序、group、team）</li><li>Header profile（terminal 命令、project root）</li><li>所有 app 设定（context poller、worker cmd、workflow、MCP server）</li></ul> <strong>导入</strong> — 选择 JSON 档 → 确认 → 覆写 chrome.storage.local。重新载入 app 以套用。<br><br><strong>不包含</strong>：memory 档案（<code>~/.claude/memory/</code> 是 per-project，非 workspace 层级）。<br><br>使用情境：迁移设定到新机器免重新设定、commit JSON 做版本控制、跨 team 共享设定。',
      exportBtn: '导出 workspace',
      importBtn: '导入 workspace…',
    },
  },
  myPages: {
    sectionLabel: 'My Pages',
    introParagraph: 'My Pages 让你把 shell 输出、exec 命令、iframe URL 或本地 HTML 钉到侧栏。',
    createFolderHint: '在 <code>~/.config/crew-deck/user-pages/&lt;slug&gt;/config.json</code> 创建文件夹',
    gotIt: '知道了',
    howToAdd: '如何添加页面',
    deletePage: '删除页面',
    emptyState: '尚未配置页面 — 点击 ? 来添加',
    killAndRerun: '终止并重跑',
    back: '返回',
    helpTitleConfig: 'My Pages 配置格式',
    helpTitleEmpty: '尚无页面',
    helpTypesLabel: '类型',
    helpTypeExec: '一次性指令。',
    helpTypeShell: '长时间运行（tail -f、watcher）。仅 app 内。',
    helpTypeIframe: '嵌入远端 URL。',
    helpTypeHtml: '嵌入本地 HTML 档。',
    helpExampleLabel: '范例（exec）',
    helpFieldsLabel: '栏位',
  },
  liveVoice: {
    title: 'Live',
    phaseIdle: '待命',
    phaseConnecting: '连接中…',
    phaseListening: '听你说话',
    phaseSpeaking: 'AI 回复中',
    phaseDraining: '收尾中',
    phaseCooldown: '等待中',
    settings: '设置',
    mute: '静音',
    unmute: '取消静音',
    interrupt: '打断',
    regionShot: '框选截图',
    latestShot: '最新画面',
    aiMute: 'AI 静音',
    aiUnmute: '恢复语音',
    typeMode: '打字模式',
    typeModeOn: '打字中',
    bargeIn: '可打断',
    bargeInHint: '启用时，AI 说话中麦克风保持开启，可直接开口打断',
    startCall: '开始通话',
    endCall: '结束通话',
    apiKey: 'Gemini API Key',
    voice: '音色',
    model: '模型',
    style: '风格',
    styleConcise: '简洁',
    styleNormal: '正常',
    styleDetailed: '详细',
    save: '保存',
    preview: '试听',
    emptyHint: '点 📞 开始通话，说出「叫 [角色] 做 [任务]」即可派工',
    connected: '连接完成，可以开始说话',
    callEnded: '通话结束',
    callTimeout: '通话已达 15 分钟上限',
    pendingConfirm: '待确认',
    sent: '已送出',
    cancelled: '已取消',
  },
  plans: {
    panelTitle: 'Plans',
    newPlan: '+ New Plan',
    newPlanTitle: '创建 plan 并指派给 role — 打开表单，一键派发',
    toggleDeletedTitle: '切换显示已删除的 plan（默认隐藏）',
    showDeleted: '显示已删除',
    hideDeleted: '隐藏已删除',
    clear: '清除',
    clearTitle: '隐藏所有已完成 / 失败 / 中止的 plan（软删除 — 可还原）',
    emptyState: '尚无 plan。当 agent 调用 plan() 时，树状结构会出现在这里。',
    clickToExpand: '点击展开',
    clickToCollapse: '点击收合',
    viewOriginalTitle: '查看原始 plan 规格（只读）',
    restoreTitle: '还原此 plan',
    purgeTitle: '永久清除（无法复原）',
    hideTitle: '隐藏此 plan（文件仍在磁盘 — 切换「显示已删除」来还原）',
    doneCount: '完成',
    expected: '预期参与：',
    approveDispatch: '✓ 核准并派发',
    edit: '✏ 编辑',
    discard: '✖ 丢弃',
    abort: '✖ 中止',
    markDoneTitle: '强制将此步骤标为完成（用于 worker 完成但忘记 report_done 时）',
    markDone: '✓ 标为完成',
    dependsOn: '依赖于',
    appendedBy: '附加者',
    unknown: '未知',
    dispatchSummaryTitle: 'Dispatcher 的交接摘要',
    replySummaryTitle: 'Worker 的 report_done 摘要',
    appendedMidFlowTitle: '中途新增于',
    viewModalTitle: 'Plan — 原始规格',
    readOnlyBanner: (status) => `🔒 只读 — plan 状态为 ${status}。中途编辑不会传达至已派发的 worker。`,
    ownerLabel: '拥有者',
    createdLabel: '创建时间',
    approvedLabel: '核准时间',
    statusLabelField: '状态',
    userDescription: '用户描述',
    workflowSelections: 'Workflow 选择',
    stepsCount: (n) => `步骤 (${n})`,
    appendedTag: '已附加',
    dependsOnLabel: '依赖于：',
    close: '关闭',
    statusLabels: {
      pending: '待处理',
      dispatched: '已派发',
      running: '执行中',
      done: '完成',
      failed: '失败',
      skipped: '已跳过',
      approved: '已核准',
      executing: '执行中',
      completed: '已完成',
      aborted: '已中止',
      deleted: '已删除',
    },
  },
  msglog: {
    title: '消息',
    showingSubstantive: '显示有内容的',
    showingAll: '显示全部',
    showAcksTitle: '点击也显示短回复（≤20 字）',
    hideAcksTitle: '点击隐藏短回复',
    clearViewTitle: '清除当前视图（磁盘上的 log 文件不受影响）',
    emptyNoMessages: '尚无消息 — agent 间的 send_message 事件会出现在这里。',
    emptyFiltered: '没有消息符合当前的筛选条件。',
    searchPlaceholder: '搜索消息…',
    clearConfirm: '清除消息？\n\nOK       — 清除内存及磁盘上的 log 文件\nCancel   — 保持不变',
    filterByTeamTitle: '依 team 筛选',
    clearFilterTitle: '清除筛选',
    typeAll: '全部',
    typeReply: '回复',
    typeHandoff: '交接',
    typeBroadcast: '广播',
    filterByTypeTitle: (type) => `依 ${type} 消息筛选`,
    copy: '复制',
    copied: '✓',
    broadcastLabel: '* 广播',
    jumpToParentTitle: (id) => `跳到父消息 #${id}`,
    peekTitle: (role) => `偷看 ${role}`,
    expand: '展开',
    collapse: '收合',
    openFullContent: '📎 开启完整内容',
  },
  tokenChip: {
    budgetTitle: 'Token budget',
    needVerify: '需验证',
    notVerifiedTitle: '未验证 — 点击开始验证',
    unavailableTitle: (err) => `Token budget 无法使用：${err}`,
    notConfiguredTitle: 'Token budget 未配置',
    budgetDetail: (spend, max, pct) => `已用 $${spend} / $${max}（${pct}%）`,
    resetsAt: (time) => `重置时间 ${time}`,
    cycle: (duration) => `${duration} 周期`,
    budgetUnavailable: 'budget 无法使用',
    percentUsed: (pct) => `已用 ${pct}%`,
    percentResets: (pct, reset) => `${pct}% · 重置 ${reset}`,
    modalTitle: 'Token 用量',
    cacheHitRate: 'Cache 命中率',
    assistantMessages: 'Assistant 讯息数',
    noTerminals: '此范围内没有 token 用量的 terminal。',
    modelsInUse: '使用中的 model：',
    rangeToday: '今天',
    rangeWeek: '过去 7 天',
    rangeMonth: '过去 30 天',
    rangeAll: '所有 session',
    loadingHint: '加载中…',
    reloadTitle: '重新加载',
    totalTokensLabel: (range) => `${range} · 总 token`,
    generatedStamp: (time) => `产生于 ${time} · token 量来自 transcript（非计费）`,
  },
  workflows: {
    newButton: '+ 新增',
    loadDefaults: '载入预设…',
    emptyState: '从左侧选择 workflow，或建立一个新的。',
    saveButton: '保存',
    deleteButton: '删除',
    newIdPlaceholder: 'new-workflow-id',
    listEmptyState: '尚无 workflow — 在下方建立一个。',
    editorPlaceholder: '# Workflow 标题\n\n`Scope: 一行描述此 workflow 涵盖的层级`\n\n...',
  },
  consensus: {
    panelTitle: '议题板',
    emptyState: '等 agent 出选项…',
    recommended: '推荐',
    viewDemo: '示意',
    select: '选这个',
    rebut: '反驳',
    rebutPlaceholder: '你的反驳 / 不同意见…',
    ask: '追问',
    askPlaceholder: '你的追问…',
    send: '送出',
    cancel: '取消',
    agent: 'AGENT',
    you: '你',
    reached: '全部定案 — 共识达成',
    reset: '清除',
    demoTitle: '示意预览',
    decisions: '个决定',
    clear: '清除此题',
    requestDemo: '要示意',
    submitSelection: '送出选择',
    check: 'Check',
  },
  proposeTopic: {
    buttonLabel: '＋ 议题',
    placeholder: '向当前 agent 提一个议题…',
    submit: '送出',
    waiting: '等 agent 出选项…',
  },
  presets: {
    menuHeader: '快捷 Presets',
    fabTitle: '快捷 Presets',
    spawnWorker: { label: '建立新角色', prompt: '帮我建立新角色，用 mcp__crew__spawn_worker，roleName：<新名>, cwd：<路径>' },
    showCard: { label: '用卡片说明', prompt: '把你刚才的回答用卡片好好跟我说明（mcp__crew__show_card，用 markdown）：先讲结论，再讲原因和细节，需要时画流程图或比较表。' },
    topicBoard: { label: '建立新议题', prompt: '帮我开一个新的议题，用 mcp__crew__topic_board_push，问题：' },
    plan: { label: '建立计划', prompt: '帮我建一个计划，用 mcp__crew__plan，目标：，步骤：' },
    paneTitle: 'Presets',
    paneHint: '快捷 prompt 面板。点右下角 💭 icon 选 preset → 句子塞进 terminal → 改参数 → Enter。Default presets 展示 crew MCP 功能，不可删除。可新增自订 presets。',
    builtinSection: '内建',
    customSection: '自订',
    builtinBadge: '内建',
    addBtn: '+ 新增 Preset',
    editBtn: '编辑',
    deleteBtn: '删除',
    editTitle: '编辑 Preset',
    addTitle: '新增 Preset',
    fieldLabel: '名称',
    fieldIcon: 'Icon（emoji）',
    fieldPrompt: 'Prompt 句子',
    cancelBtn: '取消',
    saveBtn: '储存',
  },
  annotate: {
    permissionTitle: '需要屏幕录制权限',
    permissionMsg: 'Koolo Deck 需要屏幕录制权限才能截取你的屏幕。点击下方打开系统设置，在「隐私与安全 → 屏幕录制」中启用 Koolo Deck，然后重新启动 app。',
    permissionBtn: '打开系统设置',
    monitorFabLabel: '截取监控区域并询问 agent',
    monitorPrompt: '请用 `crew_capture_region` 截取',
  },
};

const tables: Record<Locale, Strings> = { en, 'zh-TW': zhTW, 'zh-CN': zhCN, vn };

export type { Strings as StringTable };

export function t(): Strings {
  const loc = get(effectiveLocale);
  return tables[loc] || en;
}

export const strings = derived(effectiveLocale, ($loc) => tables[$loc] || en);
