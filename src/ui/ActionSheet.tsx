/**
 * REQ-SHELL-05b / REQ-KBD-03 — shared ActionSheet (mm_2.0_ui `.nw-action-sheet`).
 *
 * Bottom-anchored modal action menu for narrow/touch contexts:
 * - `role="dialog" aria-modal="true"` over a full-screen backdrop (tap closes);
 * - one action-group card (optional title, row height ≥ 44px, destructive rows
 *   separated at the bottom with `.is-danger`) plus an independent cancel card;
 * - focus trap with wrap-around Tab, Escape close that respects IME composition
 *   and propagation isolation, and focus restoration to the trigger element.
 */
import { type ReactNode, type RefObject, useEffect, useLayoutEffect, useRef } from 'react';
import { handleFocusTrapKey, isComposingEscape } from './focusTrap';

export interface ActionSheetItem {
  readonly id: string;
  readonly label: string;
  readonly icon?: ReactNode;
  /** Destructive rows render last, visually separated, in `--status-error`. */
  readonly danger?: boolean;
  readonly checked?: boolean;
  readonly onSelect: () => void;
}

export interface ActionSheetProps {
  readonly open: boolean;
  readonly title?: string;
  readonly items: readonly ActionSheetItem[];
  readonly cancelLabel?: string;
  readonly onClose: () => void;
  /** Focus restoration target — falls back to the element focused at open time. */
  readonly triggerRef?: RefObject<HTMLElement | null>;
  readonly ariaLabel?: string;
}

export function ActionSheet({
  open,
  title,
  items,
  cancelLabel = 'キャンセル',
  onClose,
  triggerRef,
  ariaLabel,
}: ActionSheetProps) {
  const sheetRef = useRef<HTMLDivElement>(null);
  // Backdrop-close arming — see the backdrop handlers below.
  const backdropArmedRef = useRef(false);

  // Trigger capture + synchronous initial focus + cleanup-based restoration in one
  // layout effect (not rAF): backgrounded or heavily parallel pages can defer
  // animation frames indefinitely, stranding keyboard users outside the modal.
  // The capture must happen before focus moves, or the restore target becomes the
  // sheet's own first row. Restoration lives in the effect CLEANUP so it fires on
  // every close path — including hosts that unmount the sheet instead of flipping
  // `open` (effect bodies never re-run on unmount).
  useLayoutEffect(() => {
    if (!open) return undefined;
    const target = triggerRef?.current ?? (document.activeElement as HTMLElement | null) ?? null;
    sheetRef.current?.querySelector<HTMLElement>('.vw-action-item, .vw-action-cancel')?.focus();
    return () => {
      if (target && document.contains(target)) target.focus();
    };
  }, [open, triggerRef]);

  // Native keydown isolation (BottomSheet parity): React's synthetic stopPropagation
  // cannot be trusted to shield window-level listeners in every embedding (portals,
  // capture-phase handlers), so Escape/Tab/arrow keys are handled by a NATIVE listener
  // on the sheet element itself with native stopPropagation — structural isolation
  // from the App-level global shortcut handler regardless of dispatch order.
  useEffect(() => {
    if (!open) return undefined;
    const sheet = sheetRef.current;
    if (!sheet) return undefined;
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (isComposingEscape(e.keyCode, e.isComposing)) return;
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      if (e.key === 'Tab') {
        if (handleFocusTrapKey(sheet, e.key, e.shiftKey)) e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
        // Arrow-key row navigation matching the mm_2.0_ui reference contract.
        const rows = [...sheet.querySelectorAll<HTMLElement>('.vw-action-item, .vw-action-cancel')];
        if (rows.length > 0) {
          e.preventDefault();
          const idx = rows.indexOf(document.activeElement as HTMLElement);
          if (e.key === 'ArrowDown') rows[(idx + 1) % rows.length]?.focus();
          else if (e.key === 'ArrowUp') rows[(idx - 1 + rows.length) % rows.length]?.focus();
          else if (e.key === 'Home') rows[0]?.focus();
          else rows[rows.length - 1]?.focus();
        }
        e.stopPropagation();
      }
    };
    sheet.addEventListener('keydown', onKeyDown);
    return () => sheet.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  // Danger rows always render last, separated from normal actions.
  const ordered = [...items.filter((i) => !i.danger), ...items.filter((i) => i.danger)];

  return (
    // Backdrop is a plain div — taps on the backdrop itself (not the card) close.
    // The close is armed by pointerdown: a gesture that started BEFORE the sheet
    // opened (the trailing click of the opening long-press) must never dismiss it.
    // biome-ignore lint/a11y/useKeyWithClickEvents lint/a11y/noStaticElementInteractions: keyboard dismissal is handled inside the sheet; the backdrop is a pointer-only affordance
    <div
      className="vw-action-backdrop"
      onPointerDown={(e) => {
        backdropArmedRef.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        const armed = backdropArmedRef.current;
        backdropArmedRef.current = false;
        if (armed && e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={sheetRef}
        className="vw-action-sheet"
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel ?? title ?? '操作メニュー'}
      >
        <div className="vw-action-group">
          {title && <div className="vw-action-title">{title}</div>}
          <div className="vw-action-list">
            {ordered.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`vw-action-item${item.danger ? ' is-danger' : ''}`}
                onClick={() => {
                  onClose();
                  item.onSelect();
                }}
              >
                {item.icon}
                <span className="vw-action-item-label">{item.label}</span>
                {item.checked && (
                  <span className="vw-action-check" aria-hidden="true">
                    ✓
                  </span>
                )}
              </button>
            ))}
          </div>
        </div>
        <div className="vw-action-cancel-wrap">
          <button type="button" className="vw-action-cancel" onClick={onClose}>
            {cancelLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
