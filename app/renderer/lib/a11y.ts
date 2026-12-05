/**
 * Shared keyboard-focus helpers. Components opt in by importing these helpers;
 * this module deliberately does not install global listeners or mutate styles.
 */

export const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

export function getFocusableElements(container: ParentNode): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
    .filter((element) => !element.hidden && element.getAttribute('aria-hidden') !== 'true');
}

export function getFocusLoopTarget(
  elements: readonly HTMLElement[],
  activeElement: Element | null,
  backwards: boolean,
): HTMLElement | null {
  if (elements.length === 0) return null;

  const activeIndex = activeElement instanceof HTMLElement ? elements.indexOf(activeElement) : -1;
  if (backwards) return activeIndex <= 0 ? elements[elements.length - 1] : elements[activeIndex - 1];
  return activeIndex === elements.length - 1 ? elements[0] : elements[activeIndex + 1];
}

export function focusFirst(container: ParentNode, fallback?: HTMLElement): boolean {
  const target = getFocusableElements(container)[0] ?? fallback;
  if (!target) return false;
  target.focus();
  return true;
}
