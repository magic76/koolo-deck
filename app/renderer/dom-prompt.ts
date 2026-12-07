// Lightweight drop-in replacement for window.prompt() — Electron's
// renderer blocks native prompt(), so in-DOM is the only option.
//
// Usage: const name = await domPrompt('New role name:');
//        if (name === null) return; // user cancelled
//
// Returns the trimmed input string on confirm, or null on cancel/Escape.
// Empty input resolves to null (matches prompt()'s behaviour when the
// user clears the field and clicks OK — there's nothing useful to do
// with an empty string at every call site we have today).
//
// Options:
//   multiline   — renders a <textarea> instead of <input>. Enter = newline,
//                 Cmd/Ctrl+Enter = submit, Escape = cancel. Empty confirm
//                 resolves to '' (not null) so "optional" steps don't abort.
//   skipLabel   — extra hint rendered below the label in dimmer text.

export interface DomPromptOptions {
  multiline?: boolean;
  skipLabel?: string;   // shown below label, e.g. "Optional — press Skip to leave blank"
}

export function domPrompt(label: string, defaultValue: string = '', placeholder?: string, opts: DomPromptOptions = {}): Promise<string | null> {
  return new Promise((resolve) => {
    document.getElementById('dom-prompt-overlay')?.remove();

    const overlay = document.createElement('div');
    overlay.id = 'dom-prompt-overlay';
    overlay.className = 'modal-root';
    overlay.style.cssText = 'position:fixed;inset:0;z-index:10010;background:rgba(0,0,0,0.55);display:flex;align-items:center;justify-content:center;';

    const panel = document.createElement('div');
    panel.style.cssText = 'background:#252526;border:1px solid #3c3c3c;border-radius:6px;padding:16px 18px;min-width:320px;max-width:520px;box-shadow:0 8px 32px rgba(0,0,0,0.4);';

    const lbl = document.createElement('div');
    lbl.style.cssText = 'color:#ccc;font-size:13px;margin-bottom:6px;white-space:pre-wrap;';
    lbl.textContent = label;
    panel.appendChild(lbl);

    if (opts.skipLabel) {
      const hint = document.createElement('div');
      hint.style.cssText = 'color:#666;font-size:11px;margin-bottom:8px;';
      hint.textContent = opts.skipLabel;
      panel.appendChild(hint);
    }

    let field: HTMLInputElement | HTMLTextAreaElement;
    if (opts.multiline) {
      const ta = document.createElement('textarea');
      ta.rows = 6;
      ta.style.cssText = 'width:100%;padding:6px 8px;background:#1e1e1e;border:1px solid #3c3c3c;color:#eee;font-size:12px;font-family:monospace;border-radius:3px;box-sizing:border-box;resize:vertical;line-height:1.5;';
      field = ta;
    } else {
      const inp = document.createElement('input');
      inp.type = 'text';
      field = inp;
      field.style.cssText = 'width:100%;padding:6px 8px;background:#1e1e1e;border:1px solid #3c3c3c;color:#eee;font-size:13px;border-radius:3px;box-sizing:border-box;';
    }
    field.value = defaultValue;
    if (placeholder) field.placeholder = placeholder;
    panel.appendChild(field);

    const row = document.createElement('div');
    row.style.cssText = 'display:flex;justify-content:flex-end;gap:8px;margin-top:14px;';

    const cancel = document.createElement('button');
    cancel.textContent = 'Cancel';
    cancel.style.cssText = 'padding:5px 12px;background:transparent;border:1px solid #4a4a4a;color:#bbb;border-radius:3px;cursor:pointer;font-size:12px;';

    if (opts.multiline && opts.skipLabel) {
      const skip = document.createElement('button');
      skip.textContent = 'Skip';
      skip.title = 'Leave blank and continue';
      skip.style.cssText = 'padding:5px 12px;background:transparent;border:1px solid #4a4a4a;color:#888;border-radius:3px;cursor:pointer;font-size:12px;';
      skip.addEventListener('click', () => finish(''));
      row.appendChild(skip);
    }

    const ok = document.createElement('button');
    ok.textContent = opts.multiline ? 'Save' : 'OK';
    ok.style.cssText = 'padding:5px 14px;background:#0e639c;border:1px solid #0e639c;color:#fff;border-radius:3px;cursor:pointer;font-size:12px;';

    row.append(cancel, ok);
    panel.appendChild(row);
    overlay.appendChild(panel);
    document.body.appendChild(overlay);

    function finish(value: string | null) {
      overlay.remove();
      resolve(value);
    }
    function submit() {
      const v = field.value.trim();
      // For multiline (optional) steps, empty string is a valid result.
      // For single-line (required) steps, empty aborts like native prompt().
      finish(opts.multiline ? v : (v || null));
    }

    ok.addEventListener('click', submit);
    cancel.addEventListener('click', () => finish(null));
    overlay.addEventListener('click', (e) => { if (e.target === overlay) finish(null); });
    field.addEventListener('keydown', (e) => {
      const ke = e as KeyboardEvent;
      if (ke.key === 'Escape') { ke.preventDefault(); finish(null); }
      else if (ke.key === 'Enter' && !opts.multiline) { ke.preventDefault(); submit(); }
      else if (ke.key === 'Enter' && (ke.metaKey || ke.ctrlKey)) { ke.preventDefault(); submit(); }
    });

    requestAnimationFrame(() => { field.focus(); if (!opts.multiline) (field as HTMLInputElement).select(); });
  });
}
