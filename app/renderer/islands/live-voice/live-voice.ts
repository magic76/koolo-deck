/**
 * Gemini Live voice engine — WebSocket to Gemini BidiGenerateContent,
 * AudioWorklet duplex (16 kHz up / 24 kHz down), single tool: assign_task.
 */
import { writable } from 'svelte/store';
import { handleMcpRequest } from '../../mcp.js';
import { dispatchWsInbound } from '../../stores/ws.js';
import { terminals, availableRoles, getScreenText, focusRoleTerminal } from '../../terminal.js';
import { parsePersonaLaunch } from '../../persona-launch.js';
import { setGridSlotRoles, applyGridSpec, getGridSlotRoles } from '../../terminal-grid.js';
import { bumpTerminals } from '../../stores/terminals.js';
import { get as getStore } from 'svelte/store';
import { messages as msglogMessages } from '../msglog/store.js';

const STORAGE_KEY_API = 'crew_deck_gemini_api_key';
const STORAGE_KEY_VOICE = 'crew_deck_live_voice';
const STORAGE_KEY_MODEL = 'crew_deck_live_model';
const STORAGE_KEY_STYLE = 'crew_deck_live_style';
const STORAGE_KEY_CAN_INTERRUPT = 'crew_deck_live_can_interrupt';
const STORAGE_KEY_AI_MUTED = 'crew_deck_live_ai_muted';
const STORAGE_KEY_TYPE_MODE = 'crew_deck_live_type_mode';
const DEFAULT_VOICE = 'Puck';
const DEFAULT_MODEL = 'models/gemini-4-live';
const LIVE_MODELS: [string, string][] = [
  ['models/gemini-4-live', 'Gemini 4 Live (推薦 · 官方原生)'],
  ['models/gemini-3.1-flash-live-preview', '3.1 Flash Live (Preview)'],
];
const LIVE_VOICES: [string, string][] = [
  ['Zephyr', '明亮'], ['Puck', '歡快'], ['Charon', '資訊豐富'], ['Kore', '堅定'],
  ['Fenrir', '興奮'], ['Leda', '年輕'], ['Orus', '堅定'], ['Aoede', '輕快'],
  ['Callirrhoe', '悠閒'], ['Autonoe', '明亮'], ['Enceladus', '氣聲'], ['Iapetus', '清晰'],
  ['Umbriel', '輕鬆'], ['Algieba', '圓潤'], ['Despina', '柔順'], ['Erinome', '清楚'],
  ['Algenib', '沙啞'], ['Rasalgethi', '資訊豐富'], ['Laomedeia', '活潑'], ['Achernar', '柔和'],
  ['Alnilam', '堅定'], ['Schedar', '平穩'], ['Gacrux', '成熟'], ['Pulcherrima', '前進感'],
  ['Achird', '友善'], ['Zubenelgenubi', '隨和'], ['Vindemiatrix', '溫柔'], ['Sadachbia', '生動'],
  ['Sadaltager', '博學'], ['Sulafat', '溫暖'],
];

export type LivePhase = 'idle' | 'connecting' | 'listening' | 'speaking' | 'draining' | 'cooldown';
export interface TranscriptEntry { role: 'user' | 'model' | 'system'; text: string; ts: number; }

export const phase = writable<LivePhase>('idle');
export const transcript = writable<TranscriptEntry[]>([]);
export const errorMessage = writable<string>('');
export const isMuted = writable(false);
export const apiKey = writable<string>('');
export const selectedVoice = writable<string>(DEFAULT_VOICE);
export type LiveStyle = 'concise' | 'normal' | 'detailed';
export const selectedStyle = writable<LiveStyle>('normal');

const STYLE_INSTRUCTIONS: Record<LiveStyle, string> = {
  concise: '【回覆風格：簡潔】每次以一到兩句回答，先講結論，除非追問否則不要展開。',
  normal: '【回覆風格：正常】自然清楚地回答，長度符合問題複雜度。',
  detailed: '【回覆風格：詳細】完整說明背景、步驟與原因，必要時分點講述。',
};

const STYLE_OPTIONS: [LiveStyle, string][] = [
  ['concise', '簡潔'],
  ['normal', '正常'],
  ['detailed', '詳細'],
];

// 情境卡片 · scaffolded explanation. The reasoning lives in these fixed shapes,
// not in the (fast but not-so-smart) voice model. It picks the shape that fits
// the situation, fills the slots from KNOWN facts, and performs them aloud — it
// must not invent root causes, line numbers, or figures.
const SITUATION_CARDS = [
  '【情境卡片】預設一律用「講」的，不要開卡片。只有當使用者「明確要視覺輔助」——例如說「畫張圖 / 畫出來 / 用卡片 / 給我一張卡 / 幫我拆解 / 帶我看一遍 / show me / 視覺化」之類——你才從下列情境挑一個最合適的卡片形狀，先呼叫對應工具、卡片出現後再照卡片內容口頭講。使用者沒有明講要卡片時，即使話題是除錯、log、架構、概念，也一律純口頭回答，絕不主動開卡。真的要開卡時：講話要短、生動、像坐旁邊的資深同事，不是唸文件；缺料的欄位一律傳空字串（畫面顯示「缺料」，你就口頭說「這格我還缺 __」），絕不編造根因、行號或數字。',
  '· 除錯（貼錯誤/log/怎麼壞了）→ show_flow_card，tag="除錯"，steps 依序：症狀 / 我賭是 / 為什麼 / 怎麼驗。賭注只講一條，不要清單。',
  '· 程式導覽（帶我看這段 / 這個 function）→ show_flow_card，tag="導覽"，steps：入口 / 主線 / 關鍵幾行 / 出口。',
  '· Log 解讀（貼一段 log）→ show_flow_card，tag="Log"，steps：這行在喊什麼 / 為何會喊 / 你的下一步。',
  '· 新領域上手（第一次碰某 repo/模組）→ show_flow_card，tag="上手"，steps：這是什麼 / 怎麼跑起來 / 你要碰的 / 別碰的。',
  '· 取捨或兩案比較（A 還是 B、X 跟 Y 差在哪、該選哪個）→ show_faceoff_card，左右各一案，points 列好處與代價，verdict 放你的建議與場景。',
  '· 架構理解（這系統怎麼運作）→ show_blocks_card，blocks 依資料流排：進 / 處理 / 出，最脆或卡點那塊 flag=true。',
  '· 概念解釋（這是什麼意思 / 解釋這個名詞）→ show_bridge_card，like=一個類比、truth=真正機制、boundary=它不保證什麼。',
  '· PR / diff 巡場（丟 PR 連結或 diff）→ show_ledger_card，items 列改動的每一塊，最高風險那塊 risk=true。',
  '· 進度回報（現在到哪了 / 剛做了什麼）→ show_recap_card，rows：做了 / 結果 / 下一步。',
].join(' ');

// 簡報模式 — turn any explanation into a walk-through deck: one slide card at a
// time, narrated, then advance. The single-card modal + per-slide narration give
// natural pacing (the model speaks each slide before calling the next one).
const PRESENT_PROMPT = [
  '【簡報模式】當使用者要你「像簡報 / 投影片一樣，一張一張講解」某個主題時：把它拆成幾張投影片（每張一個小標題 + 2~5 個短重點），然後**呼叫一次 present_deck**，把整份 slides 一起丟出去。',
  '之後 app 會自動放第一張並要你講；你講完一張，app 會自動翻到下一張並提示你講下一張——你只要「講當下這一張、講完停、不要自己呼叫任何工具」，整份會自動一路跑完。每張講短、口語，像站在台上講給人聽，不是唸條列。',
  '【卡片故事模式】如果使用者要你「用卡片講解 / 多張卡片 / 一張一張換卡」而且不同段落適合不同形狀的卡（流程、對比、拆解、前後、帳、總結），改**呼叫一次 start_card_story**開場，然後自己挑最合適的 show_*_card 顯示第一張並口頭講；講完 app 會提示你換下一張，你就再挑一張卡顯示+講，一路自己編排下去，全部講完呼叫 story_done 收尾。跟 present_deck 的差別：present_deck 是同一種投影片、事先排好；卡片故事是你臨場選卡片形狀。',
].join(' ');

export let selectedModel = writable<string>(DEFAULT_MODEL);

export const micLevel = writable<number>(0);
export const callElapsed = writable<number>(0);

const CALL_MAX_MS = 15 * 60 * 1000;
let callStartTs = 0;
let callTimerId: any = null;
export const canInterrupt = writable<boolean>(true);
// AI response audio mute: block playback of the model's spoken audio while
// keeping the streamed text transcript. Toggleable live mid-call.
export const aiAudioMuted = writable<boolean>(false);
// Typing mode: instead of chatting, the assistant composes text from what you
// say and types it into whatever app is frontmost (via clipboard + Cmd+V).
export const typeMode = writable<boolean>(false);

let micLevelTimer: any = null;
function updateMicLevel(rms: number) {
  micLevel.set(rms);
  if (!micLevelTimer) {
    micLevelTimer = setTimeout(() => { micLevel.set(0); micLevelTimer = null; }, 200);
  }
}

let ws: WebSocket | null = null;
let audioContext: AudioContext | null = null;
let micStream: MediaStream | null = null;
let micSource: MediaStreamAudioSourceNode | null = null;
let micChunkUnlisten: (() => void) | null = null; // native mic-chunk event unlisten
let micErrorUnlisten: (() => void) | null = null;
// True when capturing via native cpal (bundled app). That path has NO echo
// cancellation, so barge-in is impossible — the mic hears the AI's own voice
// and self-interrupts. Force half-duplex (mute mic while AI speaks) on it.
let usingNativeMic = false;
let audioNode: AudioWorkletNode | null = null;
let isSetupReady = false;
let isAiResponding = false;
let isModelTurnComplete = true;
let preSetupBuffer: Float32Array[] = [];
const PRE_SETUP_MAX = 32000;
let currentTurnInput = '';
let currentTurnOutput = '';
let currentTurnHadAudio = false;
let pendingMcpRequests = new Map<string, (result: any) => void>();
let mcpIdCounter = 0;
let sessionClosedByUs = false;
// Session resumption + auto-reconnect. Gemini Live caps a single WS session's
// duration and sends `goAway` before closing; without resumption the call dies
// mid-sentence. We enable resumption, stash the latest handle, and on any
// unexpected close rebuild the WS (reusing the live audio) and resume.
let resumeHandle: string | null = null;
let reconnectAttempts = 0;
const MAX_RECONNECT = 5;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let sessionKey = '';
let sessionModel = DEFAULT_MODEL;
let sessionVoice = DEFAULT_VOICE;
let pendingShot: string | null = null; // base64 JPEG queued for the next spoken turn
// Same framed shot, kept for the next message relayed to a role. The model's
// copy (pendingShot) is consumed on the next spoken turn; this one survives so
// it can be written to a file and its path appended to the agent's message —
// the agent then sees exactly what the user framed, not just the voice paraphrase.
let lastRelayShot: string | null = null;
let awaitingShot = false; // waiting for the user to drag a region on screen
let regionUnlisten: (() => void) | null = null;

function tauriInvoke(cmd: string, args?: any): Promise<any> {
  const invoke = (window as any).__TAURI__?.core?.invoke;
  return invoke ? invoke(cmd, args) : Promise.reject(new Error('Tauri not available'));
}

function appendTranscript(role: TranscriptEntry['role'], text: string) {
  if (!text) return;
  transcript.update((arr) => [...arr, { role, text, ts: Date.now() }].slice(-200));
}

function setPhase(p: LivePhase) { phase.set(p); }

// ─── PCM helpers ────────────────────────────────────────────────────────────
function floatTo16BitPCM(input: Float32Array, gain = 1.1): ArrayBuffer {
  const buf = new ArrayBuffer(input.length * 2);
  const view = new DataView(buf);
  for (let i = 0; i < input.length; i++) {
    const s = Math.max(-1, Math.min(1, input[i] * gain));
    view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
  }
  return buf;
}

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, Math.min(i + chunk, bytes.length))));
  }
  return btoa(bin);
}

function base64ToFloat32(b64: string): Float32Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const view = new DataView(bytes.buffer);
  const n = Math.floor(bin.length / 2);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = view.getInt16(i * 2, true) / 32768;
  return out;
}

// ─── AudioWorklet player ────────────────────────────────────────────────────
class LiveAudioPlayer {
  node: AudioWorkletNode;
  micFrameHandler: ((samples: Float32Array) => void) | null = null;
  isPlaying = false;
  // Mirrors the worklet capture gate so the native mic path (which doesn't feed
  // the worklet) can apply the same half-duplex muting.
  captureEnabled = true;

  constructor(ctx: AudioContext) {
    this.node = new AudioWorkletNode(ctx, 'crew-live-audio', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
    });
    this.node.port.onmessage = (e) => {
      const m = e.data || {};
      if (m.type === 'mic-frame' && this.micFrameHandler) {
        this.micFrameHandler(new Float32Array(m.samples));
        if (m.rms !== undefined) updateMicLevel(Number(m.rms));
      } else if (m.type === 'output-started') {
        this.isPlaying = true;
      } else if (m.type === 'output-drained') {
        this.isPlaying = false;
        if (ws && ws.readyState === WebSocket.OPEN) {
          setPhase('listening');
          this.setCaptureEnabled(true);
        }
      }
    };
    this.node.connect(ctx.destination);
  }
  connectMic(src: MediaStreamAudioSourceNode) { src.connect(this.node); }
  setMicFrameHandler(fn: (s: Float32Array) => void) { this.micFrameHandler = fn; }
  setCaptureEnabled(en: boolean) { this.captureEnabled = en; this.node.port.postMessage({ type: 'capture', enabled: en }); }
  markTurnComplete() { this.node.port.postMessage({ type: 'turn-complete' }); }
  playChunk(f32: Float32Array, rate = 24000) {
    if (!f32.length) return;
    if (audioContext && audioContext.state !== 'running') {
      console.warn('[Live] playChunk while AudioContext state =', audioContext.state);
      audioContext.resume().catch(() => {});
    }
    const copy = f32 instanceof Float32Array ? f32 : new Float32Array(f32);
    this.node.port.postMessage({ type: 'output', samples: copy.buffer, sampleRate: rate }, [copy.buffer]);
  }
  stopAll() { this.node.port.postMessage({ type: 'clear-output' }); }
  get activeSources() { return this.isPlaying ? [true] : []; }
}

