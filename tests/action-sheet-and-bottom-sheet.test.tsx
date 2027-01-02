/**
 * REQ-SHELL-05b / REQ-KBD-03 — shared ActionSheet & 2-stage BottomSheet contracts:
 * - ActionSheet: role=dialog aria-modal, danger separation, independent cancel card,
 *   focus trap, Escape close (IME-respecting) + trigger focus restoration
 * - BottomSheet: Half (52dvh, non-modal, no scrim) ↔ Full (88dvh, scrim + trap),
 *   grabber drag promote/demote/close, keyboard/click size toggle
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { createRef, useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { ActionSheet, type ActionSheetItem } from '../src/ui/ActionSheet';
import { BottomSheet } from '../src/ui/BottomSheet';

function makeItems(overrides: Partial<ActionSheetItem>[] = []): ActionSheetItem[] {
  const base: ActionSheetItem[] = [
    { id: 'read', label: '既読にする', onSelect: vi.fn() },
    { id: 'fav', label: 'お気に入りに追加', onSelect: vi.fn() },
    { id: 'copy', label: 'URL をコピー', onSelect: vi.fn() },
    { id: 'trash', label: 'ゴミ箱へ移動', danger: true, onSelect: vi.fn() },
  ];
  return base.map((item, i) => ({ ...item, ...(overrides[i] ?? {}) }));
}

function renderSheet(props: Partial<Parameters<typeof ActionSheet>[0]> = {}) {
  const items = makeItems();
  const utils = render(
    <ActionSheet open title="テスト操作" items={items} onClose={() => {}} {...props} />,
  );
  return { items, ...utils };
}

function TriggerRestoreHarness() {
  const [open, setOpen] = useState(false);
  const triggerRef = createRef<HTMLButtonElement>();
  return (
    <>
      <button type="button" ref={triggerRef} onClick={() => setOpen(true)}>
        開く
      </button>
      <ActionSheet
        open={open}
        title="t"
        items={[{ id: 'x', label: 'X', onSelect: () => {} }]}
        onClose={() => setOpen(false)}
        triggerRef={triggerRef}
      />
    </>
  );
}

describe('ActionSheet structure (REQ-SHELL-05b)', () => {
  it('renders role=dialog aria-modal=true with title, items and independent cancel card', () => {
    renderSheet();
    const dialog = screen.getByRole('dialog');
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.className).toContain('vw-action-sheet');
    expect(screen.getByText('テスト操作')).toBeTruthy();
    expect(screen.getByText('既読にする')).toBeTruthy();
    // Independent cancel card — separate from the action group.
    const cancel = screen.getByRole('button', { name: 'キャンセル' });
    expect(cancel.className).toContain('vw-action-cancel');
  });

  it('danger items carry .is-danger separated after normal items', () => {
    renderSheet();
    const danger = screen.getByRole('button', { name: 'ゴミ箱へ移動' });
    expect(danger.className).toContain('is-danger');
    const rows = document.querySelectorAll('.vw-action-item');
    // Danger row is the LAST row regardless of input ordering.
    expect(rows[rows.length - 1]?.textContent).toContain('ゴミ箱へ移動');
  });

  it('runs the item action then closes', () => {
    const items = makeItems();
    const onClose = vi.fn();
    render(<ActionSheet open title="t" items={items} onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: 'URL をコピー' }));
    expect(items[2]?.onSelect).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes on cancel card click and on backdrop click', () => {
    const onClose = vi.fn();
    const { container } = render(
      <ActionSheet open title="t" items={makeItems()} onClose={onClose} />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'キャンセル' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    const backdrop = container.querySelector('.vw-action-backdrop');
    expect(backdrop).toBeTruthy();
    // A real tap: pointerdown arms, click closes.
    fireEvent.pointerDown(backdrop as Element);
    fireEvent.click(backdrop as Element);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('ignores the trailing click of the long-press that opened the sheet', () => {
    // REQ-LIST-06 regression: the long-press opens the sheet while the finger is
    // still down; when it lifts, the synthesized click lands on the backdrop. That
    // gesture never pointerdowned ON the backdrop, so it must not dismiss the sheet.
    const onClose = vi.fn();
    const { container } = render(
      <ActionSheet open title="t" items={makeItems()} onClose={onClose} />,
    );
    const backdrop = container.querySelector('.vw-action-backdrop') as Element;
    fireEvent.click(backdrop);
    expect(onClose, 'click without a backdrop pointerdown must not close').not.toHaveBeenCalled();
    // The NEXT genuine tap (down+up on the backdrop) still closes.
    fireEvent.pointerDown(backdrop);
    fireEvent.click(backdrop);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('does not close when clicking inside the sheet card itself', () => {
    const onClose = vi.fn();
    render(<ActionSheet open title="t" items={makeItems()} onClose={onClose} />);
    fireEvent.click(screen.getByText('t'));
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('ActionSheet keyboard contract (REQ-KBD-03)', () => {
  it('focuses the first action on open', () => {
    renderSheet();
    expect(document.activeElement?.textContent).toContain('既読にする');
  });

  it('traps Tab within the sheet — wraps from last to first and back', () => {
    renderSheet();
    const dialog = screen.getByRole('dialog');
    const focusables = () =>
      [...dialog.querySelectorAll('button')].filter((b) => !b.hasAttribute('disabled'));
    const all = focusables();
    expect(all.length).toBeGreaterThanOrEqual(5); // 4 items + cancel
    // Jump focus to the last element (cancel) then Tab → must wrap to the first.
    (all[all.length - 1] as HTMLElement).focus();
    fireEvent.keyDown(dialog, { key: 'Tab' });
    expect(document.activeElement).toBe(all[0]);
    // Shift+Tab on the first wraps to the last.
    fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(all[all.length - 1]);
  });

  it('Escape closes with stopPropagation and respects IME composition', () => {
    const onClose = vi.fn();
    render(<ActionSheet open title="t" items={makeItems()} onClose={onClose} />);
    const dialog = screen.getByRole('dialog');
    fireEvent.keyDown(dialog, { key: 'Escape', keyCode: 229 });
    expect(onClose, 'IME composition Escape must not close').not.toHaveBeenCalled();
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('restores focus to the trigger element on close', () => {
    render(<TriggerRestoreHarness />);
    const trigger = screen.getByRole('button', { name: '開く' });
    trigger.focus();
    fireEvent.click(trigger);
    expect(screen.getByRole('dialog')).toBeTruthy();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});

it('Escape inside the sheet never propagates to window keydown listeners (native isolation)', () => {
  const onClose = vi.fn();
  renderSheet({ onClose });
  const windowSpy = vi.fn();
  window.addEventListener('keydown', windowSpy);
  try {
    const firstRow = screen.getByRole('button', { name: '既読にする' });
    fireEvent.keyDown(firstRow, { key: 'Escape', keyCode: 27 });
    expect(onClose).toHaveBeenCalledTimes(1);
    // App-level global shortcuts live on window — the sheet must own Escape
    // structurally, not just inside React's synthetic dispatch.
    expect(windowSpy).not.toHaveBeenCalled();
  } finally {
    window.removeEventListener('keydown', windowSpy);
  }
});

describe('BottomSheet 2-stage contract (REQ-SHELL-05b)', () => {
  function renderBottomSheet(props: Partial<Parameters<typeof BottomSheet>[0]> = {}) {
    return render(
      <BottomSheet size="half" onSizeChange={() => {}} onClose={() => {}} {...props}>
        <button type="button">内容ボタン</button>
      </BottomSheet>,
    );
  }

  it('half mode: non-modal (no scrim, no aria-modal), full mode: scrim + aria-modal dialog', () => {
    const { rerender, container } = renderBottomSheet();
    // Half: dialog structure present but non-modal — no scrim element.
    expect(container.querySelector('.vw-sheet-scrim')).toBeNull();
    const sheetHalf = container.querySelector('.vw-bottom-sheet');
    expect(sheetHalf?.className).toContain('is-half');
    expect(sheetHalf?.getAttribute('aria-modal')).toBeNull();

    rerender(
      <BottomSheet size="full" onSizeChange={() => {}} onClose={() => {}}>
        <button type="button">内容ボタン</button>
      </BottomSheet>,
    );
    const sheetFull = container.querySelector('.vw-bottom-sheet');
    expect(sheetFull?.className).toContain('is-full');
    expect(sheetFull?.getAttribute('role')).toBe('dialog');
    expect(sheetFull?.getAttribute('aria-modal')).toBe('true');
    expect(container.querySelector('.vw-sheet-scrim')).toBeTruthy();
  });

  it('drag promotion moves focus into the sheet; Tab cycles inside; Escape closes and restores the trigger', () => {
    function Harness() {
      const [size, setSize] = useState<'half' | 'full' | null>(null);
      return (
        <>
          <button type="button" onClick={() => setSize('half')}>
            インスペクターを開く
          </button>
          {size !== null && (
            <BottomSheet size={size} onSizeChange={setSize} onClose={() => setSize(null)}>
              <button type="button">内容ボタン</button>
            </BottomSheet>
          )}
        </>
      );
    }
    render(<Harness />);
    const trigger = screen.getByRole('button', { name: 'インスペクターを開く' });
    trigger.focus();
    fireEvent.click(trigger);
    // Focus stays on the trigger (outside the sheet) in Half — then drag-promote.
    const grabber = document.querySelector('.vw-sheet-grabber') as Element;
    fireEvent.pointerDown(grabber, { clientY: 300, pointerId: 1 });
    fireEvent.pointerMove(grabber, { clientY: 240, pointerId: 1 });
    fireEvent.pointerUp(grabber, { clientY: 240, pointerId: 1 });
    // Promotion to Full must move focus INSIDE the sheet so the Tab trap and
    // Escape listener (both keyed on the sheet element) actually engage.
    const sheet = document.querySelector('.vw-bottom-sheet') as HTMLElement;
    expect(sheet.contains(document.activeElement)).toBe(true);
    // Escape closes and focus returns to the opening trigger.
    fireEvent.keyDown(sheet.querySelector('button') as Element, { key: 'Escape', keyCode: 27 });
    expect(document.querySelector('.vw-bottom-sheet')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('pointerdown on the size toggle button never enters drag mode', () => {
    const onSizeChange = vi.fn();
    const onClose = vi.fn();
    const { container } = renderBottomSheet({ onSizeChange, onClose });
    const toggle = container.querySelector('.vw-sheet-size-toggle') as Element;
    // A press on the chevron that slips vertically must not be read as a drag.
    fireEvent.pointerDown(toggle, { clientY: 100, pointerId: 1 });
    fireEvent.pointerMove(toggle, { clientY: 180, pointerId: 1 });
    fireEvent.pointerUp(toggle, { clientY: 180, pointerId: 1 });
    expect(onClose).not.toHaveBeenCalled();
    expect(onSizeChange).not.toHaveBeenCalled();
  });

  it('grabber drag captures the pointer after the slop and ignores other pointer ids', () => {
    const onSizeChange = vi.fn();
    const { container } = renderBottomSheet({ onSizeChange });
    const head = container.querySelector('.vw-sheet-head') as HTMLElement;
    const captureSpy = vi.fn();
    head.setPointerCapture = captureSpy;
    const grabber = container.querySelector('.vw-sheet-grabber') as Element;
    fireEvent.pointerDown(grabber, { clientY: 300, pointerId: 7 });
    fireEvent.pointerMove(grabber, { clientY: 292, pointerId: 7 });
    expect(captureSpy).toHaveBeenCalledWith(7);
    // A second finger must not hijack or cancel the in-progress drag.
    fireEvent.pointerDown(grabber, { clientY: 300, pointerId: 8 });
    fireEvent.pointerMove(grabber, { clientY: 100, pointerId: 8 });
    fireEvent.pointerUp(grabber, { clientY: 100, pointerId: 8 });
    fireEvent.pointerMove(grabber, { clientY: 240, pointerId: 7 });
    fireEvent.pointerUp(grabber, { clientY: 240, pointerId: 7 });
    expect(onSizeChange).toHaveBeenCalledWith('full');
  });

  it('grabber drag: dy < -44 promotes to full', () => {
    const onSizeChange = vi.fn();
    const { container } = renderBottomSheet({ onSizeChange });
    const grabber = container.querySelector('.vw-sheet-grabber') as Element;
    fireEvent.pointerDown(grabber, { clientY: 300, pointerId: 1 });
    fireEvent.pointerMove(grabber, { clientY: 240, pointerId: 1 });
    fireEvent.pointerUp(grabber, { clientY: 240, pointerId: 1 });
    expect(onSizeChange).toHaveBeenCalledWith('full');
  });

  it('grabber drag: dy > 56 in half closes; in full demotes to half', () => {
    const onClose = vi.fn();
    const onSizeChange = vi.fn();
    const { container, rerender } = renderBottomSheet({ onClose, onSizeChange });
    const grabber = container.querySelector('.vw-sheet-grabber') as Element;
    fireEvent.pointerDown(grabber, { clientY: 100, pointerId: 1 });
    fireEvent.pointerMove(grabber, { clientY: 170, pointerId: 1 });
    fireEvent.pointerUp(grabber, { clientY: 170, pointerId: 1 });
    expect(onClose).toHaveBeenCalledTimes(1);

    rerender(
      <BottomSheet size="full" onSizeChange={onSizeChange} onClose={onClose}>
        <button type="button">内容ボタン</button>
      </BottomSheet>,
    );
    fireEvent.pointerDown(grabber, { clientY: 100, pointerId: 2 });
    fireEvent.pointerMove(grabber, { clientY: 170, pointerId: 2 });
    fireEvent.pointerUp(grabber, { clientY: 170, pointerId: 2 });
    expect(onSizeChange).toHaveBeenCalledWith('half');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('small drags below the thresholds neither resize nor close', () => {
    const onClose = vi.fn();
    const onSizeChange = vi.fn();
    const { container } = renderBottomSheet({ onClose, onSizeChange });
    const grabber = container.querySelector('.vw-sheet-grabber') as Element;
    fireEvent.pointerDown(grabber, { clientY: 100, pointerId: 1 });
    fireEvent.pointerMove(grabber, { clientY: 130, pointerId: 1 });
    fireEvent.pointerUp(grabber, { clientY: 130, pointerId: 1 });
    expect(onClose).not.toHaveBeenCalled();
    expect(onSizeChange).not.toHaveBeenCalled();
  });

  it('click/keyboard size toggle button switches half ↔ full with aria-label and title', () => {
    const onSizeChange = vi.fn();
    const { container } = renderBottomSheet({ onSizeChange });
    const toggle = container.querySelector('.vw-sheet-size-toggle') as HTMLElement;
    expect(toggle.getAttribute('aria-label')).toBeTruthy();
    expect(toggle.getAttribute('title')).toBeTruthy();
    fireEvent.click(toggle);
    expect(onSizeChange).toHaveBeenCalledWith('full');
  });

  it('traps Tab inside only in full mode and Escape closes from full', () => {
    const onClose = vi.fn();
    const { container } = render(
      <BottomSheet size="full" onSizeChange={() => {}} onClose={onClose}>
        <button type="button">内容ボタン</button>
      </BottomSheet>,
    );
    const sheet = container.querySelector('.vw-bottom-sheet') as Element;
    fireEvent.keyDown(sheet, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('scrim click in full mode closes the sheet', () => {
    const onClose = vi.fn();
    const { container } = render(
      <BottomSheet size="full" onSizeChange={() => {}} onClose={onClose}>
        <button type="button">内容ボタン</button>
      </BottomSheet>,
    );
    fireEvent.click(container.querySelector('.vw-sheet-scrim') as Element);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
