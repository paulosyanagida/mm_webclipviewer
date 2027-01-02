/**
 * REQ-SHELL-05b / REQ-KBD-03 — 2-stage narrow BottomSheet (mm_2.0_ui `bindSheetDrag`).
 *
 * - **Half** (52dvh, `.is-half`): no scrim — the article behind stays visible and
 *   interactive; the sheet is a plain non-modal region.
 * - **Full** (88dvh, `.is-full`): dimming scrim + `role="dialog" aria-modal="true"`
 *   with a Tab focus trap; scrim click and Escape close the sheet.
 * - Grabber vertical drag: `dy < -44px` promotes to Full, `dy > 56px` demotes
 *   Full→Half or closes from Half. A click/keyboard toggle mirrors the same
 *   transition for non-drag users (aria-label + title, coarse ≥ 44px in CSS).
 */
import {
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useLayoutEffect,
  useRef,
} from 'react';
import { handleFocusTrapKey, isComposingEscape, listFocusable } from './focusTrap';
import { MaximizeIcon, MinimizeIcon } from './icons';

export type BottomSheetSize = 'half' | 'full';

export interface BottomSheetProps {
  readonly size: BottomSheetSize;
  readonly onSizeChange: (size: BottomSheetSize) => void;
  readonly onClose: () => void;
  readonly children: ReactNode;
  readonly ariaLabel?: string;
}

const DRAG_PROMOTE_PX = -44;
const DRAG_DEMOTE_PX = 56;
const DRAG_START_SLOP_PX = 6;

export function BottomSheet({
  size,
  onSizeChange,
  onClose,
  children,
  ariaLabel = 'インスペクター',
}: BottomSheetProps) {
  const sheetRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{
    startY: number;
    pointerId: number | null;
    active: boolean;
    dragged: boolean;
  }>({
    startY: 0,
    pointerId: null,
    active: false,
    dragged: false,
  });

  const isFull = size === 'full';

  // Full-mode engagement requires focus INSIDE the sheet: the Tab trap and
  // Escape listener are keyed on the sheet element, so focus stranded outside
  // (e.g. on the inspector trigger after a drag promotion) would let Tab escape
  // behind the scrim. Move focus synchronously on every promotion path — drag,
  // chevron or keyboard — but only when it is not already inside.
  useLayoutEffect(() => {
    if (!isFull) return;
    const sheet = sheetRef.current;
    if (!sheet || sheet.contains(document.activeElement)) return;
    const target = listFocusable(sheet)[0] ?? sheet;
    target.focus();
  }, [isFull]);

  // REQ-KBD-03 trigger restoration: the sheet mounts when the inspector opens —
  // capture the invoking element once and hand focus back when the sheet unmounts
  // (close button, grabber drag-down, scrim tap or Escape all end here).
  useEffect(() => {
    const trigger = document.activeElement as HTMLElement | null;
    return () => {
      if (trigger && document.contains(trigger)) trigger.focus();
    };
  }, []);

  const resetDrag = () => {
    dragRef.current = { startY: 0, pointerId: null, active: false, dragged: false };
  };

  const onGrabberPointerDown = (e: ReactPointerEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    // The chevron toggle is a click/keyboard control — a press on it must never
    // be interpreted as the start of a drag.
    if ((e.target as HTMLElement | null)?.closest('button')) return;
    // A second finger must not hijack an in-progress drag.
    if (dragRef.current.active) return;
    dragRef.current = { startY: e.clientY, pointerId: e.pointerId, active: true, dragged: false };
  };

  const onGrabberPointerMove = (e: ReactPointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag.active || drag.dragged || e.pointerId !== drag.pointerId) return;
    if (Math.abs(e.clientY - drag.startY) > DRAG_START_SLOP_PX) {
      drag.dragged = true;
      // The head strip is only 28px tall — without capture the gesture dies the
      // moment the finger leaves it, long before the -44/56px thresholds.
      try {
        e.currentTarget.setPointerCapture?.(e.pointerId);
      } catch {
        // jsdom and legacy engines may throw for untracked pointers — capture is best-effort.
      }
    }
  };

  const finishGrabberDrag = (clientY: number, pointerId: number) => {
    const drag = dragRef.current;
    if (!drag.active || pointerId !== drag.pointerId) return;
    resetDrag();
    if (!drag.dragged) return;
    const dy = clientY - drag.startY;
    if (dy < DRAG_PROMOTE_PX) {
      if (!isFull) onSizeChange('full');
    } else if (dy > DRAG_DEMOTE_PX) {
      if (isFull) onSizeChange('half');
      else onClose();
    }
  };

  // Keyboard handling attaches via ref: in half mode the sheet container is a plain
  // presentational wrapper (the inner aside carries the landmark), so it must not
  // look like an interactive element. Events bubble up from focused descendants
  // exactly as a JSX onKeyDown would.
  useEffect(() => {
    const sheet = sheetRef.current;
    if (!sheet) return;
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      // Escape dismissal is a Full-mode (modal) behavior — Half is a non-modal
      // region whose contents must keep their own key handling undisturbed.
      if (!isFull) return;
      if (e.key === 'Escape') {
        if (isComposingEscape(e.keyCode, e.isComposing)) return;
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      if (e.key === 'Tab') {
        if (handleFocusTrapKey(sheet, e.key, e.shiftKey)) e.preventDefault();
      }
    };
    sheet.addEventListener('keydown', onKeyDown);
    return () => sheet.removeEventListener('keydown', onKeyDown);
  }, [isFull, onClose]);

  const sizeToggleLabel = isFull ? '半画面へ戻す' : '全画面へ広げる';

  const scrim = isFull ? (
    <button
      type="button"
      className="vw-sheet-scrim"
      aria-label="インスペクターを閉じる"
      tabIndex={-1}
      onClick={onClose}
    />
  ) : null;

  return (
    <>
      {scrim}
      <div
        ref={sheetRef}
        className={`vw-bottom-sheet${isFull ? ' is-full' : ' is-half'}`}
        tabIndex={-1}
        {...(isFull
          ? { role: 'dialog', 'aria-modal': 'true' as const, 'aria-label': ariaLabel }
          : {})}
      >
        <div
          className="vw-sheet-head"
          onPointerDown={onGrabberPointerDown}
          onPointerMove={onGrabberPointerMove}
          onPointerUp={(e) => finishGrabberDrag(e.clientY, e.pointerId)}
          onPointerCancel={resetDrag}
        >
          {/* Drag-handle visuals are presentational — the pointer gesture is handled
              on the head strip; keyboard/click users get the chevron toggle instead. */}
          <span className="vw-sheet-grabber" aria-hidden="true" />
          <button
            type="button"
            className="vw-ib vw-sheet-size-toggle"
            aria-label={sizeToggleLabel}
            title={sizeToggleLabel}
            onClick={() => onSizeChange(isFull ? 'half' : 'full')}
          >
            {isFull ? <MinimizeIcon size={13} /> : <MaximizeIcon size={13} />}
          </button>
        </div>
        <div className="vw-sheet-body">{children}</div>
      </div>
    </>
  );
}
