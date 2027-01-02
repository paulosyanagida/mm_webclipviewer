/**
 * Shared focus helpers for modal surfaces (REQ-KBD-03):
 * ActionSheet, Full BottomSheet, drawers — Tab/Shift+Tab cycle inside the
 * container and closing restores focus to the invoking trigger element.
 */

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function listFocusable(container: HTMLElement): HTMLElement[] {
  // No layout-based visibility filter (jsdom has no layout) — sheets/dialogs only
  // render their rows when visible, so selector matching plus the `hidden`
  // attribute is a sufficient and deterministic contract.
  return [...container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter(
    (el) => !el.closest('[hidden]'),
  );
}

/**
 * Keydown handler factory — returns true when the key was consumed.
 * Tab/Shift+Tab wrap around the container's focusable elements.
 */
export function handleFocusTrapKey(
  container: HTMLElement,
  key: string,
  shiftKey: boolean,
): boolean {
  if (key !== 'Tab') return false;
  const focusables = listFocusable(container);
  if (focusables.length === 0) return true;
  const active = container.ownerDocument.activeElement as HTMLElement | null;
  const idx = active ? focusables.indexOf(active) : -1;
  let next: number;
  if (shiftKey) {
    next = idx <= 0 ? focusables.length - 1 : idx - 1;
  } else {
    next = idx === -1 || idx >= focusables.length - 1 ? 0 : idx + 1;
  }
  focusables[next]?.focus();
  return true;
}

/** IME guard shared by every Escape-sensitive surface (REQ-KBD-03 contract). */
export function isComposingEscape(keyCode: number, isComposing: boolean): boolean {
  return isComposing || keyCode === 229;
}
