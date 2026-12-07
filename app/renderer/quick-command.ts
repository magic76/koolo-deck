import { terminals, activeTermId, switchTerminal, availableRoles } from './terminal';

const PASTE_BEGIN = '\x1b[200~';
const PASTE_END = '\x1b[201~';

let overlay: HTMLDivElement | null = null;

export function showQuickCommand() {
  if (overlay) { hideQuickCommand(); return; }

  overlay = document.createElement('div');
  overlay.className = 'modal-root';
  Object.assign(overlay.style, {
    position: 'fixed', inset: '0', zIndex: '99999',
    display: 'flex', alignItems: 'flex-start', justifyContent: 'center',
    paddingTop: '15vh', background: 'rgba(0,0,0,0.45)',
  });

  const box = document.createElement('div');
  Object.assign(box.style, {
    background: '#1e1e2e', border: '1px solid rgba(90,150,255,0.3)',
    borderRadius: '12px', width: '480px',
    boxShadow: '0 8px 32px rgba(0,0,0,0.6)',
    display: 'flex', flexDirection: 'column',
    maxHeight: '60vh', overflow: 'hidden',
  });

  const input = document.createElement('input');
  input.type = 'text';
  input.placeholder = 'Jump to role… or "to <role> <message>"';
  Object.assign(input.style, {
    width: '100%', background: 'transparent',
    border: 'none', borderBottom: '1px solid rgba(255,255,255,0.08)',
    padding: '12px 16px', color: '#e0e0e0',
    fontSize: '14px', fontFamily: 'inherit',
    outline: 'none', boxSizing: 'border-box',
  });

  const list = document.createElement('div');
  Object.assign(list.style, {
    overflowY: 'auto', flex: '1', padding: '4px 0',
  });

  const hint = document.createElement('div');
  Object.assign(hint.style, {
    color: '#555', fontSize: '10px', padding: '6px 14px',
    borderTop: '1px solid rgba(255,255,255,0.06)',
    textAlign: 'center', flexShrink: '0',
  });
  hint.textContent = '↑↓ navigate  |  Enter select  |  Esc cancel';

  box.appendChild(input);
  box.appendChild(list);
  box.appendChild(hint);
  overlay.appendChild(box);
  document.body.appendChild(overlay);

  let selectedIdx = 0;
  let currentMatches: Array<{ id: number; role: string; avatar: string; tag: string }> = [];

  function getAll() {
    return Array.from(terminals.values())
      .filter((t) => t.role)
      .map((t) => {
        const cfg = availableRoles.find((r) => r.role === t.role);
        return {
          id: t.id,
          role: t.role,
          avatar: cfg?.avatar || (t.role === 'manager' ? '👔' : '🤖'),
          tag: cfg?.tag || '',
        };
      });
  }

  function isSendMode(q: string) {
    return q.trimStart().toLowerCase().startsWith('to ');
  }

  function parseSend(q: string) {
    const rest = q.trimStart().slice(3).trimStart();
    const spaceIdx = rest.indexOf(' ');
    if (spaceIdx === -1) return { roleFilter: rest.toLowerCase(), body: '' };
    return { roleFilter: rest.slice(0, spaceIdx).toLowerCase(), body: rest.slice(spaceIdx + 1) };
  }

  function render() {
    const q = input.value;
    const all = getAll();

    if (isSendMode(q)) {
      const { roleFilter, body } = parseSend(q);
      currentMatches = roleFilter
        ? all.filter((t) => t.role.toLowerCase().includes(roleFilter))
        : all;
      const target = currentMatches.length === 1 ? currentMatches[0] : currentMatches[selectedIdx];
      if (target && roleFilter) {
        input.placeholder = `Message to ${target.role}…`;
        hint.textContent = body
          ? `↵ send "${body.slice(0, 40)}${body.length > 40 ? '…' : ''}" to ${target.role}`
          : `Type message after role name  |  ↵ switch to ${target.role}`;
      } else {
        input.placeholder = 'to <role> <message>…';
        hint.textContent = '↵ send to selected role  |  Esc cancel';
      }
    } else {
      const filter = q.trim().toLowerCase();
      currentMatches = filter
        ? all.filter((t) =>
            t.role.toLowerCase().includes(filter) ||
            t.tag.toLowerCase().includes(filter))
        : all;
      hint.textContent = '↑↓ navigate  |  Enter select  |  Esc cancel';
    }

    if (selectedIdx >= currentMatches.length) selectedIdx = Math.max(0, currentMatches.length - 1);

    const inSend = isSendMode(q);
    list.innerHTML = currentMatches.length === 0
      ? '<div style="padding:16px;text-align:center;color:#666;font-size:12px;">No match</div>'
      : currentMatches.map((m, i) => `
        <div class="vc-item" data-idx="${i}" style="
          display:flex; align-items:center; gap:10px;
          padding:8px 14px; font-size:13px; color:#ccc; cursor:pointer;
          background:${i === selectedIdx ? '#2a3a5a' : 'transparent'};
          ${i === selectedIdx ? 'color:#fff;' : ''}
        ">
          ${inSend && i === selectedIdx ? '<span style="color:#5a96ff;font-size:12px;">→</span>' : ''}
          <span style="font-size:16px;">${m.avatar}</span>
          <span>${esc(m.role)}</span>
          <span style="color:#888;font-size:11px;margin-left:auto;">${inSend ? '📨' : esc(m.tag)}</span>
        </div>
      `).join('');

    // Scroll selected into view
    const sel = list.querySelector(`[data-idx="${selectedIdx}"]`) as HTMLElement | null;
    sel?.scrollIntoView({ block: 'nearest' });
  }

  function pick() {
    const m = currentMatches[selectedIdx];
    if (!m) return;
    const q = input.value;

    if (isSendMode(q)) {
      const { body } = parseSend(q);
      if (body.trim()) {
        const t = terminals.get(m.id);
        if (t) {
          writeToTerminal(t, body.trim());
          showToast(`→ ${m.role}: ${body.trim().slice(0, 60)}`);
        }
      } else {
        switchTerminal(m.id);
        showToast(`→ ${m.role}`);
      }
    } else {
      switchTerminal(m.id);
    }
    hideQuickCommand();
  }

  render();

  input.addEventListener('input', () => { render(); });

  list.addEventListener('click', (e) => {
    const item = (e.target as HTMLElement).closest('[data-idx]') as HTMLElement | null;
    if (item) {
      selectedIdx = parseInt(item.dataset.idx || '0', 10);
      pick();
    }
  });

  list.addEventListener('mousemove', (e) => {
    const item = (e.target as HTMLElement).closest('[data-idx]') as HTMLElement | null;
    if (item) {
      const idx = parseInt(item.dataset.idx || '0', 10);
      if (idx !== selectedIdx) { selectedIdx = idx; render(); }
    }
  });

  overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) hideQuickCommand(); });

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { hideQuickCommand(); e.preventDefault(); e.stopPropagation(); return; }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      selectedIdx = Math.min(selectedIdx + 1, currentMatches.length - 1);
      render();
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      selectedIdx = Math.max(0, selectedIdx - 1);
      render();
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      pick();
      return;
    }
  });

  requestAnimationFrame(() => input.focus());
}

export function hideQuickCommand() {
  if (overlay) { overlay.remove(); overlay = null; }
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function writeToTerminal(inst: { ws: WebSocket | null; wsConnected: boolean }, text: string) {
  if (!inst.ws || inst.ws.readyState !== WebSocket.OPEN) return;
  inst.ws.send(PASTE_BEGIN + text + PASTE_END);
  setTimeout(() => inst.ws?.send('\r'), 100);
}

function showToast(msg: string) {
  const el = document.createElement('div');
  Object.assign(el.style, {
    position: 'fixed', bottom: '24px', left: '50%', transform: 'translateX(-50%)',
    background: 'rgba(30,30,50,0.95)', color: '#ccc', padding: '8px 16px',
    borderRadius: '8px', fontSize: '12px', fontFamily: 'ui-monospace, monospace',
    zIndex: '99999', border: '1px solid rgba(90,150,255,0.3)',
    transition: 'opacity 0.3s',
  });
  el.textContent = msg;
  document.body.appendChild(el);
  setTimeout(() => { el.style.opacity = '0'; }, 1500);
  setTimeout(() => el.remove(), 1800);
}
