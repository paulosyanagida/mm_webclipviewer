/**
 * REQ-DOC-05 — narrow/touch tap HUD contract:
 * default hidden → non-interactive tap toggles visible → auto-hides after 4 s →
 * downward scroll > 24px hides immediately → interactive elements and active
 * text selection never toggle.
 */
import { act, fireEvent, render } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useDocStageInteractions } from '../src/ui/useDocStageInteractions';

const PAGING = {
  multiPage: false,
  hasPrevPage: false,
  hasNextPage: false,
  turnPage: () => {},
};
const ARTICLES = {
  hasPrev: true,
  hasNext: true,
  prevTitle: '前の記事タイトル',
  nextTitle: '次の記事タイトル',
  navigate: () => {},
};

function Harness({
  isNarrow = true,
  narrowSheetOpen = false,
  enabled = true,
}: {
  isNarrow?: boolean;
  narrowSheetOpen?: boolean;
  enabled?: boolean;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const { stageRef, hudOpen } = useDocStageInteractions({
    isNarrow,
    narrowSheetOpen,
    paging: PAGING,
    articles: ARTICLES,
    scrollRef,
    enabled,
  });
  return (
    <div ref={stageRef} className="vw-doc-stage-wrap" data-hud={hudOpen ? 'open' : 'closed'}>
      <div ref={scrollRef} className="vw-scroll" data-testid="scroller">
        <p data-testid="plain-text">本文テキスト</p>
        <button type="button" data-testid="inner-button">
          操作
        </button>
        <nav className="vw-page-pill" data-testid="pill" aria-label="ページ送り" />
      </div>
    </div>
  );
}

function hudState(container: HTMLElement): string {
  return container.querySelector('.vw-doc-stage-wrap')?.getAttribute('data-hud') ?? 'missing';
}

describe('tap HUD controller (REQ-DOC-05)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('starts hidden, toggles open on a non-interactive tap, toggles closed on the next', () => {
    const { container, getByTestId } = render(<Harness />);
    expect(hudState(container)).toBe('closed');
    fireEvent.pointerDown(getByTestId('plain-text'), { pointerType: 'touch' });
    fireEvent.click(getByTestId('plain-text'));
    expect(hudState(container)).toBe('open');
    fireEvent.pointerDown(getByTestId('plain-text'), { pointerType: 'touch' });
    fireEvent.click(getByTestId('plain-text'));
    expect(hudState(container)).toBe('closed');
  });

  it('auto-hides after 4000ms of no interaction', () => {
    const { container, getByTestId } = render(<Harness />);
    fireEvent.pointerDown(getByTestId('plain-text'), { pointerType: 'touch' });
    fireEvent.click(getByTestId('plain-text'));
    expect(hudState(container)).toBe('open');
    act(() => {
      vi.advanceTimersByTime(4100);
    });
    expect(hudState(container)).toBe('closed');
  });

  it('stays visible when the pill is focused at the deadline, then hides later', () => {
    const { container, getByTestId } = render(<Harness />);
    fireEvent.pointerDown(getByTestId('plain-text'), { pointerType: 'touch' });
    fireEvent.click(getByTestId('plain-text'));
    expect(hudState(container)).toBe('open');
    // jsdom focus-within: focus inside the pill — the deadline must extend, not hide.
    const pill = getByTestId('pill');
    const innerBtn = document.createElement('button');
    pill.appendChild(innerBtn);
    innerBtn.focus();
    act(() => {
      vi.advanceTimersByTime(4100);
    });
    expect(hudState(container)).toBe('open');
    innerBtn.blur();
    act(() => {
      vi.advanceTimersByTime(2100);
    });
    expect(hudState(container)).toBe('closed');
  });

  it('hides immediately on downward scroll beyond 24px', () => {
    const { container, getByTestId } = render(<Harness />);
    fireEvent.pointerDown(getByTestId('plain-text'), { pointerType: 'touch' });
    fireEvent.click(getByTestId('plain-text'));
    expect(hudState(container)).toBe('open');
    const scroller = getByTestId('scroller');
    Object.defineProperty(scroller, 'scrollTop', { value: 40, configurable: true });
    fireEvent.scroll(scroller);
    expect(hudState(container)).toBe('closed');
  });

  it('scroll residue from a previous article never blocks scroll-hide after re-opening', () => {
    const { container, getByTestId } = render(<Harness />);
    const scroller = getByTestId('scroller');
    // Previous article scrolled deep — the tracker learns 500.
    Object.defineProperty(scroller, 'scrollTop', { value: 500, configurable: true });
    fireEvent.scroll(scroller);
    // Article switch resets scrollTop to 0 WITHOUT a scroll event (element swap).
    Object.defineProperty(scroller, 'scrollTop', { value: 0, configurable: true });
    // Open the HUD at the fresh article top, then scroll down 60px.
    fireEvent.pointerDown(getByTestId('plain-text'), { pointerType: 'touch' });
    fireEvent.click(getByTestId('plain-text'));
    expect(hudState(container)).toBe('open');
    Object.defineProperty(scroller, 'scrollTop', { value: 60, configurable: true });
    fireEvent.scroll(scroller);
    // 60 - 500 is negative — without a reset on HUD open the hide never fires.
    expect(hudState(container)).toBe('closed');
  });

  it('small downward scrolls within 24px keep the HUD open', () => {
    const { container, getByTestId } = render(<Harness />);
    fireEvent.pointerDown(getByTestId('plain-text'), { pointerType: 'touch' });
    fireEvent.click(getByTestId('plain-text'));
    const scroller = getByTestId('scroller');
    Object.defineProperty(scroller, 'scrollTop', { value: 20, configurable: true });
    fireEvent.scroll(scroller);
    expect(hudState(container)).toBe('open');
  });

  it('never toggles from interactive elements (buttons, pill)', () => {
    const { container, getByTestId } = render(<Harness />);
    fireEvent.pointerDown(getByTestId('inner-button'), { pointerType: 'touch' });
    fireEvent.click(getByTestId('inner-button'));
    expect(hudState(container)).toBe('closed');
    fireEvent.pointerDown(getByTestId('pill'), { pointerType: 'touch' });
    fireEvent.click(getByTestId('pill'));
    expect(hudState(container)).toBe('closed');
  });

  it('never toggles while a text selection is active', () => {
    const { container, getByTestId } = render(<Harness />);
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(getByTestId('plain-text'));
    selection?.removeAllRanges();
    selection?.addRange(range);
    fireEvent.pointerDown(getByTestId('plain-text'), { pointerType: 'touch' });
    fireEvent.click(getByTestId('plain-text'));
    expect(hudState(container)).toBe('closed');
    selection?.removeAllRanges();
  });

  it('narrow sheet open suppresses the toggle entirely', () => {
    const { container, getByTestId } = render(<Harness narrowSheetOpen />);
    fireEvent.pointerDown(getByTestId('plain-text'), { pointerType: 'touch' });
    fireEvent.click(getByTestId('plain-text'));
    expect(hudState(container)).toBe('closed');
  });

  it('mouse clicks in narrow viewport also toggle (narrow contract covers pen/mouse)', () => {
    const { container, getByTestId } = render(<Harness isNarrow />);
    fireEvent.pointerDown(getByTestId('plain-text'), { pointerType: 'mouse' });
    fireEvent.click(getByTestId('plain-text'));
    expect(hudState(container)).toBe('open');
  });

  it('mouse clicks in WIDE viewport never toggle the HUD (desktop hover contract intact)', () => {
    const { container, getByTestId } = render(<Harness isNarrow={false} />);
    fireEvent.pointerDown(getByTestId('plain-text'), { pointerType: 'mouse' });
    fireEvent.click(getByTestId('plain-text'));
    expect(hudState(container)).toBe('closed');
  });
});
