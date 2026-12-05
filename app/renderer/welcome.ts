import { getTemplates } from './role-templates.js';

async function alreadySeen(): Promise<boolean> {
  const r = await chrome.storage.local.get('welcomeDismissed');
  return !!r.welcomeDismissed;
}

function setStep(n: 1 | 2): void {
  for (let i = 1; i <= 2; i++) {
    const dot = document.querySelector(`.welcome-step-dot[data-step="${i}"]`);
    const pane = document.querySelector(`.welcome-step-pane[data-step="${i}"]`);
    if (dot) dot.classList.toggle('active', i === n);
    if (dot) dot.classList.toggle('done', i < n);
    if (pane) pane.classList.toggle('hidden', i !== n);
  }
}

async function dismiss() {
  const prior = await chrome.storage.local.get('welcomeDismissed');
  const firstTime = !prior.welcomeDismissed;
  await chrome.storage.local.set({ welcomeDismissed: true });
  document.getElementById('welcome-modal')?.classList.add('hidden');
  if (firstTime) {
    window.dispatchEvent(new CustomEvent('welcome-completed-first-time'));
  }
}

function show(): void {
  document.getElementById('welcome-modal')?.classList.remove('hidden');
  setStep(1);
}

export async function initWelcome(): Promise<void> {
  document.getElementById('btn-welcome-next')?.addEventListener('click', () => {
    setStep(2);
  });
  document.getElementById('btn-welcome-back')?.addEventListener('click', () => setStep(1));
  document.getElementById('btn-welcome-skip')?.addEventListener('click', () => dismiss());
  document.getElementById('btn-welcome-add-role')?.addEventListener('click', () => {
    dismiss();
    window.dispatchEvent(new CustomEvent('open-spawn-picker'));
  });
  document.getElementById('btn-show-welcome')?.addEventListener('click', () => show());
  window.addEventListener('welcome-show-walkthrough', () => show());
  if (!(await alreadySeen())) show();
}