let audioPlayer: LiveAudioPlayer | null = null;

// ─── System prompt ──────────────────────────────────────────────────────────
function getSessionContext(): string {
  const parts: string[] = [];

  const terms = [...terminals.values()].filter((t: any) => t.role && t.ws?.readyState === WebSocket.OPEN);
  if (terms.length) {
    const lines = terms.slice(0, 10).map((t: any) => {
      const status = t.taskStartedAt && (!t.taskEndedAt || t.taskEndedAt < t.taskStartedAt) ? 'busy' : 'idle';
      const task = t.lastTask ? ` · ${t.lastTask}` : '';
      return `  ${t.role} (${status}${task})`;
    });
    parts.push(`【Active agents】\n${lines.join('\n')}`);
  }

  if (availableRoles.length) {
    const roleNames = availableRoles.slice(0, 20).map((r: any) => r.role).join(', ');
    parts.push(`【Assignable roles】${roleNames}`);
  }

  const msgs = getStore(msglogMessages) || [];
  if (msgs.length) {
    const recent = msgs.slice(-6)
      .map((m: any) => `[${m.from} → ${m.to}] ${(m.rawContent || m.content || '').slice(0, 150)}`)
      .join('\n');
    parts.push(`【Recent messages】\n${recent}`);
  }

  if (!parts.length) return '';
  const ctx = `\n\n【Koolo Deck Session 背景】\n${parts.join('\n\n')}\n\n此段只供理解背景；以使用者最新口頭指令為最高優先。`;
  console.log('[Live] session context', ctx.length, 'chars:\n', ctx);
  return ctx;
}

function buildSystemPrompt(): string {
  const styleKey = (function() {
    let s: LiveStyle = 'normal';
    selectedStyle.subscribe((v) => { s = v; })();
    return s;
  })();
  const styleInstruction = STYLE_INSTRUCTIONS[styleKey];
  if (getStore(typeMode)) {
    return [
      'You are Koolo Deck\'s live voice dictation assistant in TYPING MODE.',
      'The user has focused a text field in another app and wants you to write text into it for them.',
      'For everything the user says, compose a clean, polished version of what they want written (fix grammar and phrasing, keep their meaning and language), then call type_text with the final text.',
      'Do NOT read the composed text back aloud and do NOT chat. After type_text returns, say only a two-word confirm like "好了". NEVER press Enter as part of typing — the user reads it first.',
      'Only when the user, after reading, explicitly says to send it ("送出", "按 enter", "發出去", "send"), call press_enter — never in the same turn as type_text.',
      'If the user is clearly asking a question or talking to you rather than dictating (e.g. "你覺得呢", "取消", "改成..."), respond briefly by voice and, when they want a revision, call type_text again with the corrected text.',
      'Never call send_message or other agent tools in typing mode unless the user explicitly asks to message a Koolo Deck role.',
    ].join(' ');
  }
  return [
    'You are Koolo Deck\'s live voice assistant.',
    'Answer naturally, accurately, and concisely in the user\'s language.',
    'The final answer must always be spoken as AUDIO.',
    styleInstruction,
    SITUATION_CARDS,
    PRESENT_PROMPT,
    'For ordinary questions, conversation, or explanations, answer directly without tools.',
    'When the user asks to send a message, instruction, or task to a specific role (e.g. "叫 dev 做...", "tell reviewer to...", "send this to builder..."),',
    'call send_message with the role name and the exact message text. Do NOT restate the message before calling it — call the tool directly.',
    'ALWAYS begin the message text with a short parenthetical marking the source/context — where the user was looking or which page/role/thing they were referring to when they spoke — so the recipient knows where it came from, e.g. "（語音轉述，在看 admin 建活動頁）修一下 Step 4 的排版" or "（語音轉述）幫我 rebase 一下". Keep it to a few words. If there is no clear context, use "（語音轉述）".',
    'RELAY SOP (opt-out): after send_message returns, the full text is shown as a card and AUTO-SENDS shortly unless the user cancels. Give ONE brief spoken notice that the message is queued — the role plus a short gist, e.g. "送給 dev：修 login，已排程". Do NOT announce the countdown or how to cancel, do NOT read the message back word by word, and do NOT wait for a spoken confirmation — sending is automatic.',
    'NEVER attach an image on your own initiative. An image being available — a screenshot the user framed, or any other image they supplied — is not permission to send it. Omit attach_image (it defaults to false) unless the user EXPLICITLY asks for the image to go along, e.g. "把截圖也傳給他", "附上那張圖", "send him the picture". A user pointing at something on screen while talking is context for YOU, not an attachment request.',
    'If the user says "cancel", "不要", "取消", or asks to modify, call cancel_send IMMEDIATELY to stop the auto-send, then (if they want changes) call send_message again with the revised text.',
    'Only if the user asks to send right away ("馬上送", "送出", "現在送") call confirm_send to skip the countdown. Otherwise never call confirm_send — the countdown sends on its own.',
    'read_agent_output is the DEFAULT way to answer anything about a role. Use it whenever the user asks what a role is doing, working on, or has been up to, and also for vague asks like "看 manager 的訊息", "manager 的記錄", "manager 在幹嘛", "唸一下 dev" — the user almost always means the role\'s own work log, not who it talked to. It returns that role\'s conversation transcript in plain prose; read it aloud and summarize.',
    'read_agent_messages is the NARROW case: only when the user explicitly asks who a role communicated WITH — "manager 跟誰說了什麼", "他們之間的對話", "誰回了 dev". If the user just names a role without asking about inter-agent communication, use read_agent_output instead.',
    'You CAN see the screen: call capture_screen whenever the user asks about what is on screen or a role\'s current visual state ("看一下", "現在長怎樣", "幫我看 <role> 現在的畫面", "最新的狀況"), or when reading text is not enough (a stuck prompt, an error, layout). Pass a role to bring its terminal into view first. After it returns, the screenshot is already in your input — describe what you actually see; never claim you cannot see the screen.',
    'When the user asks about team status or what everyone is doing, call check_status to get a summary, then report by voice.',
    'When the user asks to see, lay out, or arrange specific roles on screen together, call arrange_grid with the role names in the order they said. Pass mode="replace" (default) when they name the full set they want ("我要看 builder 跟 qa", "版面切成 dev reviewer", "只留 dev"); pass mode="add" when they want to also show more without dropping the current ones ("把 reviewer 也放上來", "再塞 qa 進來", "加上 builder"). After it returns, give ONE short spoken confirm naming the roles now shown — do not describe slots or layout specs.',
    'When the user wants to LOOK AT one role — "切到 dev", "換到 qa", "打開 reviewer", "switch to builder" — call switch_role with that one name, then confirm by saying just the role name. Use arrange_grid instead when they name several roles to see at once. switch_role only changes what is on screen; it does not message the role.',
    'If a role name is unclear, ask a short clarifying question instead of guessing.',
    'Do not call tools for casual chat, questions, or when no role is mentioned.',
  ].join(' ');
}

// ─── Tools ──────────────────────────────────────────────────────────────────
interface PendingMessage { role: string; message: string; attachImage: boolean; }
let pendingMessage: PendingMessage | null = null;

// ── Relay SOP: show-card-then-auto-send ─────────────────────────────
// Standard flow for every message the voice model relays to a role: the
// full text is shown as a card and sent automatically after a short
// countdown UNLESS the user cancels (Cancel button, or saying 取消/不要
// which routes the model to cancel_send). This is opt-out by design —
// the model must NOT wait for a spoken "confirm". See buildSystemPrompt.
export interface StagedSend { role: string; message: string; hasShot: boolean; secondsLeft: number; }
export const stagedSend = writable<StagedSend | null>(null);
const AUTO_SEND_SECS = 4;
let autoSendTimer: ReturnType<typeof setInterval> | null = null;

function clearAutoSend() {
  if (autoSendTimer !== null) { clearInterval(autoSendTimer); autoSendTimer = null; }
}

// Show the card and arm the countdown. At zero, perform the actual send.
function startAutoSend(role: string, message: string, hasShot: boolean) {
  clearAutoSend();
  let left = AUTO_SEND_SECS;
  stagedSend.set({ role, message, hasShot, secondsLeft: left });
  appendTranscript('system', `📝 待送 → ${role}: ${message}${hasShot ? '（附圖）' : ''}（${left}s 後自動送出）`);
  autoSendTimer = setInterval(() => {
    left -= 1;
    if (left > 0) { stagedSend.update((c) => (c ? { ...c, secondsLeft: left } : c)); return; }
    clearAutoSend();
    void performSend();
  }, 1000);
}

// Cancel the pending auto-send (Cancel button or voice cancel_send).
export function cancelStagedSend(): void { handleCancelSend(); }

// An available image is NOT consent to send it. The user has to ask for it, so
// the relay only attaches when the model passes attach_image — otherwise one
// framed screenshot would silently ride along with every later message.
async function handleSendMessage(role: string, message: string, attachImage = false): Promise<string> {
  if (!role) return '錯誤：未指定角色';
  if (!message) return '錯誤：未指定訊息';
  const hasShot = attachImage && !!lastRelayShot;
  pendingMessage = { role, message, attachImage: hasShot };
  startAutoSend(role, message, hasShot);
  const shotNote = hasShot ? ' Mention 附圖.' : '';
  return `Staged for ${role}; the card is shown and it auto-sends shortly. Give ONE brief spoken notice that the message is queued — the role plus a few-word gist, e.g. "送給 dev：修 login，已排程".${shotNote} Do NOT announce the countdown or how to cancel, do NOT read the full message back, and do NOT wait for confirmation.`;
}

