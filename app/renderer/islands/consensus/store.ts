import { writable, derived } from 'svelte/store';
import { subscribe as subscribeWs } from '../../stores/ws';

export interface ConsensusOption {
  id: string;
  text: string;
  demo: string | null;
  recommended: boolean;
}

export interface ConsensusDiscussion {
  from: 'agent' | 'user';
  kind: 'answer' | 'rebut' | 'ask' | 'requestDemo' | 'check';
  text: string;
  option?: string | null;
  img?: string | null;
}

export interface ConsensusDecision {
  id: string;
  ownerRole?: string;
  question: string;
  options: ConsensusOption[];
  selected: string | null;
  discussion: ConsensusDiscussion[];
  userProposed?: boolean;
}

export interface ConsensusState {
  decisions: ConsensusDecision[];
  status: 'pending' | 'reached';
}

export const consensusState = writable<ConsensusState>({ decisions: [], status: 'pending' });

export const pendingCount = derived(consensusState, ($s) => {
  return ($s.decisions || []).filter(d => !d.selected).length;
});

subscribeWs('consensus_update', (msg: any) => {
  if (msg?.state) {
    consensusState.set(msg.state);
    if (!msg.hydrate) window.dispatchEvent(new CustomEvent('topic-board-update'));
  }
});

function sendConsensusRequest(payload: Record<string, unknown>): void {
  import('../../terminal').then(({ terminals }) => {
    for (const [, inst] of terminals) {
      const ws = inst.ws;
      if (ws && ws.readyState === WebSocket.OPEN) {
        try { ws.send(JSON.stringify(payload)); return; }
        catch (e) { console.warn('[consensus] send failed on ws, trying next:', (e as Error).message); }
      }
    }
    console.warn('[consensus] no healthy terminal WS — request dropped.');
  }).catch((e) => console.warn('[consensus] dynamic import failed:', (e as Error).message));
}

export function sendSelect(decisionId: string, optionId: string): void {
  sendConsensusRequest({ type: 'consensus_select', decisionId, optionId });
}

export function sendUnselect(decisionId: string): void {
  sendConsensusRequest({ type: 'consensus_unselect', decisionId });
}

export function sendDiscuss(decisionId: string, kind: 'rebut' | 'ask' | 'requestDemo', text: string, optionId?: string, img?: string | null): void {
  sendConsensusRequest({ type: 'consensus_discuss', decisionId, kind, text, optionId, img });
}

export function sendReset(): void {
  sendConsensusRequest({ type: 'consensus_reset' });
}

export function sendClear(decisionId: string): void {
  sendConsensusRequest({ type: 'consensus_clear', decisionId });
}

export function sendCheck(decisionId?: string): void {
  const payload: Record<string, unknown> = { type: 'consensus_check' };
  if (decisionId) payload.decisionId = decisionId;
  sendConsensusRequest(payload);
}

export function sendUserPropose(question: string, ownerRole: string): void {
  sendConsensusRequest({ type: 'topic_board_user_propose', question, ownerRole });
}