// The actual send. Called by the countdown, or immediately via confirm_send
// ("send now"). Persists a framed screenshot and appends its path so the
// agent can open the exact image the user saw.
async function performSend(): Promise<string> {
  clearAutoSend();
  stagedSend.set(null);
  if (!pendingMessage) return '沒有待送的訊息';
  const { role, message, attachImage } = pendingMessage;
  pendingMessage = null;
  try {
    await handleMcpRequest({ type: 'spawn_worker', roleName: role });
    const inst = [...terminals.values()].find((t: any) => t.role === role && t.ws?.readyState === WebSocket.OPEN);
    if (!inst?.ws) return `已啟動 ${role} 但找不到連線`;
    // Guarantee a source marker: the model is instructed to prefix a
    // （context）paren, but it's not reliable, so if the message doesn't already
    // start with one, prepend a plain voice tag. Without this the recipient
    // can't tell a relayed transcription from a typed message.
    let text = /^\s*[（(]/.test(message) ? message : `（語音轉述）${message}`;
    let attached = false;
    if (attachImage && lastRelayShot) {
      try {
        const saved = await tauriInvoke('save_shot_to_paste', { args: { data: lastRelayShot } });
        if (saved?.ok && saved.path) {
          // Append to `text`, not `message` — the latter has no source prefix.
          text = `${text}\n\n[附圖] 使用者提供的圖片在此，請打開查看：${saved.path}`;
          attached = true;
        }
      } catch { /* fall through — send text-only rather than fail the whole relay */ }
      lastRelayShot = null;
    }
    const id = `live-${++mcpIdCounter}`;
    const promise = new Promise<string>((resolve) => {
      pendingMcpRequests.set(id, (r) => resolve(r));
      setTimeout(() => { if (pendingMcpRequests.has(id)) { pendingMcpRequests.delete(id); resolve('timeout'); } }, 8000);
    });
    inst.ws.send(JSON.stringify({ __mcp: true, id, type: 'write_to_terminal', role, text }));
    await promise;
    appendTranscript('system', `✅ 已送出 → ${role}: ${message}${attached ? '（含圖片）' : ''}`);
    return `Message sent successfully to ${role}.${attached ? ' The image the user asked to include was attached as a file path for the agent to open.' : ''} Tell the user it has been sent.`;
  } catch (e) {
    return `傳送失敗：${(e as Error).message}`;
  }
}

// "Send now" — skip the remaining countdown. Called when the user asks to
// send immediately ("馬上送", "送出"); otherwise the countdown handles it.
async function handleConfirmSend(): Promise<string> {
  if (!pendingMessage) return '沒有待送的訊息';
  return performSend();
}

function handleCancelSend(): string {
  clearAutoSend();
  stagedSend.set(null);
  if (pendingMessage) {
    appendTranscript('system', `❌ 已取消 → ${pendingMessage.role}: ${pendingMessage.message}`);
    pendingMessage = null;
    return '已取消，請說要修改的內容';
  }
  return '沒有待送的訊息';
}

type RoleCli = 'claude' | 'codex' | 'opencode' | 'agy';

// Which CLI backs a role, from its startCommand. The existing OpenCode and
// Codex checks stay intact; Agy is recognized by its parsed executable because
// its transcript format is not verified.
function cliForRole(role: string): RoleCli {
  const want = roleKey(role);
  const cfg = availableRoles.find((r: any) => roleKey(r.role) === want);
  const cmd = String(cfg?.startCommand || '').toLowerCase();
  if (cmd.includes('opencode')) return 'opencode';
  if (cmd.includes('codex')) return 'codex';
  if (parsePersonaLaunch(cmd)?.cli === 'agy') return 'agy';
  return 'claude';
}

// Resolve the role's current session id + which CLI to read it from. Prefers
// the live terminal instance (freshest), then the persisted per-CLI maps that
// survive a reload. Tries the startCommand's CLI first, then the others, so a
// role whose command doesn't name the CLI still resolves.
async function sessionFor(role: string): Promise<{ cli: RoleCli; id: string } | null> {
  const want = roleKey(role);
  const guess = cliForRole(role);
  const liveField = (c: RoleCli) => {
    if (c === 'opencode') return 'openCodeSessionId';
    if (c === 'codex') return 'codexSessionId';
    if (c === 'claude') return 'claudeSessionId';
    return undefined;
  };
  for (const t of terminals.values()) {
    const inst = t as any;
    const field = liveField(guess);
    if (field && roleKey(inst.role) === want && inst[field]) {
      return { cli: guess, id: inst[field] };
    }
  }
  const maps = await new Promise<Record<string, any>>((resolve) => {
    try {
      chrome.storage.local.get(
        ['roleClaudeSessions', 'roleCodexSessions', 'roleOpencodeSessions', 'roleAgySessions'],
        (r: any) => resolve(r || {}),
      );
    } catch { resolve({}); }
  });
  const mapFor: Record<RoleCli, string> = {
    claude: 'roleClaudeSessions',
    codex: 'roleCodexSessions',
    opencode: 'roleOpencodeSessions',
    agy: 'roleAgySessions',
  };
  // Agy has no verified on-disk reader. Only use its confirmed ID and never
  // fall through to another CLI's map, which could point at a Claude transcript.
  const order: RoleCli[] = guess === 'agy'
    ? ['agy']
    : [guess, ...(['claude', 'codex', 'opencode'] as RoleCli[]).filter((c) => c !== guess)];
  for (const cli of order) {
    const map = maps[mapFor[cli]] || {};
    const hit = Object.keys(map).find((k) => roleKey(k) === want);
    if (hit) return { cli, id: map[hit] };
  }
  return null;
}

// What a role has been working on. Reads Claude Code's own session transcript
// rather than the terminal screen: Claude Code is a full-screen TUI, so the
// xterm buffer is mostly spinner frames, box-drawing borders and \r overdraw —
// worthless to read aloud. The transcript gives clean prose turns. Falls back
// to the screen only when there's no transcript (non-Claude shell, or Claude
// hasn't reported its session id yet).
// Keep the NEWEST `budget` characters, not the oldest. Reading a role's work
// is almost always about what it just said, and the transcript tail can run
// tens of thousands of chars (30 turns of a busy manager ≈ 26k). The old
// `slice(0, 2000)` kept the OLDEST 2000 and dropped the recent turns — the
// exact content the user asked about. Trim to a line boundary so a spoken
// entry isn't cut mid-word.
const READ_OUTPUT_BUDGET = 8000;
function keepNewest(text: string, budget: number): string {
  if (text.length <= budget) return text;
  let cut = text.length - budget;
  const nl = text.indexOf('\n', cut);
  if (nl >= 0 && nl - cut < 300) cut = nl + 1;
  return text.slice(cut);
}

async function handleReadAgentOutput(role: string, lines: number): Promise<string> {
  if (!role) return '錯誤：未指定角色';
  const api = (window as any).crewDeckAPI;
  // Unified reader: resolves the right CLI (Claude / Codex / OpenCode / Agy).
  // Agy has no verified transcript reader, so an empty result falls back below.
  const sess = await sessionFor(role);
  if (sess && api?.readRoleConversation) {
    try {
      const r = await api.readRoleConversation({
        cli: sess.cli,
        sessionId: sess.id,
        count: Math.min(Math.max(lines || 10, 1), 60),
      });
      const entries = r?.entries;
      if (Array.isArray(entries) && entries.length) {
        const out = entries
          .map((e: any) => `${e.role === 'user' ? '使用者' : role}：${String(e.text || '').trim()}`)
          .join('\n\n');
        return keepNewest(out, READ_OUTPUT_BUDGET);
      }
    } catch { /* fall through to the screen buffer */ }
  }
  // No readable store (plain shell, or the session id is missing) — the xterm
  // buffer is messy but still better than nothing; keep its newest lines too.
  const text = getScreenText(role, lines || 50);
  if (!text) return `找不到 ${role} 的記錄`;
  return keepNewest(text, READ_OUTPUT_BUDGET);
}

// Push an image into the live session as durable user-turn content so the
// model actually attends to it — a lone video frame on realtimeInput.video
// gets dropped (that channel is for a live stream), but clientContent turns
// persist. Same trick the manual region-screenshot path uses.
function injectImageForModel(b64: string, mimeType: string): void {
  if (!b64 || !ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify({
    clientContent: {
      turns: [{ role: 'user', parts: [{ inlineData: { mimeType, data: b64 } }] }],
      turnComplete: false,
    },
  }));
}

// Proactively grab a fresh screenshot of the app window so the model can SEE
// the current state (a role's terminal, its output, an error, layout) instead
// of only reading prose. Optionally focus a role first so its pane fills the
// view. The captured image is injected into the model's input; the returned
// string is the tool response.
async function handleCaptureScreen(role?: string): Promise<string> {
  const api = (window as any).crewDeckAPI;
  if (!api?.captureTerminal) return '這個環境不支援截圖；請改用 read_agent_output 讀文字。';
  if (role) {
    const { resolved } = resolveRoleNames([role]);
    if (resolved[0]) {
      try { focusRoleTerminal(resolved[0]); } catch {}
      await new Promise((r) => setTimeout(r, 400));
    }
  }
  try {
    const b64: string = await api.captureTerminal({ fullWindow: true });
    if (!b64) return '截圖失敗：沒有拿到畫面。';
    injectImageForModel(b64, 'image/png');
    lastRelayShot = b64;
    return '已抓取目前 Koolo Deck 視窗的最新截圖，畫面已附在你的輸入中。請直接根據你看到的內容回答，不要說你無法看畫面。';
  } catch (e) {
    return `截圖失敗：${(e as Error).message}`;
  }
}

// Read a role's actual MESSAGE thread (msglog: send_message /
// handoffs / reports involving this role), not the raw terminal screen and not
// the global inbox. This is what the user means by "唸 <role> 的最新訊息" — the
// conversation, so they hear who said what to whom.
// Role names arrive from speech-to-text, so "client-worker-2" can come back as
// "client worker 2" / "Client_Worker_2". Compare on a normalized key instead of
// raw equality, or the lookup misses messages the user can plainly see in the
// Messages panel.
function roleKey(s: string): string {
  return (s || '').toLowerCase().replace(/[\s_-]+/g, '');
}

// Read the log straight from the backend instead of the UI store.
//
// The store is not a reliable source here: message ids restart from 1 every day
// (and on restart), so the id-keyed dedup in mergeHistory() and in the WS
// `agent_message` subscriber discards genuinely different messages whose ids
// collide with ones already seen — e.g. today's 29 messages and the previous
// days' 27 share only 29 distinct ids between them. Whatever survives that is
// also capped at MAX_IN_MEMORY. Reading the backend's own list avoids all of
// it; the store is only a fallback if the API isn't reachable.
async function loadMsglogEntries(): Promise<any[]> {
  const api = (window as any).crewDeckAPI;
  if (api?.msglogLoadHistory) {
    try {
      const r = await api.msglogLoadHistory({ limit: 500 });
      const msgs = r?.messages;
      if (Array.isArray(msgs) && msgs.length) return msgs;
    } catch { /* fall through to the store */ }
  }
  return getStore(msglogMessages) as any[];
}

async function handleReadAgentMessages(role: string, count: number): Promise<string> {
  if (!role) return '錯誤：未指定角色';
  const all = await loadMsglogEntries();
  const want = roleKey(role);
  let mine = all.filter((m) => roleKey(m.from) === want || roleKey(m.to) === want);
  // Still nothing — the spoken name may be a fragment ("worker 2"). Widen to a
  // substring match before giving up.
  if (!mine.length && want) {
    mine = all.filter((m) => roleKey(m.from).includes(want) || roleKey(m.to).includes(want));
  }
  if (!mine.length) {
    const known = [...new Set(all.flatMap((m) => [m.from, m.to]))].filter(Boolean).slice(0, 12);
    return known.length
      ? `${role} 目前沒有訊息紀錄。目前有訊息的對象：${known.join('、')}`
      : `${role} 目前沒有訊息紀錄（訊息紀錄是空的）`;
  }
  const take = mine.slice(-(count > 0 ? count : 5));
  const lines = take.map((m) => {
    const secs = Math.max(0, Math.floor((Date.now() - m.timestamp) / 1000));
    const ago = secs < 60 ? `${secs}s前` : secs < 3600 ? `${Math.floor(secs / 60)}分前` : `${Math.floor(secs / 3600)}時前`;
    const body = (m.rawContent || m.content || '').trim();
    return `[${ago}] ${m.from} → ${m.to}：${body}`;
  });
  return keepNewest(lines.join('\n'), READ_OUTPUT_BUDGET);
}

function handleCheckStatus(roleFilter?: string): string {
  const terms = [...terminals.values()].filter((t: any) => t.role && t.ws?.readyState === WebSocket.OPEN);
  if (!terms.length) return '目前沒有 agent 在線';
  const filtered = roleFilter ? terms.filter((t: any) => t.role === roleFilter) : terms;
  if (roleFilter && !filtered.length) return `找不到角色 ${roleFilter}`;
  const lines = filtered.slice(0, 15).map((t: any) => {
    const busy = t.taskStartedAt && (!t.taskEndedAt || t.taskEndedAt < t.taskStartedAt);
    const status = busy ? '忙碌' : '閒置';
    const task = t.lastTask ? ` · ${t.lastTask}` : '';
    const ctx = t.contextPercent ? ` · ctx ${t.contextPercent}%` : '';
    return `${t.role} (${status}${task}${ctx})`;
  });
  return lines.join('\n');
}

// ─── 情境卡片 ─────────────────────────────────────────────────────────────────
// A family of situation cards, each with its own shape (flow / faceoff / blocks
// / bridge / ledger / recap). The voice model picks the shape that fits, fills
// the slots from KNOWN facts, and narrates aloud. Reuses the existing CardModal
// (html escape hatch) via a local `card:show` — no backend round-trip. The HTML
// styling lives in cardShell so every shape reads as one system.
function escHtml(s: string): string {
  return String(s || '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function slotText(v: any): { html: string; empty: boolean } {
  const s = v == null ? '' : String(v);
  return s.trim() ? { html: escHtml(s), empty: false } : { html: '（這格還缺料）', empty: true };
}

// Shared page chrome + all shape styles, so builders emit only markup.
function cardShell(tag: string, title: string, inner: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><style>
  :root{--ground:#FBF7F0;--surface:#FFFDF8;--surface2:#F0E9DB;--ink:#26221B;--soft:#5B5244;--faint:#8A806E;--line:#E0D6C4;--spark:#C9791B;--spark-wash:#FBEED7;--scaffold:#2C7C74}
  @media(prefers-color-scheme:dark){:root{--ground:#1B1E27;--surface:#232733;--surface2:#232733;--ink:#ECE7DC;--soft:#ADA595;--faint:#7A7364;--line:#2F3440;--spark:#F2A93C;--spark-wash:#2A2415;--scaffold:#57BDB1}}
  *{box-sizing:border-box;margin:0}
  body{font-family:-apple-system,BlinkMacSystemFont,"PingFang TC","Noto Sans TC",system-ui,sans-serif;background:var(--ground);color:var(--ink);padding:26px 30px;line-height:1.5}
  .tag{font-size:11px;letter-spacing:.18em;text-transform:uppercase;color:var(--scaffold);font-weight:700}
  h1{font-size:20px;margin:4px 0 20px;font-weight:700}
  .slot{font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:var(--scaffold);font-weight:700}
  .empty{color:var(--faint);font-style:italic}
  /* flow */
  .flow{position:relative;padding-left:4px}
  .flow::before{content:"";position:absolute;left:9px;top:16px;bottom:24px;width:2px;background:var(--line)}
  .beat{display:flex;gap:15px;align-items:flex-start;padding:9px 0;position:relative}
  .dot{width:12px;height:12px;border-radius:50%;background:var(--scaffold);flex:none;margin-top:4px;box-shadow:0 0 0 3px var(--ground);z-index:1}
  .beat.last .dot{background:var(--spark);box-shadow:0 0 0 3px var(--ground),0 0 12px var(--spark)}
  .bd{flex:1;min-width:0}.beat.last .slot{color:var(--spark)}
  .txt{font-size:15px;margin-top:3px}
  /* faceoff */
  .faceoff{display:grid;grid-template-columns:1fr auto 1fr;gap:12px}
  .opt{background:var(--surface2);border:1px solid var(--line);border-radius:12px;padding:14px}
  .oname{font-weight:700;font-size:15px;margin-bottom:8px}
  .pt{font-size:13px;color:var(--soft);margin-top:4px}
  .vs{display:grid;place-items:center;color:var(--spark);font-weight:700;font-size:13px}
  .verdict{margin-top:14px;padding:12px 14px;border-radius:10px;background:var(--spark-wash);border-left:3px solid var(--spark);font-size:14px}
  /* blocks */
  .blocks{display:flex;align-items:stretch;gap:8px;flex-wrap:wrap}
  .blk{flex:1;min-width:110px;background:var(--surface2);border:1px solid var(--line);border-radius:12px;padding:14px 10px;text-align:center}
  .blk.flag{border-color:var(--spark);background:var(--spark-wash)}
  .bt{font-size:10px;letter-spacing:.14em;text-transform:uppercase;color:var(--faint);display:block}
  .blk.flag .bt{color:var(--spark)}
  .bn{font-weight:700;font-size:15px;margin-top:5px}
  .bgap{align-self:center;color:var(--faint);font-size:18px}
  /* bridge */
  .bridge{display:grid;grid-template-columns:1fr auto 1fr;gap:10px;align-items:center}
  .span{background:var(--surface2);border:1px solid var(--line);border-radius:12px;padding:14px}
  .span.truth{border-color:var(--spark);background:var(--spark-wash)}
  .pl{font-size:10px;letter-spacing:.14em;text-transform:uppercase;color:var(--scaffold);display:block;margin-bottom:5px}
  .span.truth .pl{color:var(--spark)}
  .val{font-weight:600;font-size:15px}
  .cross{display:grid;place-items:center;color:var(--faint);font-size:20px}
  .bound{margin-top:14px;font-size:13px;color:var(--soft)}
  /* ledger */
  .ledger{display:flex;flex-direction:column;gap:7px}
  .li{display:flex;align-items:center;gap:10px;padding:10px 13px;border-radius:9px;background:var(--surface2);border:1px solid var(--line);font-size:14px}
  .li.risk{background:var(--spark-wash);border-color:var(--spark);border-left:3px solid var(--spark)}
  .mk{color:var(--scaffold);font-family:ui-monospace,monospace}
  .li.risk .mk{color:var(--spark)}
  .rflag{margin-left:auto;font-size:10px;letter-spacing:.12em;text-transform:uppercase;color:var(--spark);font-weight:700}
  /* recap */
  .recap{display:flex;flex-direction:column}
  .rrow{display:grid;grid-template-columns:80px 1fr;gap:12px;padding:10px 0;border-bottom:1px solid var(--line)}
  .rrow:last-child{border-bottom:none}
  .rk{font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:var(--scaffold);font-weight:700}
  .rrow:last-child .rk{color:var(--spark)}
  .rv{font-size:14.5px}
  /* slide */
  .slide-pts{display:flex;flex-direction:column;gap:13px;margin-top:4px}
  .slide-row{display:flex;gap:12px;align-items:flex-start;font-size:16.5px;line-height:1.5}
  .slide-bul{color:var(--spark);font-weight:700;flex:none}
  .slide-prog{position:fixed;bottom:16px;right:22px;font-size:12px;letter-spacing:.12em;color:var(--faint);font-family:ui-monospace,monospace}
  </style></head><body><div class="tag">${escHtml(tag)}</div><h1>${escHtml(title)}</h1>${inner}</body></html>`;
}

// Fire a card locally (CardModal in islands/card-modal subscribes to card:show)
// and return the spoken-follow-through instruction for the model.
function pushCard(tag: string, title: string, inner: string, narrateHint: string): string {
  const html = cardShell(tag, title, inner);
  dispatchWsInbound(JSON.stringify({ type: 'card:show', html, title, role: 'voice' }));
  appendTranscript('system', `▨ ${tag}｜${title}`);
  return `Card is now on screen. ${narrateHint} Keep it short and vivid, match the card, do not read the labels.`;
}

const asArr = (v: any): any[] => (Array.isArray(v) ? v : []);

function handleFlowCard(args: any): string {
  const steps = asArr(args?.steps);
  if (!steps.length) return 'No steps given — pass a steps array of {label,text}.';
  const inner = `<div class="flow">` + steps.map((s: any, i: number) => {
    const last = i === steps.length - 1 ? ' last' : '';
    const t = slotText(s?.text);
    return `<div class="beat${last}"><span class="dot"></span><div class="bd"><div class="slot">${escHtml(String(s?.label || ''))}</div><div class="txt${t.empty ? ' empty' : ''}">${t.html}</div></div></div>`;
  }).join('') + `</div>`;
  return pushCard(String(args?.tag || '流程'), String(args?.title || '流程'), inner,
    'Now narrate the steps in order.');
}

function handleFaceoffCard(args: any): string {
  const side = (o: any) => {
    const pts = asArr(o?.points).map((p: any) => `<div class="pt">${escHtml(String(p || ''))}</div>`).join('');
    return `<div class="opt"><div class="oname">${escHtml(String(o?.name || '?'))}</div>${pts}</div>`;
  };
  const verdict = args?.verdict && String(args.verdict).trim()
    ? `<div class="verdict">${escHtml(String(args.verdict))}</div>` : '';
  const inner = `<div class="faceoff">${side(args?.left)}<div class="vs">VS</div>${side(args?.right)}</div>${verdict}`;
  return pushCard(String(args?.tag || '取捨'), String(args?.title || '兩案對決'), inner,
    'Now walk both sides then give your recommendation.');
}

function handleBlocksCard(args: any): string {
  const blocks = asArr(args?.blocks);
  if (!blocks.length) return 'No blocks given — pass a blocks array of {label,name,flag}.';
  const inner = `<div class="blocks">` + blocks.map((b: any, i: number) => {
    const flag = b?.flag ? ' flag' : '';
    const cell = `<div class="blk${flag}"><span class="bt">${escHtml(String(b?.label || ''))}</span><span class="bn">${escHtml(String(b?.name || ''))}</span></div>`;
    return i < blocks.length - 1 ? cell + `<span class="bgap">→</span>` : cell;
  }).join('') + `</div>`;
  return pushCard(String(args?.tag || '架構'), String(args?.title || '架構鳥瞰'), inner,
    'Now trace the data flow and call out the weak/bottleneck block.');
}

function handleBridgeCard(args: any): string {
  const like = slotText(args?.like), truth = slotText(args?.truth);
  const bound = args?.boundary && String(args.boundary).trim()
    ? `<div class="bound">邊界：${escHtml(String(args.boundary))}</div>` : '';
  const inner = `<div class="bridge"><div class="span"><span class="pl">像</span><span class="val${like.empty ? ' empty' : ''}">${like.html}</span></div><div class="cross">⇒</div><div class="span truth"><span class="pl">其實是</span><span class="val${truth.empty ? ' empty' : ''}">${truth.html}</span></div></div>${bound}`;
  return pushCard(String(args?.tag || '概念'), String(args?.title || '概念拆解'), inner,
    'Now give the analogy, then the real mechanism, then the boundary.');
}

function handleLedgerCard(args: any): string {
  const items = asArr(args?.items);
  if (!items.length) return 'No items given — pass an items array of {text,risk}.';
  const inner = `<div class="ledger">` + items.map((it: any) => {
    const risk = it?.risk ? ' risk' : '';
    const flag = it?.risk ? `<span class="rflag">盯這</span>` : '';
    const mk = it?.risk ? '!' : '~';
    return `<div class="li${risk}"><span class="mk">${mk}</span>${escHtml(String(it?.text || ''))}${flag}</div>`;
  }).join('') + `</div>`;
  return pushCard(String(args?.tag || 'PR'), String(args?.title || 'PR 巡場'), inner,
    'Now say what changed and which block to watch.');
}

function handleRecapCard(args: any): string {
  const rows = asArr(args?.rows);
  if (!rows.length) return 'No rows given — pass a rows array of {key,value}.';
  const inner = `<div class="recap">` + rows.map((r: any) => {
    const v = slotText(r?.value);
    return `<div class="rrow"><span class="rk">${escHtml(String(r?.key || ''))}</span><span class="rv${v.empty ? ' empty' : ''}">${v.html}</span></div>`;
  }).join('') + `</div>`;
  return pushCard(String(args?.tag || '進度'), String(args?.title || '進度回報'), inner,
    'Now report what you did, the result, and the next step.');
}

// One presentation slide (title + bullets + optional N/total). The voice model
// calls it once per slide and narrates each before advancing — turns any
// explanation into a deck it walks through card by card.
// Active narrated deck, driven by the presentation loop in onWsMessage.
let deck: { slides: { title: string; points: string[] }[]; tag: string; idx: number } | null = null;

// Auto-orchestrated card story — the generic version of the deck loop. Here
// the model picks which of the 6 card shapes to show next on each turn
// (deck pre-bakes uniform slides; story chooses live). Same turnComplete
// driver: after the model narrates a card, the app nudges it to either show
// the next card or call story_done. STORY_MAX_CARDS caps a runaway loop.
const STORY_MAX_CARDS = 12;
let storyMode: { topic: string; shown: number } | null = null;

function buildSlideInner(points: string[], step: number, total: number): string {
  const rows = points.map((p) => `<div class="slide-row"><span class="slide-bul">▸</span><span>${escHtml(String(p || ''))}</span></div>`).join('');
  const prog = step && total ? `<div class="slide-prog">${step} / ${total}</div>` : '';
  return `<div class="slide-pts">${rows}</div>${prog}`;
}

function showSlide(tag: string, title: string, points: string[], step: number, total: number): void {
  const html = cardShell(tag, title, buildSlideInner(points, step, total));
  dispatchWsInbound(JSON.stringify({ type: 'card:show', html, title, role: 'voice' }));
  appendTranscript('system', `▨ ${tag}｜${title}${total ? ` (${step}/${total})` : ''}`);
}

// Single slide (manual) — one card, model narrates it.
function handleSlideCard(args: any): string {
  const points = asArr(args?.points).map((p: any) => String(p || ''));
  showSlide(String(args?.tag || '簡報'), String(args?.title || ''), points, Number(args?.step) || 0, Number(args?.total) || 0);
  return 'Slide is on screen. Narrate it now — conversational, not reading bullets. Keep it short.';
}

// Whole deck — hands-free narrated walkthrough. Called ONCE; the app renders
// slide 1 and asks the model to narrate, then AUTO-advances on each turnComplete
// (see the presentation loop in onWsMessage). A tool-driven agent loop: the
// model only narrates the current slide, the app drives the pacing.
function handlePresentDeck(args: any): string {
  const slides = asArr(args?.slides)
    .map((s: any) => ({ title: String(s?.title || ''), points: asArr(s?.points).map((p: any) => String(p || '')) }))
    .filter((s) => s.title || s.points.length);
  if (!slides.length) return 'No slides given — pass slides: [{title, points[]}].';
  deck = { slides, tag: String(args?.tag || '簡報'), idx: 0 };
  const s = slides[0];
  showSlide(deck.tag, s.title, s.points, 1, slides.length);
  return `Presentation started — slide 1 of ${slides.length} is on screen. Narrate THIS slide now (title + points), conversational and short, like presenting on stage. Say only this slide's narration, then STOP — do NOT call any tool. The app auto-advances to the next slide when you finish speaking.`;
}

// Arm card-story mode: model then shows the first card and narrates it; the
// turnComplete loop in onWsMessage nudges it forward until it calls story_done.
function handleStartCardStory(args: any): string {
  const topic = String(args?.topic || '').trim();
  storyMode = { topic, shown: 0 };
  deck = null; // the two loops are mutually exclusive
  return `Card-story mode ON${topic ? ` for "${topic}"` : ''}. Show the FIRST card now by calling whichever show_*_card shape fits this point (flow / faceoff / blocks / bridge / ledger / recap), then narrate it aloud — conversational and short. When you finish speaking I'll prompt you for the next card. Keep going card by card; call story_done once you've covered the whole topic.`;
}

function handleStoryDone(): string {
  storyMode = null;
  return 'Card story finished. Give a one-line wrap-up and stop.';
}

async function handleToolCall(name: string, args: any, callId: string): Promise<string> {
  if (name === 'present_deck') return handlePresentDeck(args);
  if (name === 'start_card_story') return handleStartCardStory(args);
  if (name === 'story_done') return handleStoryDone();
  if (name === 'show_slide') return handleSlideCard(args);
  if (name === 'show_flow_card') return handleFlowCard(args);
  if (name === 'show_faceoff_card') return handleFaceoffCard(args);
  if (name === 'show_blocks_card') return handleBlocksCard(args);
  if (name === 'show_bridge_card') return handleBridgeCard(args);
  if (name === 'show_ledger_card') return handleLedgerCard(args);
  if (name === 'show_recap_card') return handleRecapCard(args);
  if (name === 'send_message') {
    return handleSendMessage(String(args.role || ''), String(args.message || ''), args.attach_image === true);
  }
  if (name === 'confirm_send') {
    return handleConfirmSend();
  }
  if (name === 'cancel_send') {
    return handleCancelSend();
  }
  if (name === 'read_agent_output') {
    return handleReadAgentOutput(String(args.role || ''), Number(args.lines || 50));
  }
  if (name === 'read_agent_messages') {
    return handleReadAgentMessages(String(args.role || ''), Number(args.count || 5));
  }
  if (name === 'capture_screen') {
    return handleCaptureScreen(args.role ? String(args.role) : undefined);
  }
  if (name === 'check_status') {
    return handleCheckStatus(args.role ? String(args.role) : undefined);
  }
  if (name === 'type_text') {
    return handleTypeText(String(args.text || ''));
  }
  if (name === 'press_enter') {
    return handlePressEnter();
  }
  if (name === 'arrange_grid') {
    return handleArrangeGrid(Array.isArray(args.roles) ? args.roles : [], args.mode === 'add' ? 'add' : 'replace');
  }
  if (name === 'switch_role') {
    return handleSwitchRole(String(args.role || ''));
  }
  return `未知工具：${name}`;
}

// One tool call start to finish: run it, log both sides, and ALWAYS answer.
//
// Gemini Live holds the turn until it has a functionResponse for every
// functionCall it sent, so a tool that throws does not surface as an error —
// the voice just goes silent and stays that way. Nothing recovers it either:
// the socket is still healthy, so no reconnect fires. Turning the throw into a
// result string keeps that from happening and lets the model say what broke.
async function runToolCall(name: string, args: any, callId: string): Promise<void> {
  let resultText: string;
  try {
    resultText = await handleToolCall(name, args, callId);
  } catch (e) {
    console.error('[live-voice] tool threw', name, args, e);
    resultText = `工具 ${name} 執行失敗：${(e as Error)?.message || String(e)}。`
      + ' Tell the user this tool failed, in one short line. Do not retry it.';
  }
  let argSummary: string;
  try { argSummary = JSON.stringify(args).slice(0, 100); } catch { argSummary = '…'; }
  appendTranscript('system', `→ ${name}(${argSummary})`);
  appendTranscript('system', `← ${resultText.slice(0, 200)}`);
  sendToolResponse(callId, resultText);
}

// Pick a grid spec (colon-separated columns, each value = stacked slots)
// for N panes. Mirrors setTermInGrid's small-N mapping, extends for larger.
function specForCount(n: number): string {
  if (n <= 1) return '1';
  if (n === 2) return '1:1';
  if (n === 3) return '1:2';
  if (n === 4) return '2:2';
  if (n === 5) return '2:3';
  if (n === 6) return '3:3';
  const left = Math.ceil(n / 2);
  return `${left}:${n - left}`;
}

// Resolve spoken role names to canonical ones from availableRoles
// (case-insensitive, de-duped). Returns matched + unmatched.
//
// Falls back to the `roleKey` normalization before giving up: names arrive
// from speech-to-text, so `rp-fe` comes back as "RP FE" / "rp fe" / "Rp_Fe"
// and an equality test on the raw string misses a role the user can see on
// screen. Same normalizer handleReadAgentMessages already uses — voice
// navigation fails the same way reading did, for the same reason.
function resolveRoleNames(roles: string[]): { resolved: string[]; missing: string[] } {
  const known = availableRoles.map((r: any) => r.role);
  const resolved: string[] = [];
  const missing: string[] = [];
  for (const r of (roles || []).map((x) => String(x || '').trim()).filter(Boolean)) {
    const hit = known.find((k: string) => k.toLowerCase() === r.toLowerCase())
      ?? known.find((k: string) => roleKey(k) === roleKey(r));
    if (hit) { if (!resolved.includes(hit)) resolved.push(hit); }
    else if (!missing.includes(r)) missing.push(r);
  }
  return { resolved, missing };
}

// Spawn a terminal for any role that isn't already running.
async function ensureRoleTerminals(roles: string[]): Promise<void> {
  for (const role of roles) {
    const live = [...terminals.values()].find((t: any) => t.role === role);
    if (!live) {
      try { await handleMcpRequest({ type: 'spawn_worker', roleName: role }); } catch {}
    }
  }
}

// Render `finalRoles` (already resolved + de-duped) into the grid.
function renderGrid(finalRoles: string[]): void {
  setGridSlotRoles(finalRoles);
  applyGridSpec(specForCount(finalRoles.length));
  bumpTerminals();
  appendTranscript('system', `▦ 版面：${finalRoles.join(' · ')}`);
}

// Show roles in the grid. mode 'replace' = exactly these; 'add' = append to
// what's already shown.
async function handleArrangeGrid(roles: string[], mode: 'replace' | 'add'): Promise<string> {
  const { resolved, missing } = resolveRoleNames(roles);
  if (!resolved.length) return `找不到角色：${missing.join('、') || '（空）'}`;
  const miss = missing.length ? ` (找不到：${missing.join('、')})` : '';

  if (mode === 'add') {
    const merged = getGridSlotRoles().filter(Boolean);
    const added: string[] = [];
    for (const role of resolved) {
      if (!merged.includes(role)) { merged.push(role); added.push(role); }
    }
    if (!added.length) {
      return `${resolved.join(', ')} already on screen.${miss} Give ONE short spoken confirm that they are already shown.`;
    }
    await ensureRoleTerminals(added);
    renderGrid(merged);
    return `Added: ${added.join(', ')}. Now showing: ${merged.join(', ')}.${miss} Give ONE short spoken confirm naming the roles just added. Do not mention slots or specs.`;
  }

  await ensureRoleTerminals(resolved);
  renderGrid(resolved);
  return `Grid now shows exactly: ${resolved.join(', ')}.${miss} Give ONE short spoken confirm naming the roles now on screen. Do not mention slots or specs.`;
}

// `spawn_worker` returns once the request is acknowledged, not once the
// terminal exists in the renderer's `terminals` map — focusing straight after
// it would miss a role that is on its way in. Try immediately, then poll, so
// an already-running role costs nothing and a fresh one still lands.
async function focusRoleWhenReady(role: string, timeoutMs = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (focusRoleTerminal(role)) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, 150));
  }
}

// Bring one role's terminal to the front — the spoken form of clicking its
// tab. Starts the role if it has no terminal yet, so "切到 qa" behaves the
// same whether or not qa is already running.
//
// The confirm is deliberately just the role name: the user is looking at the
// screen while they say it, so they can already see whether it worked, and a
// sentence read back is slower than the switch itself.
async function handleSwitchRole(role: string): Promise<string> {
  const { resolved, missing } = resolveRoleNames([role]);
  const target = resolved[0];
  if (!target) {
    const known = availableRoles.map((r: any) => r.role).join(', ');
    return `找不到角色「${missing[0] || role}」。現有角色：${known || '（無）'}。`
      + ' Ask the user which of these they meant. Do NOT guess and do NOT switch.';
  }
  await ensureRoleTerminals([target]);
  if (!await focusRoleWhenReady(target)) {
    appendTranscript('system', `▸ 切到 ${target} 失敗`);
    return `Could not open a terminal for ${target}. Say so in one short line.`;
  }
  appendTranscript('system', `▸ 切到 ${target}`);
  return `Switched to ${target}. Confirm with the role name alone, e.g. "${target}". Nothing else.`;
}

async function handlePressEnter(): Promise<string> {
  if (!lastTargetApp) {
    appendTranscript('system', '⏎ 沒有目標 app — 先點一下輸入框。');
    return 'No target field. Ask the user to click the input field first.';
  }
  try {
    await tauriInvoke('press_enter', { args: { target: lastTargetApp } });
    appendTranscript('system', `⏎ 已送出 → ${lastTargetApp}`);
    return `Pressed Enter in ${lastTargetApp}. Confirm in two words, e.g. "送了".`;
  } catch (e) {
    const msg = (e as Error).message || String(e);
    if (msg.includes('accessibility-denied')) {
      appendTranscript('system', '⏎ 缺少「輔助使用」權限，無法按 Enter。');
      return 'Cannot press Enter — missing Accessibility permission.';
    }
    appendTranscript('system', `⏎ 送出失敗：${msg}`);
    return `Enter failed: ${msg}`;
  }
}

// Typing mode remembers the last app you focused that wasn't Crew Deck, so a
// paste can jump back to it even while you're looking at the voice panel.
let lastTargetApp = '';
let targetPollId: any = null;
// Crew Deck's own frontmost process name, captured on the first poll (typing
// mode is toggled from the panel, so Crew Deck is frontmost then). Hardcoding
// "Crew Deck" fails in the dev build whose process is named "app".
let selfAppName = '';

async function pollFrontmostOnce() {
  try {
    const name = await tauriInvoke('get_frontmost_app');
    if (!name || typeof name !== 'string') return;
    if (!selfAppName) { selfAppName = name; return; } // first reading = us
    if (name !== selfAppName && !name.includes('Koolo Deck') && !name.includes('Crew Deck')) {
      lastTargetApp = name;
    }
  } catch { /* non-Tauri env */ }
}

function startTargetPoll() {
  if (targetPollId) return;
  selfAppName = '';
  void pollFrontmostOnce();
  targetPollId = setInterval(() => { void pollFrontmostOnce(); }, 700);
}

function stopTargetPoll() {
  if (targetPollId) { clearInterval(targetPollId); targetPollId = null; }
}

async function handleTypeText(text: string): Promise<string> {
  if (!text.trim()) return '沒有可輸入的文字';
  if (!lastTargetApp) {
    appendTranscript('system', '⌨️ 還不知道要打到哪 — 先點一下目標 app 的輸入框，再說一次。');
    return 'No target field yet. Ask the user to click the target input field first, then repeat.';
  }
  try {
    await tauriInvoke('type_text', { args: { text, target: lastTargetApp } });
    appendTranscript('system', `⌨️ 已輸入 → ${lastTargetApp}：${text}`);
    return `Typed into ${lastTargetApp}'s focused field. Tell the user it's done in two words, e.g. "好了".`;
  } catch (e) {
    const msg = (e as Error).message || String(e);
    if (msg.includes('accessibility-denied')) {
      appendTranscript('system', '⌨️ 缺少「輔助使用」權限，無法輸入。請到系統設定勾選 Koolo Deck 後重試。');
      tauriInvoke('open_accessibility_settings').catch(() => {});
      return 'Cannot type — the app lacks macOS Accessibility permission. Tell the user to enable it in System Settings › Privacy › Accessibility, then retry.';
    }
    appendTranscript('system', `⌨️ 輸入失敗：${msg}`);
    return `Typing failed: ${msg}`;
  }
}

function sendToolResponse(callId: string, output: string) {
  if (ws?.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({
      toolResponse: { functionResponses: [{ id: callId, response: { output } }] },
    }));
  }
}

function handleMcpResult(id: string, result: any, isError = false) {
  const cb = pendingMcpRequests.get(id);
  if (cb) {
    pendingMcpRequests.delete(id);
    cb(isError ? { error: String(result) } : result);
  }
}

// ─── WebSocket message handler ──────────────────────────────────────────────
async function onWsMessage(event: MessageEvent) {
  let msg: any;
  try {
    if (event.data instanceof Blob) msg = JSON.parse(await event.data.text());
    else msg = JSON.parse(event.data);
  } catch { return; }

  // Session deadline — the server is about to close THIS connection. Don't end
  // the call: let onclose resume via the handle so the conversation continues
  // on a fresh connection. sessionClosedByUs stays false so reconnect fires.
  if (msg.goAway || msg.go_away) {
    appendTranscript('system', '🔄 伺服器時段切換，接回中…');
    return;
  }

  // Resumption handle — stash the newest so a reconnect can resume this session.
  const sru = msg.sessionResumptionUpdate || msg.session_resumption_update;
  if (sru) {
    if (sru.resumable && (sru.newHandle || sru.new_handle)) {
      resumeHandle = sru.newHandle || sru.new_handle;
    }
    return;
  }

  // Setup complete
  if (msg.setupComplete || msg.setup_complete) {
    isSetupReady = true;
    activityOpen = false; // a fresh socket carries no open turn from the old one
    silenceSinceTs = 0;
    reconnectAttempts = 0; // a clean setup means the (re)connection is healthy
    errorMessage.set(''); // clear any transient error from the dropped connection
    setPhase('listening');
    if (!callStartTs) startCallTimer(); // keep the original clock across reconnects
    flushPreSetupAudio();
    appendTranscript('system', '✓ 連線完成，可以開始說話');
    return;
  }

  // Tool call (assign_task)
  const tc = msg.toolCall || msg.tool_call;
  if (tc?.functionCalls) {
    for (const call of tc.functionCalls) {
      const name = call.name || call.functionName;
      const args = call.args || call.parameters || {};
      const callId = call.id || `tc-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      await runToolCall(name, args, callId);
    }
    return;
  }

  // MCP result (write_to_terminal)
  if (msg.__mcp && msg.id) {
    handleMcpResult(msg.id, msg.data || msg.result, msg.error);
    return;
  }

  // Server content
  const sc = msg.serverContent || msg.server_content;
  if (!sc) return;

  if (sc.interrupted) {
    audioPlayer?.stopAll();
    isAiResponding = false;
    isModelTurnComplete = true;
    deck = null; // user barged in → stop the presentation loop
    storyMode = null; // …and the card-story loop
    setPhase('listening');
    audioPlayer?.setCaptureEnabled(true);
    return;
  }

  const inputT = sc.inputTranscription || sc.input_transcription;
  if (inputT?.text) {
    currentTurnInput += String(inputT.text);
  }

  const outputT = sc.outputTranscription || sc.output_transcription;
  if (outputT?.text) {
    currentTurnOutput += String(outputT.text);
  }

  const modelTurn = sc.modelTurn || sc.model_turn;
  if (modelTurn?.parts) {
    isAiResponding = true;
    isModelTurnComplete = false;
    const muted = getStore(aiAudioMuted);
    setPhase('speaking');
    // When AI audio is muted there is no playback, so keep the mic fully open
    // (no echo risk). On the native mic (no echo cancel) barge-in self-interrupts,
    // so force half-duplex. Only the echo-cancelled Web Audio path honors canInterrupt.
    const capture = muted ? true : (usingNativeMic ? false : getStore(canInterrupt));
    // Shutting the mic with a turn still open would strand it: no further frames
    // arrive, so nothing can reach the silence timer that would close it, and
    // every later `beginActivity` short-circuits on the stale flag.
    if (!capture && activityOpen) endActivity();
    audioPlayer?.setCaptureEnabled(capture);
    for (const part of modelTurn.parts) {
      const inline = part.inlineData || part.inline_data;
      if (inline?.data) {
        // Infra-level block: drop the model's audio chunk entirely when muted —
        // never decode or enqueue it. The text transcript still streams above.
        if (!muted) {
          const mime = String(inline.mimeType || inline.mime_type || '');
          const rateMatch = /rate=(\d+)/i.exec(mime);
          const rate = rateMatch ? Number(rateMatch[1]) || 24000 : 24000;
          const f32 = base64ToFloat32(inline.data);
          audioPlayer?.playChunk(f32, rate);
          currentTurnHadAudio = true;
        }
      }
      const fc = part.functionCall || part.function_call;
      if (fc) {
        const name = fc.name || fc.functionName;
        const args = fc.args || fc.parameters || {};
        const callId = fc.id || `fc-${Date.now()}`;
        await runToolCall(name, args, callId);
      }
      if (part.text && !part.thought) appendTranscript('model', part.text);
    }
  }

  const turnDone = sc.turnComplete || sc.turn_complete;
  if (turnDone) {
    isModelTurnComplete = true;
    audioPlayer?.markTurnComplete();
    if (currentTurnInput.trim()) appendTranscript('user', currentTurnInput.trim());
    if (currentTurnOutput.trim()) {
      appendTranscript('model', currentTurnOutput.trim());
      if (!currentTurnHadAudio && !getStore(aiAudioMuted)) {
        console.warn('[Live] turnComplete with transcript but no audio chunks received');
      }
    }
    console.log('[Live] turnComplete', {
      hadAudio: currentTurnHadAudio,
      ctxState: audioContext?.state,
      stillPlaying: Boolean(audioPlayer?.activeSources.length),
    });
    const stillPlaying = audioPlayer?.activeSources.length;
    setPhase(stillPlaying ? 'draining' : 'listening');
    if (!stillPlaying) audioPlayer?.setCaptureEnabled(true);
    currentTurnInput = '';
    currentTurnOutput = '';
    currentTurnHadAudio = false;

    // Presentation loop: the model just finished narrating the current slide.
    // Flip to the next one and prompt it to narrate that — a tool-driven agent
    // loop that walks the whole deck hands-free. Barge-in clears `deck` above.
    if (deck) {
      if (deck.idx < deck.slides.length - 1) {
        deck.idx += 1;
        const s = deck.slides[deck.idx];
        const n = deck.slides.length;
        showSlide(deck.tag, s.title, s.points, deck.idx + 1, n);
        const pts = s.points.length ? `重點：${s.points.join('；')}。` : '';
        const tail = deck.idx === n - 1 ? '這是最後一張，講完做一句話收尾。' : '講完停、不要呼叫任何工具。';
        if (ws?.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({
            clientContent: {
              turns: [{ role: 'user', parts: [{ text: `（簡報系統：畫面已切到第 ${deck.idx + 1}/${n} 張「${s.title}」。${pts}請只口頭講這一張，口語、簡短。${tail}）` }] }],
              turnComplete: true,
            },
          }));
        }
      } else {
        deck = null; // last slide narrated → presentation done
      }
    } else if (storyMode) {
      // Card-story loop: the model just narrated a card. Nudge it to show the
      // next card (its choice of shape) or wrap up. Cap guards a runaway loop.
      storyMode.shown += 1;
      if (storyMode.shown >= STORY_MAX_CARDS) {
        const topic = storyMode.topic;
        storyMode = null;
        if (ws?.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({
            clientContent: {
              turns: [{ role: 'user', parts: [{ text: `（卡片故事系統：已達 ${STORY_MAX_CARDS} 張上限${topic ? `，主題「${topic}」` : ''}。請給一句話收尾、不要再換卡。）` }] }],
              turnComplete: true,
            },
          }));
        }
      } else if (ws?.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({
          clientContent: {
            turns: [{ role: 'user', parts: [{ text: `（卡片故事系統：你剛講完第 ${storyMode.shown} 張卡片。若還有沒講到的重點，呼叫一個 show_*_card 換下一張最合適的卡再口頭講解；若整個主題都講完了，呼叫 story_done 並給一句收尾。口語、簡短。）` }] }],
            turnComplete: true,
          },
        }));
      }
    }
  }
}

function flushPreSetupAudio() {
  if (!preSetupBuffer.length) return;
  for (const chunk of preSetupBuffer) sendAudioChunk(chunk);
  preSetupBuffer = [];
}

// ─── Manual voice activity ──────────────────────────────────────────────────
//
// The session runs with `automaticActivityDetection` disabled, so the server no
// longer decides when the user starts and stops talking — this client does, and
// audio sent outside an open activity window is ignored.
//
// Barge-in is the reason. `activityStart` interrupts whatever the model is
// saying at that instant, which server VAD cannot do here: the bundled app
// captures through native cpal with no echo cancellation, so the mic is held
// shut while the AI speaks and the user's voice never reaches the server to be
// detected in the first place. A deliberate gesture (`interruptAi`) opens the
// window instead, and the model stops mid-word.
let activityOpen = false;
let silenceSinceTs = 0;
// Above this RMS a frame counts as speech. Matches the level the screenshot
// flush below already treats as speech onset, one notch lower so the turn opens
// slightly before the image rides out.
const SPEECH_RMS = 0.015;
// Quiet for this long ends the turn. Server VAD used to do this; too short
// clips the user mid-sentence, too long leaves them waiting for a reply.
const SILENCE_END_MS = 900;

function beginActivity(): void {
  if (activityOpen || !ws || ws.readyState !== WebSocket.OPEN || !isSetupReady) return;
  activityOpen = true;
  silenceSinceTs = 0;
  ws.send(JSON.stringify({ realtimeInput: { activityStart: {} } }));
}

function endActivity(): void {
  activityOpen = false;
  silenceSinceTs = 0;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify({ realtimeInput: { activityEnd: {} } }));
}

function sendAudioChunk(samples: Float32Array) {
  if (!samples.length || !ws || ws.readyState !== WebSocket.OPEN || !isSetupReady) return;

  let energy = 0;
  for (let i = 0; i < samples.length; i++) energy += samples[i] * samples[i];
  const rms = Math.sqrt(energy / samples.length);

  // Speech opens the turn; a long enough gap closes it. Frames arriving before
  // any speech are dropped rather than streamed, so an open mic in a quiet room
  // never holds a turn open waiting for a sentence that isn't coming.
  if (rms > SPEECH_RMS) {
    silenceSinceTs = 0;
    beginActivity();
  } else if (activityOpen) {
    const now = Date.now();
    if (!silenceSinceTs) silenceSinceTs = now;
    else if (now - silenceSinceTs >= SILENCE_END_MS) { endActivity(); return; }
  } else {
    return;
  }

  // Flush a queued region screenshot on speech onset, so the image rides with
  // the user's next spoken turn (not on a silent frame). Gemini Live takes the
  // image as a media chunk just before the audio of the same turn.
  if (pendingShot) {
    if (rms > 0.02) {
      const img = pendingShot;
      pendingShot = null;
      // A lone still frame on realtimeInput.video gets dropped — that channel is
      // for a live video *stream*. Inject the image as durable turn content via
      // clientContent (turnComplete:false) so it stays in context when VAD
      // completes this spoken turn, and the model actually attends to it.
      ws.send(JSON.stringify({
        clientContent: {
          turns: [{ role: 'user', parts: [{ inlineData: { mimeType: 'image/jpeg', data: img } }] }],
          turnComplete: false,
        },
      }));
      appendTranscript('system', '🖼 截圖已隨語音送出');
    }
  }
  const pcm = floatTo16BitPCM(samples);
  const b64 = arrayBufferToBase64(pcm);
  ws.send(JSON.stringify({
    realtimeInput: { audio: { mimeType: 'audio/pcm;rate=16000', data: b64 } },
  }));
}

function startCallTimer() {
  callStartTs = Date.now();
  callElapsed.set(0);
  if (callTimerId) clearInterval(callTimerId);
  callTimerId = setInterval(() => {
    const elapsed = Date.now() - callStartTs;
    callElapsed.set(elapsed);
    if (elapsed >= CALL_MAX_MS) {
      appendTranscript('system', '⏰ 通話已達 15 分鐘上限，自動結束');
      endLiveSession();
    }
  }, 1000);
}

function stopCallTimer() {
  if (callTimerId) { clearInterval(callTimerId); callTimerId = null; }
  callStartTs = 0;
  callElapsed.set(0);
}

export function formatElapsed(ms: number): string {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  const sec = s % 60;
  return `${m}:${String(sec).padStart(2, '0')}`;
}

export function getCallRemainingMs(): number {
  if (!callStartTs) return CALL_MAX_MS;
  return Math.max(0, CALL_MAX_MS - (Date.now() - callStartTs));
}

// ─── Public API ─────────────────────────────────────────────────────────────
export async function loadSettings() {
  const r = await chrome.storage.local.get([STORAGE_KEY_API, STORAGE_KEY_VOICE, STORAGE_KEY_MODEL, STORAGE_KEY_STYLE, STORAGE_KEY_CAN_INTERRUPT, STORAGE_KEY_AI_MUTED, STORAGE_KEY_TYPE_MODE]) as any;
  apiKey.set(r[STORAGE_KEY_API] || '');
  selectedVoice.set(r[STORAGE_KEY_VOICE] || DEFAULT_VOICE);
  // A saved model that left the list (e.g. 2.0 Flash Live, retired) falls back to the default.
  const savedModel = r[STORAGE_KEY_MODEL];
  selectedModel.set(LIVE_MODELS.some(([id]) => id === savedModel) ? savedModel : DEFAULT_MODEL);
  selectedStyle.set(r[STORAGE_KEY_STYLE] || 'normal');
  canInterrupt.set(r[STORAGE_KEY_CAN_INTERRUPT] !== false);
  aiAudioMuted.set(r[STORAGE_KEY_AI_MUTED] === true);
  typeMode.set(r[STORAGE_KEY_TYPE_MODE] === true);
  if (r[STORAGE_KEY_TYPE_MODE] === true) startTargetPoll();
}

export async function saveApiKey(key: string) {
  await chrome.storage.local.set({ [STORAGE_KEY_API]: key });
  apiKey.set(key);
}

export async function saveVoice(v: string) {
  await chrome.storage.local.set({ [STORAGE_KEY_VOICE]: v });
  selectedVoice.set(v);
}

export async function saveModel(m: string) {
  await chrome.storage.local.set({ [STORAGE_KEY_MODEL]: m });
  selectedModel.set(m);
}

export async function saveStyle(s: LiveStyle) {
  await chrome.storage.local.set({ [STORAGE_KEY_STYLE]: s });
  selectedStyle.set(s);
}

export async function saveCanInterrupt(v: boolean) {
  await chrome.storage.local.set({ [STORAGE_KEY_CAN_INTERRUPT]: v });
  canInterrupt.set(v);
}

// Toggle AI response audio mute live. Persisted so the choice survives calls.
// Enabling it flushes any audio already queued so the silence is immediate,
// and re-opens the mic since there is nothing to echo against.
export function setAiAudioMuted(v: boolean) {
  aiAudioMuted.set(v);
  chrome.storage.local.set({ [STORAGE_KEY_AI_MUTED]: v });
  if (v) {
    audioPlayer?.stopAll();
    audioPlayer?.setCaptureEnabled(true);
  }
}

// Toggle typing mode. On enable, ping the OS Accessibility check so the system
// permission prompt shows up front (the synthetic Cmd+V needs it).
export async function setTypeMode(v: boolean) {
  typeMode.set(v);
  chrome.storage.local.set({ [STORAGE_KEY_TYPE_MODE]: v });
  if (v) startTargetPoll(); else { stopTargetPoll(); lastTargetApp = ''; }
  // The system prompt is only read at session start, so nudge an already-open
  // session to switch behavior live via a context turn.
  if (ws?.readyState === WebSocket.OPEN) {
    const note = v
      ? '（系統：已切換到打字模式。把我接下來說的話潤飾成成品文字，用 type_text 打進我目前聚焦的輸入框，不要唸出來，只回「好了」。）'
      : '（系統：已離開打字模式，恢復一般語音助手。）';
    ws.send(JSON.stringify({
      clientContent: { turns: [{ role: 'user', parts: [{ text: note }] }], turnComplete: false },
    }));
  }
  if (v) {
    try {
      const ok = await tauriInvoke('check_accessibility');
      if (ok === false) {
        appendTranscript('system', '⌨️ 打字模式需要「輔助使用」權限。請到系統設定 → 隱私權與安全性 → 輔助使用 勾選 Koolo Deck，然後重試。');
        tauriInvoke('open_accessibility_settings').catch(() => {});
      }
    } catch { /* non-Tauri env */ }
  }
}

export async function startLiveSession() {
  if (ws) return;
  // Create and unlock AudioContext synchronously inside the click gesture
  // BEFORE any `await`, otherwise Safari/WKWebView drops user activation
  // and leaves playback suspended during the first AI turn.
  const ctx = new AudioContext({ sampleRate: 48000 });
  const resumePromise = ctx.resume().catch(() => {});

  const r = await chrome.storage.local.get([STORAGE_KEY_API]) as any;
  const key: string = r[STORAGE_KEY_API] || '';
  if (!key) {
    ctx.close().catch(() => {});
    errorMessage.set('請先在設定填入 Gemini API Key');
    return;
  }
  errorMessage.set('');
  transcript.set([]);
  sessionClosedByUs = false;
  isMuted.set(false);
  setPhase('connecting');

  try {
    audioContext = ctx;
    await resumePromise;
    await audioContext.audioWorklet.addModule(new URL('./live-audio-worklet.js', import.meta.url));
    audioPlayer = new LiveAudioPlayer(audioContext);
    // Prime CoreAudio output path with a 1-sample silent buffer so output
    // hardware is awake before the first model audio chunk arrives.
    try {
      const silent = audioContext.createBuffer(1, 1, audioContext.sampleRate);
      const src = audioContext.createBufferSource();
      src.buffer = silent;
      src.connect(audioContext.destination);
      src.start();
    } catch {}

    const listen = (window as any).__TAURI__?.event?.listen;
    usingNativeMic = !!listen;
    if (listen) {
      // Bundled app: the tauri:// scheme is a non-secure context, so
      // navigator.mediaDevices is undefined. Capture the mic natively (Rust
      // cpal) and receive 16 kHz mono frames as mic-chunk events instead.
      let silentFrames = 0;
      let warnedZeroMic = false;
      micErrorUnlisten = await listen('mic-error', (e: any) => {
        errorMessage.set(`麥克風失敗：${e?.payload || 'unknown'}`);
      });
      micChunkUnlisten = await listen('mic-chunk', (event: any) => {
        const samples = event.payload instanceof Float32Array
          ? event.payload
          : new Float32Array(event.payload);
        // Half-duplex gate: drop mic while the AI is speaking (no echo cancel
        // on the native path), matching the worklet's capture gate.
        if (audioPlayer && audioPlayer.captureEnabled === false) return;
        if (!isSetupReady) {
          if (preSetupBuffer.length < PRE_SETUP_MAX) preSetupBuffer.push(samples);
          return;
        }
        let sum = 0;
        let peak = 0;
        for (let i = 0; i < samples.length; i++) {
          const s = samples[i];
          sum += s * s;
          const a = Math.abs(s);
          if (a > peak) peak = a;
        }
        if (peak === 0) {
          silentFrames += 1;
          if (!warnedZeroMic && silentFrames >= 60) {
            warnedZeroMic = true;
            appendTranscript('system', '⚠️ 麥克風輸入全為靜音（請檢查系統設定 → 隱私權與安全性 → 麥克風權限，或改用已簽章的 Koolo Deck.app）');
          }
        } else {
          silentFrames = 0;
        }
        updateMicLevel(Math.sqrt(sum / samples.length));
        sendAudioChunk(samples);
      });
      await tauriInvoke('start_microphone');
      if (audioContext.state !== 'running') {
        await audioContext.resume().catch(() => {});
      }
    } else {
      // Browser / dev over http://localhost (a secure context): Web Audio API.
      micStream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      micSource = audioContext.createMediaStreamSource(micStream);
      micSource.connect(audioPlayer.node);
      audioPlayer.setMicFrameHandler((samples) => {
        if (!isSetupReady) {
          if (preSetupBuffer.length < PRE_SETUP_MAX) preSetupBuffer.push(samples);
          return;
        }
        sendAudioChunk(samples);
      });
    }
  } catch (e) {
    cleanupAudio();
    errorMessage.set(`麥克風/Audio 失敗：${(e as Error).message}`);
    setPhase('idle');
    return;
  }

  let model = DEFAULT_MODEL;
  let voice = DEFAULT_VOICE;
  const unsubM = selectedModel.subscribe((v) => { model = v; });
  const unsubV = selectedVoice.subscribe((v) => { voice = v; });
  unsubM(); unsubV();
  sessionKey = key;
  sessionModel = model;
  sessionVoice = voice;
  resumeHandle = null;
  reconnectAttempts = 0;
  wireLiveWs();
}

// Build the WS + wire handlers. Called for the initial connect and every
// reconnect; reuses the already-running audio graph and resumes the session
// via resumeHandle when the server handed us one.
function wireLiveWs() {
  const wsUrl = `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${encodeURIComponent(sessionKey)}`;
  ws = new WebSocket(wsUrl);

  ws.onopen = () => {
    const setup = {
      setup: {
        model: sessionModel,
        generationConfig: {
          // Omit thinkingConfig to use Gemini 4 Live fast default (MINIMAL),
          // keeping low TTFA and synchronous tool-calling compatibility.
          responseModalities: ['AUDIO'],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: sessionVoice } } },
        },
        // Enable session resumption; pass the handle to continue after a
        // goAway/close, or {} on first connect to start a resumable session.
        sessionResumption: resumeHandle ? { handle: resumeHandle } : {},
        // Manual voice activity — see beginActivity/endActivity. Server VAD is
        // useless on the bundled app's mic (no echo cancellation, so the mic is
        // shut while the AI talks and never carries a barge-in), and with it off
        // `activityStart` becomes an explicit, immediate interrupt.
        realtimeInputConfig: {
          automaticActivityDetection: { disabled: true },
          activityHandling: 'START_OF_ACTIVITY_INTERRUPTS',
        },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        tools: [{
          functionDeclarations: [
            {
              name: 'show_flow_card',
              description: 'Show a visual "flow" card — a connected chain of steps — then narrate it. Use for step/sequence situations: 除錯 (症狀/我賭是/為什麼/怎麼驗), 程式導覽 (入口/主線/關鍵幾行/出口), Log 解讀 (這行在喊什麼/為何/下一步), 新領域上手 (這是什麼/怎麼跑/你要碰的/別碰的). Fill each step.text from KNOWN facts only; leave "" if you lack it (never invent root cause / line numbers). Call BEFORE speaking.',
              parameters: {
                type: 'OBJECT',
                properties: {
                  tag: { type: 'STRING', description: 'Short situation label, e.g. "除錯" / "導覽" / "Log" / "上手".' },
                  title: { type: 'STRING', description: 'Card heading, e.g. "除錯現場".' },
                  steps: {
                    type: 'ARRAY',
                    description: 'Ordered beats. Last one is highlighted as the payoff step.',
                    items: {
                      type: 'OBJECT',
                      properties: {
                        label: { type: 'STRING', description: 'Beat label, e.g. "症狀".' },
                        text: { type: 'STRING', description: 'The filled content ("" if unknown).' },
                      },
                      required: ['label'],
                    },
                  },
                },
                required: ['steps'],
              },
            },
            {
              name: 'show_faceoff_card',
              description: 'Show a two-option face-off card (left VS right) with an optional verdict, then narrate. Use for 取捨 / 兩案比較 / 「A 還是 B」/「X 跟 Y 差在哪」. Put pros and costs in each side\'s points; put your recommendation + when-to-pick in verdict.',
              parameters: {
                type: 'OBJECT',
                properties: {
                  tag: { type: 'STRING', description: 'e.g. "取捨" / "比較".' },
                  title: { type: 'STRING', description: 'Card heading.' },
                  left: {
                    type: 'OBJECT',
                    properties: {
                      name: { type: 'STRING', description: 'Option A name.' },
                      points: { type: 'ARRAY', items: { type: 'STRING' }, description: 'Pros/costs lines.' },
                    },
                    required: ['name'],
                  },
                  right: {
                    type: 'OBJECT',
                    properties: {
                      name: { type: 'STRING', description: 'Option B name.' },
                      points: { type: 'ARRAY', items: { type: 'STRING' }, description: 'Pros/costs lines.' },
                    },
                    required: ['name'],
                  },
                  verdict: { type: 'STRING', description: 'Your recommendation and the scenario it fits.' },
                },
                required: ['left', 'right'],
              },
            },
            {
              name: 'show_blocks_card',
              description: 'Show an architecture card — boxes connected by arrows in data-flow order (進 → 處理 → 出) — then narrate. Use for 架構理解 / 「這系統怎麼運作」. Mark the weakest / bottleneck block with flag=true.',
              parameters: {
                type: 'OBJECT',
                properties: {
                  tag: { type: 'STRING', description: 'e.g. "架構".' },
                  title: { type: 'STRING', description: 'Card heading.' },
                  blocks: {
                    type: 'ARRAY',
                    description: 'Blocks in data-flow order.',
                    items: {
                      type: 'OBJECT',
                      properties: {
                        label: { type: 'STRING', description: 'Role of the block, e.g. "進" / "卡點" / "出".' },
                        name: { type: 'STRING', description: 'The component name.' },
                        flag: { type: 'BOOLEAN', description: 'true if this is the weak/bottleneck block.' },
                      },
                      required: ['name'],
                    },
                  },
                },
                required: ['blocks'],
              },
            },
            {
              name: 'show_bridge_card',
              description: 'Show a concept card — analogy ⇒ real mechanism, plus a boundary note — then narrate. Use for 概念解釋 / 「這是什麼意思」/「解釋這個名詞」.',
              parameters: {
                type: 'OBJECT',
                properties: {
                  tag: { type: 'STRING', description: 'e.g. "概念".' },
                  title: { type: 'STRING', description: 'Card heading.' },
                  like: { type: 'STRING', description: 'The analogy ("像 __").' },
                  truth: { type: 'STRING', description: 'The real mechanism ("其實是 __").' },
                  boundary: { type: 'STRING', description: 'What it does NOT guarantee / the edge.' },
                },
                required: ['like', 'truth'],
              },
            },
            {
              name: 'show_ledger_card',
              description: 'Show a scan-list card — changed items, with the highest-risk one flagged — then narrate. Use for PR / diff 巡場. Set risk=true on the block to watch.',
              parameters: {
                type: 'OBJECT',
                properties: {
                  tag: { type: 'STRING', description: 'e.g. "PR".' },
                  title: { type: 'STRING', description: 'Card heading.' },
                  items: {
                    type: 'ARRAY',
                    description: 'Each changed block / area.',
                    items: {
                      type: 'OBJECT',
                      properties: {
                        text: { type: 'STRING', description: 'What changed.' },
                        risk: { type: 'BOOLEAN', description: 'true for the highest-risk item to watch.' },
                      },
                      required: ['text'],
                    },
                  },
                },
                required: ['items'],
              },
            },
            {
              name: 'show_recap_card',
              description: 'Show a status recap card — key/value rows (做了 / 結果 / 下一步), last row highlighted — then narrate. Use for 進度回報 / 「現在到哪了」/「剛做了什麼」.',
              parameters: {
                type: 'OBJECT',
                properties: {
                  tag: { type: 'STRING', description: 'e.g. "進度".' },
                  title: { type: 'STRING', description: 'Card heading.' },
                  rows: {
                    type: 'ARRAY',
                    description: 'Rows in order; the last is highlighted as the next step.',
                    items: {
                      type: 'OBJECT',
                      properties: {
                        key: { type: 'STRING', description: 'Row label, e.g. "做了" / "結果" / "下一步".' },
                        value: { type: 'STRING', description: 'Row content ("" if unknown).' },
                      },
                      required: ['key'],
                    },
                  },
                },
                required: ['rows'],
              },
            },
            {
              name: 'show_slide',
              description: 'Show ONE presentation slide (title + a few bullet points, optional step/total) and narrate it. Use when the user asks you to explain or present something "like slides / a deck, one card at a time". Call it once per slide IN ORDER; narrate each slide aloud before advancing to the next.',
              parameters: {
                type: 'OBJECT',
                properties: {
                  tag: { type: 'STRING', description: 'Deck topic shown small on top, e.g. "MCP 架構".' },
                  title: { type: 'STRING', description: 'This slide\'s title.' },
                  points: { type: 'ARRAY', items: { type: 'STRING' }, description: '2–5 short bullet points for this slide.' },
                  step: { type: 'NUMBER', description: 'This slide number, 1-based.' },
                  total: { type: 'NUMBER', description: 'Total number of slides in the deck.' },
                },
                required: ['title'],
              },
            },
            {
              name: 'present_deck',
              description: 'Present a whole slide deck as a hands-free narrated walkthrough. Call this ONCE with ALL slides when the user asks you to explain something "like slides / a presentation, one at a time". The app shows slide 1 and asks you to narrate it; when you finish speaking each slide it AUTO-advances to the next and prompts you again — you never call a tool again, just narrate each slide as prompted until the deck ends. Prefer this over calling show_slide repeatedly.',
              parameters: {
                type: 'OBJECT',
                properties: {
                  tag: { type: 'STRING', description: 'Deck topic shown on each slide, e.g. "MCP 架構".' },
                  slides: {
                    type: 'ARRAY',
                    description: 'All slides, in order.',
                    items: {
                      type: 'OBJECT',
                      properties: {
                        title: { type: 'STRING', description: 'Slide title.' },
                        points: { type: 'ARRAY', items: { type: 'STRING' }, description: '2–5 short bullet points.' },
                      },
                      required: ['title'],
                    },
                  },
                },
                required: ['slides'],
              },
            },
            {
              name: 'start_card_story',
              description: 'Begin a hands-free CARD STORY when the user asks you to explain a topic "with cards / one card at a time / 用卡片講解 / 多張卡片" and you want to pick the card SHAPE for each point live (rather than uniform slides). Call this ONCE to start. Then show the first card with whichever show_*_card fits (flow / faceoff / blocks / bridge / ledger / recap) and narrate it. After you finish speaking each card the app prompts you for the next one — keep showing + narrating cards, and call story_done when the topic is fully covered. Use present_deck instead when uniform title+bullets slides are enough.',
              parameters: {
                type: 'OBJECT',
                properties: {
                  topic: { type: 'STRING', description: 'The topic being explained, e.g. "MCP 架構".' },
                },
              },
            },
            {
              name: 'story_done',
              description: 'End the current card story (started with start_card_story) once you have covered the whole topic. Call it, then give a one-line wrap-up. Do not call it if no card story is active.',
              parameters: { type: 'OBJECT', properties: {} },
            },
            {
              name: 'send_message',
              description: 'Stage a message for a Koolo Deck agent role and show it as a card. The message AUTO-SENDS after a few seconds unless the user cancels — do NOT wait for a spoken confirmation. Give one short spoken notice that it will auto-send and can be cancelled.',
              parameters: {
                type: 'OBJECT',
                properties: {
                  role: { type: 'STRING', description: 'The role name (e.g. "dev", "reviewer", "builder")' },
                  message: { type: 'STRING', description: 'The exact text to send to the agent' },
                  attach_image: {
                    type: 'BOOLEAN',
                    description: 'Attach the image the user provided earlier (a framed screenshot, or any other image they supplied). Default false — leave it out unless the user EXPLICITLY asks to send the image ("把截圖傳給他", "附上這張圖", "send the image"). Never set it just because an image is available.',
                  },
                },
                required: ['role', 'message'],
              },
            },
            {
              name: 'confirm_send',
              description: 'Send the staged message NOW, skipping the remaining auto-send countdown. Call ONLY if the user asks to send immediately ("馬上送", "送出", "現在送"). Otherwise do not call it — the countdown sends on its own.',
              parameters: { type: 'OBJECT', properties: {} },
            },
            {
              name: 'cancel_send',
              description: 'Stop the pending auto-send before the countdown fires. Call the MOMENT the user says "cancel", "不要", "取消", or asks to modify.',
              parameters: { type: 'OBJECT', properties: {} },
            },
            {
              name: 'read_agent_output',
              description: 'Read what a role has been WORKING ON — its own session transcript, in plain prose. This is the default tool for any question about a role: "manager 在幹嘛", "看 manager 的記錄", "看 manager 的訊息", "唸一下 dev". Only use read_agent_messages instead when the user explicitly asks who the role communicated WITH.',
              parameters: {
                type: 'OBJECT',
                properties: {
                  role: { type: 'STRING', description: 'The role name to read output from' },
                  lines: { type: 'NUMBER', description: 'Number of recent lines to read (default 50)' },
                },
                required: ['role'],
              },
            },
            {
              name: 'read_agent_messages',
              description: 'Read the messages a role exchanged WITH OTHER AGENTS (send_message, handoffs, reports). Narrow tool — only for explicit inter-agent questions like "manager 跟誰說了什麼", "誰回了 dev", "他們之間的對話". For what a role is working on, use read_agent_output.',
              parameters: {
                type: 'OBJECT',
                properties: {
                  role: { type: 'STRING', description: 'The role name whose messages to read' },
                  count: { type: 'NUMBER', description: 'How many recent messages to read (default 5)' },
                },
                required: ['role'],
              },
            },
            {
              name: 'capture_screen',
              description: 'Grab a FRESH screenshot of the Koolo Deck window and LOOK at it. Use whenever the user asks about what is on screen / a role\'s current visual state ("看一下", "現在長怎樣", "幫我看 <role> 的畫面", "最新的狀況"), or when text alone is not enough (errors, layout, a stuck prompt). Pass a role to bring that role\'s terminal into view before capturing.',
              parameters: {
                type: 'OBJECT',
                properties: {
                  role: { type: 'STRING', description: 'Optional role to focus before capturing, so its terminal fills the view.' },
                },
              },
            },
            {
              name: 'check_status',
              description: 'Check the status of agents — busy/idle, last task, context usage. Call without a role to get all agents, or with a role to check one specific agent.',
              parameters: {
                type: 'OBJECT',
                properties: {
                  role: { type: 'STRING', description: 'Optional: filter to a specific role. Omit for all agents.' },
                },
              },
            },
            {
              name: 'type_text',
              description: 'Type text into the user\'s currently focused input field in whatever app is frontmost (pastes via the clipboard). ONLY use this in typing mode: compose a polished version of what the user wants to write, then call this with the final text. Do NOT press Enter — the user reads it first.',
              parameters: {
                type: 'OBJECT',
                properties: {
                  text: { type: 'STRING', description: 'The exact final text to type into the focused field.' },
                },
                required: ['text'],
              },
            },
            {
              name: 'press_enter',
              description: 'Press Enter/Return in the target field to send/submit what was typed. Call this ONLY when the user, after reading the typed text, explicitly says to send it ("送出", "按 enter", "發出去", "send", "enter"). Never call it in the same turn as type_text.',
              parameters: { type: 'OBJECT', properties: {} },
            },
            {
              name: 'arrange_grid',
              description: 'Show agent roles side by side in the terminal grid. Two modes via `mode`: "replace" (default) makes the grid show EXACTLY the given roles, removing others — use when the user names the full set ("我要看 builder qa dev", "版面切成 dev reviewer", "只留 dev 和 qa"). "add" keeps what is already shown and appends — use when the user says to also show more ("把 reviewer 也放上來", "再塞 qa 進來", "加上 builder"). Any role not running is started.',
              parameters: {
                type: 'OBJECT',
                properties: {
                  roles: {
                    type: 'ARRAY',
                    items: { type: 'STRING' },
                    description: 'Ordered list of role names, e.g. ["dev","reviewer"].',
                  },
                  mode: {
                    type: 'STRING',
                    enum: ['replace', 'add'],
                    description: 'replace (default) = show exactly these; add = append to the current grid.',
                  },
                },
                required: ['roles'],
              },
            },
            {
              name: 'switch_role',
              description: 'Bring ONE role\'s terminal to the front — the spoken equivalent of clicking its tab. Use for "切到 dev", "看 qa", "換到 reviewer", "switch to builder", "打開 manager". The role is started if it is not running yet. Use arrange_grid instead when the user wants SEVERAL roles side by side.',
              parameters: {
                type: 'OBJECT',
                properties: {
                  role: { type: 'STRING', description: 'The role name to bring to the front, e.g. "dev".' },
                },
                required: ['role'],
              },
            },
          ],
        }],
        systemInstruction: { parts: [{ text: buildSystemPrompt() + getSessionContext() }] },
      },
    };
    console.log('[Live] setup message sent:', JSON.stringify(setup).slice(0, 500));
    ws!.send(JSON.stringify(setup));
  };

  ws.onmessage = onWsMessage;
  ws.onerror = (e: any) => {
    const detail = e?.message || (e?.code ? `code ${e.code}` : 'unknown');
    errorMessage.set(`WebSocket 錯誤：${detail}`);
    console.error('[Live] WS error', e);
  };
  ws.onclose = (e: CloseEvent) => {
    ws = null;
    isSetupReady = false;
    activityOpen = false;
    silenceSinceTs = 0;

    // User ended the call — tear down for real.
    if (sessionClosedByUs) {
      stopCallTimer();
      cleanupAudio();
      setPhase('idle');
      return;
    }

    console.warn('[Live] WS close', { code: e.code, reason: e.reason, wasClean: e.wasClean });

    // Unexpected close (server session cap, network blip, goAway). Keep the
    // audio graph and the call clock alive; rebuild the WS and resume. Backoff
    // grows with attempts; give up after MAX_RECONNECT.
    if (reconnectAttempts < MAX_RECONNECT) {
      reconnectAttempts += 1;
      setPhase('connecting');
      const why = e.reason ? ` (${e.code}: ${e.reason})` : ` (code ${e.code})`;
      appendTranscript('system', resumeHandle ? `🔄 連線中斷，接回中…${why}` : `🔄 連線中斷，重連中…${why}`);
      const delay = Math.min(4000, 400 * 2 ** (reconnectAttempts - 1));
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(() => { if (!sessionClosedByUs) wireLiveWs(); }, delay);
    } else {
      const why = e.reason ? ` (${e.code}: ${e.reason})` : ` (code ${e.code})`;
      errorMessage.set(`連線中斷，重連失敗${why}`);
      stopCallTimer();
      cleanupAudio();
      setPhase('idle');
    }
  };
}

export function endLiveSession() {
  sessionClosedByUs = true;
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  resumeHandle = null;
  reconnectAttempts = 0;
  stopCallTimer();
  try { ws?.close(); } catch {}
  ws = null;
  cleanupAudio();
  isSetupReady = false;
  pendingShot = null;
  lastRelayShot = null;
  clearAutoSend();
  stagedSend.set(null);
  pendingMessage = null;
  awaitingShot = false;
  if (regionUnlisten) { regionUnlisten(); regionUnlisten = null; }
  // Leave the target-app poll running if typing mode is still on — its lifecycle
  // follows typeMode (setTypeMode), not the call.
  // Clear the persistent green monitor frame when the call ends.
  tauriInvoke('annotate_stop').catch(() => {});
  setPhase('idle');
}

// Region-select screenshot for the voice call: drag a box on screen, the
// compressed JPEG is queued and sent with the user's next spoken turn so the AI
// can look at it. Reuses the existing ✏️ annotate overlay + region capture.
export async function captureRegionForCall() {
  if (pendingShot) { appendTranscript('system', '🖼 已有截圖排隊，開口說話即送出'); return; }
  const listen = (window as any).__TAURI__?.event?.listen;
  if (!listen) { appendTranscript('system', '框選截圖需要桌面 app 環境'); return; }
  awaitingShot = true;
  if (regionUnlisten) { regionUnlisten(); regionUnlisten = null; }
  // One-shot: fires when the user finishes dragging a region (annotate_send).
  regionUnlisten = await listen('annotate:monitoring', async () => {
    if (!awaitingShot) return;
    awaitingShot = false;
    if (regionUnlisten) { regionUnlisten(); regionUnlisten = null; }
    try {
      const r = await tauriInvoke('annotate_capture');
      // Leave the green frame up so the user keeps seeing the monitored region
      // for the rest of the call; it's cleared in endLiveSession on hang-up.
      if (r?.ok && r.data) {
        pendingShot = r.data;
        lastRelayShot = r.data;
        appendTranscript('system', '🖼 截圖已排隊：說話時給 AI 看，轉傳給角色時會一併附上路徑');
      } else {
        appendTranscript('system', `框選截圖失敗：${r?.error || r?.message || 'no data'}`);
      }
    } catch (e) {
      appendTranscript('system', `框選截圖失敗：${(e as Error).message}`);
    }
  });
  // annotate_toggle is a toggle — if an overlay is already open it closes, so
  // call again to guarantee a fresh drag overlay is open.
  try {
    // annotate_toggle's Rust param is `args: Value`, so the invoke payload must
    // nest under `args` (matching the __arg/focusedRole fallback it parses).
    const res = await tauriInvoke('annotate_toggle', { args: { focusedRole: '', locale: 'zh-TW' } });
    if (res && res.active === false) {
      await tauriInvoke('annotate_toggle', { args: { focusedRole: '', locale: 'zh-TW' } });
    }
    appendTranscript('system', '✏️ 請在畫面上拖出要截圖的範圍');
  } catch (e) {
    awaitingShot = false;
    if (regionUnlisten) { regionUnlisten(); regionUnlisten = null; }
    appendTranscript('system', `無法開啟框選：${(e as Error).message}`);
  }
}

// Manual UI button: grab the latest full-window screenshot (no region framing)
// and hand it to the model so it can describe the current state.
export async function captureLatestScreen(): Promise<void> {
  const msg = await handleCaptureScreen();
  appendTranscript('system', msg);
}

function cleanupAudio() {
  // Native mic (Tauri): stop the cpal stream and drop its event listeners.
  if (micChunkUnlisten) { micChunkUnlisten(); micChunkUnlisten = null; }
  if (micErrorUnlisten) { micErrorUnlisten(); micErrorUnlisten = null; }
  tauriInvoke('stop_microphone').catch(() => {});
  try { micSource?.disconnect(); } catch {}
  try { audioPlayer?.node?.disconnect(); } catch {}
  try { micStream?.getTracks().forEach((t) => t.stop()); } catch {}
  try { audioContext?.close(); } catch {}
  micSource = null;
  audioPlayer = null;
  micStream = null;
  audioContext = null;
  preSetupBuffer = [];
}

export function setMuted(muted: boolean) {
  isMuted.set(muted);
  audioPlayer?.setCaptureEnabled(!muted);
}

/**
 * Cut the AI off and take the floor.
 *
 * This used to stop local playback and nothing else. The server never heard
 * about it, kept generating, and its next audio chunk played through the
 * silence and re-shut the mic — so the button appeared to work for about a
 * second and then undid itself. `activityStart` is what actually stops
 * generation, and the server answers with `interrupted`.
 *
 * Guarded on `isAiResponding`: opening a turn when nobody is talking would just
 * send an empty one once the silence timer fires.
 */
export function interruptAi() {
  if (!isAiResponding) return;
  audioPlayer?.stopAll();
  audioPlayer?.setCaptureEnabled(true);
  beginActivity();
  isAiResponding = false;
  isModelTurnComplete = true;
  setPhase('listening');
}

// ─── Voice preview (TTS API) ────────────────────────────────────────────────
const voicePreviewCache = new Map<string, string>();
let voicePreviewCtx: AudioContext | null = null;
let voicePreviewSource: AudioBufferSourceNode | null = null;
let lastVoicePreviewAt = 0;

export async function previewVoice(voiceName: string): Promise<string> {
  if (Date.now() - lastVoicePreviewAt < 1500) return '請稍候再試';
  lastVoicePreviewAt = Date.now();
  const r = await chrome.storage.local.get([STORAGE_KEY_API]) as any;
  const key: string = r[STORAGE_KEY_API] || '';
  if (!key) return '請先填入 API Key';

  let audioBase64 = voicePreviewCache.get(voiceName);
  if (!audioBase64) {
    const resp = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-tts-preview:generateContent?key=${encodeURIComponent(key)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: 'Read aloud exactly this transcript. Do not answer or add words:「你好，這是 Gemini Live 語音試聯。」' }] }],
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName } } },
          },
        }),
      },
    );
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error?.message || 'TTS 請求失敗');
    const part = data.candidates?.[0]?.content?.parts?.find((p: any) => p.inlineData || p.inline_data);
    audioBase64 = (part?.inlineData || part?.inline_data)?.data;
    if (audioBase64) voicePreviewCache.set(voiceName, audioBase64);
  }
  if (!audioBase64) throw new Error('沒有收到音訊');

  if (!voicePreviewCtx || voicePreviewCtx.state === 'closed') voicePreviewCtx = new AudioContext();
  await voicePreviewCtx.resume();
  if (voicePreviewSource) try { voicePreviewSource.stop(); } catch {}
  const binary = atob(audioBase64);
  const samples = new Int16Array(binary.length / 2);
  for (let i = 0; i < samples.length; i++) {
    samples[i] = binary.charCodeAt(i * 2) | (binary.charCodeAt(i * 2 + 1) << 8);
  }
  const buffer = voicePreviewCtx.createBuffer(1, samples.length, 24000);
  const channel = buffer.getChannelData(0);
  for (let i = 0; i < samples.length; i++) channel[i] = samples[i] / 32768;
  voicePreviewSource = voicePreviewCtx.createBufferSource();
  voicePreviewSource.buffer = buffer;
  voicePreviewSource.connect(voicePreviewCtx.destination);
  voicePreviewSource.start();
  return `${voiceName} 播放中`;
}

export { LIVE_VOICES, LIVE_MODELS, STYLE_OPTIONS, DEFAULT_VOICE, DEFAULT_MODEL };
