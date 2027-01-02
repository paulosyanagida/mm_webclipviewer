/**
 * REQ-DOC-05 / REQ-KBD-03 — doc-stage interaction controller:
 * tap-to-toggle HUD with auto-hide, edge-hover reveal classes, and the touch
 * horizontal swipe bridge into the pure `src/core/gesture/swipeGesture` machine.
 *
 * High-frequency gesture output (scroll-column transform, boundary-peek card
 * position/state) is applied through direct DOM mutation inside native touch
 * listeners — React state only changes for rare discrete events (HUD toggle,
 * commit animations), so heavy PDF/EPUB surfaces never re-render per frame.
 */
import { type RefObject, useCallback, useEffect, useRef, useState } from 'react';
import {
  beginSwipe,
  createSwipeContext,
  type SwipeCommit,
  type SwipeSession,
  swipeFinish,
  swipeMove,
} from '../core/gesture/swipeGesture';

export const HUD_AUTO_HIDE_MS = 4000;
export const HUD_SCROLL_HIDE_PX = 24;
export const SWIPE_CLICK_SUPPRESS_MS = 320;
const HUD_INTERACTION_EXTEND_MS = 2000;
/** Edge-hover reveal zones: wide mouse 76px / narrow 44px (REQ-DOC-05). */
export const EDGE_HOVER_WIDE_PX = 76;
export const EDGE_HOVER_NARROW_PX = 44;

/** Non-interactive tap targets must never toggle the HUD (REQ-DOC-05 exclusion list). */
const TAP_EXCLUDE_SELECTOR =
  'a, button, input, textarea, select, mark, .vw-epub-hl, .vw-pdf-rect-marker, [contenteditable="true"], .vw-page-pill, .vw-edge-nav, .vw-swipe-boundary-peek, [role="toolbar"], .vw-sel-popover';

// Content-level inline buttons (`.vw-mark-btn` highlight spans) intentionally stay
// swipe-transparent: a horizontal drag never conflicts with their tap action, and
// the post-swipe click swallow guarantees no accidental activation. UI chrome
// (pill, edge arrows, toolbars, form fields) still blocks swipe starts entirely.
const SWIPE_START_EXCLUDE_SELECTOR =
  '.vw-page-pill, .vw-edge-nav, input, textarea, select, [contenteditable="true"], .vw-sel-popover, [role="toolbar"]';

export interface StagePagingInput {
  /** The article has multiple pages at all (gates single-page fast flick). */
  readonly multiPage: boolean;
  readonly hasPrevPage: boolean;
  readonly hasNextPage: boolean;
  readonly turnPage: (dir: 'prev' | 'next') => void;
}

export interface StageArticleInput {
  readonly hasPrev: boolean;
  readonly hasNext: boolean;
  readonly prevTitle: string | null;
  readonly nextTitle: string | null;
  readonly navigate: (dir: 'prev' | 'next') => void;
}

export interface DocStageInteractionsInput {
  /** Narrow viewport or not — tap HUD is a narrow/touch contract. */
  readonly isNarrow: boolean;
  /** Narrow inspector sheet open — suppresses HUD and swipe entirely. */
  readonly narrowSheetOpen: boolean;
  readonly paging: StagePagingInput;
  readonly articles: StageArticleInput;
  /** Shared scroll column ref forwarded to every surface. */
  readonly scrollRef: RefObject<HTMLElement | null>;
  /** Keyboard/page-jump activity pin — poking the pill also keeps HUD alive. */
  readonly enabled: boolean;
}

export type SwipeAnimClass =
  'anim-page-prev' | 'anim-page-next' | 'anim-article-prev' | 'anim-article-next';

export interface DocStageInteractions {
  readonly stageRef: RefObject<HTMLDivElement | null>;
  readonly hudOpen: boolean;
  readonly swipeAnimClass: SwipeAnimClass | null;
  /** Imperative HUD control for hosts (e.g. force-close when the sheet opens). */
  readonly setHudOpen: (open: boolean) => void;
}

function hasHoverPointer(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true;
  return window.matchMedia('(hover: hover)').matches;
}

function peekText(dir: 'prev' | 'next', armed: boolean, edgeEnd: boolean, title: string | null) {
  const label = edgeEnd
    ? dir === 'prev'
      ? 'リストの先頭'
      : 'リストの末尾'
    : dir === 'prev'
      ? armed
        ? '離して前の記事へ'
        : '前の記事'
      : armed
        ? '離して次の記事へ'
        : '次の記事';
  const sub = edgeEnd
    ? dir === 'prev'
      ? '前の記事はありません'
      : '次の記事はありません'
    : (title ?? '');
  return { label, sub };
}

export function useDocStageInteractions({
  isNarrow,
  narrowSheetOpen,
  paging,
  articles,
  scrollRef,
  enabled,
}: DocStageInteractionsInput): DocStageInteractions {
  const stageRef = useRef<HTMLDivElement>(null);
  const [hudOpen, setHudOpenState] = useState(false);
  const [swipeAnimClass, setSwipeAnimClass] = useState<SwipeAnimClass | null>(null);

  const hudOpenRef = useRef(false);
  const hudTimerRef = useRef<number | null>(null);
  const swipeSessionRef = useRef<SwipeSession | null>(null);
  // A horizontally scrollable <pre> the current gesture started inside — while it
  // can still scroll toward the drag direction, native panning wins outright.
  const preScrollRef = useRef<HTMLElement | null>(null);
  const suppressClickUntilRef = useRef(0);
  const lastDownPointerTypeRef = useRef('mouse');
  const lastScrollTopRef = useRef(0);
  const animTimerRef = useRef<number | null>(null);

  // Latest-input refs — native listeners are bound once per stage element and must
  // never read stale props through a stale closure.
  const inputRef = useRef({ isNarrow, narrowSheetOpen, paging, articles, enabled });
  inputRef.current = { isNarrow, narrowSheetOpen, paging, articles, enabled };

  const clearHudTimer = useCallback(() => {
    if (hudTimerRef.current !== null) {
      window.clearTimeout(hudTimerRef.current);
      hudTimerRef.current = null;
    }
  }, []);

  const scheduleHudAutoHide = useCallback(
    (delay = HUD_AUTO_HIDE_MS) => {
      clearHudTimer();
      if (!hudOpenRef.current) return;
      hudTimerRef.current = window.setTimeout(() => {
        hudTimerRef.current = null;
        if (!hudOpenRef.current) return;
        // Interaction inside the pill (hover/focus) extends rather than hides —
        // the timer re-arms and checks again instead of yanking the controls away.
        const pill = stageRef.current?.querySelector('.vw-page-pill');
        if (pill?.matches(':hover') || pill?.matches(':focus-within')) {
          scheduleHudAutoHide(HUD_INTERACTION_EXTEND_MS);
          return;
        }
        hudOpenRef.current = false;
        setHudOpenState(false);
      }, delay);
    },
    [clearHudTimer],
  );

  const setHudOpen = useCallback(
    (open: boolean) => {
      hudOpenRef.current = open;
      setHudOpenState(open);
      if (open) {
        // Re-baseline the scroll tracker on every open: article switches swap or
        // reset the scroll element WITHOUT a scroll event, so a stale deep value
        // (e.g. 500) would make every later downward delta negative and the
        // > 24px auto-hide could never fire in the fresh article.
        lastScrollTopRef.current = scrollRef.current?.scrollTop ?? 0;
        scheduleHudAutoHide();
      } else {
        clearHudTimer();
      }
    },
    [clearHudTimer, scheduleHudAutoHide, scrollRef],
  );

  // A narrow sheet opening force-closes the HUD — the sheet always wins the bottom edge.
  useEffect(() => {
    if (narrowSheetOpen && hudOpenRef.current) setHudOpen(false);
  }, [narrowSheetOpen, setHudOpen]);

  useEffect(() => {
    return () => {
      clearHudTimer();
      if (animTimerRef.current !== null) window.clearTimeout(animTimerRef.current);
    };
  }, [clearHudTimer]);

  const commitSwipe = useCallback((commit: SwipeCommit) => {
    const anim: SwipeAnimClass =
      commit.type === 'page-turn'
        ? commit.dir === 'next'
          ? 'anim-page-next'
          : 'anim-page-prev'
        : commit.dir === 'next'
          ? 'anim-article-next'
          : 'anim-article-prev';
    if (animTimerRef.current !== null) window.clearTimeout(animTimerRef.current);
    setSwipeAnimClass(anim);
    animTimerRef.current = window.setTimeout(() => {
      animTimerRef.current = null;
      setSwipeAnimClass(null);
    }, 280);
    const { paging: p, articles: a } = inputRef.current;
    if (commit.type === 'page-turn') p.turnPage(commit.dir);
    else a.navigate(commit.dir);
  }, []);

  // Native gesture + HUD listeners — bound once per stage element. React synthetic
  // touchmove is passive at the root, so preventDefault requires native listeners.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;

    const buildContext = (scroller: HTMLElement | null) => {
      const { paging: p, articles: a } = inputRef.current;
      const horizontallyScrollable = Boolean(
        scroller && scroller.scrollWidth > scroller.clientWidth + 2,
      );
      return createSwipeContext({
        stageWidth: stage.getBoundingClientRect().width || 390,
        horizontallyScrollable,
        innerCanScrollLeft: horizontallyScrollable && scroller !== null && scroller.scrollLeft > 1,
        innerCanScrollRight:
          horizontallyScrollable && scroller !== null
            ? scroller.scrollLeft + scroller.clientWidth < scroller.scrollWidth - 1
            : false,
        hasPrevPage: p.hasPrevPage,
        hasNextPage: p.hasNextPage,
        hasPrevArticle: a.hasPrev,
        hasNextArticle: a.hasNext,
        multiPage: p.multiPage,
      });
    };

    const peekEl = () => stage.querySelector<HTMLElement>('.vw-swipe-boundary-peek');

    const applyPeek = (
      side: 'prev' | 'next',
      armed: boolean,
      edgeEnd: boolean,
      opacity: number,
      slideOffset: number,
    ) => {
      const el = peekEl();
      if (!el) return;
      const { articles: a } = inputRef.current;
      const title = side === 'prev' ? a.prevTitle : a.nextTitle;
      const { label, sub } = peekText(side, armed, edgeEnd, title);
      el.className = `vw-swipe-boundary-peek side-${side}${armed ? ' is-armed' : ''}${edgeEnd ? ' is-edge-end' : ''}`;
      el.style.opacity = String(opacity.toFixed(2));
      el.style.transform = `translate3d(${slideOffset.toFixed(1)}px, -50%, 0)${armed ? ' scale(1.03)' : ''}`;
      const labelEl = el.querySelector('.vw-sbp-label');
      const titleEl = el.querySelector('.vw-sbp-title');
      if (labelEl) labelEl.textContent = label;
      if (titleEl) titleEl.textContent = sub;
    };

    const resetPeek = () => {
      const el = peekEl();
      if (!el) return;
      el.className = 'vw-swipe-boundary-peek';
      el.style.opacity = '0';
    };

    const applyTranslate = (tx: number) => {
      const sc = scrollRef.current;
      if (sc) sc.style.transform = tx === 0 ? '' : `translateX(${tx.toFixed(1)}px)`;
    };

    const snapBack = () => {
      const sc = scrollRef.current;
      if (!sc) return;
      sc.classList.add('is-snapping');
      sc.style.transform = '';
      window.setTimeout(() => sc.classList.remove('is-snapping'), 220);
    };

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) {
        swipeSessionRef.current = null;
        return;
      }
      if (!inputRef.current.enabled || inputRef.current.narrowSheetOpen) {
        swipeSessionRef.current = null;
        return;
      }
      const target = e.target as HTMLElement | null;
      if (target?.closest(SWIPE_START_EXCLUDE_SELECTOR)) {
        swipeSessionRef.current = null;
        return;
      }
      // Horizontally scrollable <pre> keeps native panning while it can still
      // scroll in the drag direction; once it reaches that edge mid-gesture, the
      // session start is rebased to the current position and the swipe machine
      // takes over from there (REQ-DOC-05 edge transition — no visual jump).
      const pre = target?.closest('pre');
      preScrollRef.current = pre && pre.scrollWidth > pre.clientWidth + 2 ? pre : null;
      const t = e.touches[0];
      if (!t) return;
      swipeSessionRef.current = beginSwipe(t.clientX, t.clientY, Date.now());
    };

    const onTouchMove = (e: TouchEvent) => {
      const session = swipeSessionRef.current;
      if (!session || e.touches.length !== 1) return;
      const t = e.touches[0];
      if (!t) return;
      const pre = preScrollRef.current;
      if (pre && session.phase !== 'horizontal') {
        const rawDx = t.clientX - session.startX;
        const canScrollLeft = pre.scrollLeft > 1;
        const canScrollRight = pre.scrollLeft + pre.clientWidth < pre.scrollWidth - 1;
        const nativeWins =
          Math.abs(rawDx) < 5 || (rawDx > 0 && canScrollLeft) || (rawDx < 0 && canScrollRight);
        if (nativeWins) return;
        // Edge reached — rebase the session so the machine measures dx/axis-lock
        // from this point; without the rebase the consumed pre-scroll distance
        // would produce a sudden large translate.
        swipeSessionRef.current = beginSwipe(t.clientX, t.clientY, Date.now());
        preScrollRef.current = null;
        return;
      }
      const scroller = scrollRef.current;
      const ctx = buildContext(scroller);
      const out = swipeMove(session, t.clientX, t.clientY, Date.now(), ctx);
      swipeSessionRef.current = out.session;
      if (out.session.phase === 'horizontal') {
        // Horizontal lock owns the gesture — native scroll/overscroll must yield.
        if (e.cancelable) e.preventDefault();
      }
      if (out.frame.kind === 'intra') {
        resetPeek();
        applyTranslate(out.frame.translateX);
      } else if (out.frame.kind === 'boundary') {
        applyTranslate(out.frame.translateX);
        applyPeek(
          out.frame.peek.side,
          out.frame.peek.armed,
          out.frame.peek.edgeEnd,
          out.frame.peek.opacity,
          out.frame.peek.slideOffset,
        );
      }
    };

    const finish = (cancelled: boolean, x?: number, y?: number) => {
      const session = swipeSessionRef.current;
      swipeSessionRef.current = null;
      preScrollRef.current = null;
      if (session?.phase !== 'horizontal') return;
      // Swipe end must never be reinterpreted as a HUD-toggling tap.
      suppressClickUntilRef.current = Date.now() + SWIPE_CLICK_SUPPRESS_MS;
      resetPeek();
      const scroller = scrollRef.current;
      const ctx = buildContext(scroller);
      const endX = x ?? session.startX;
      const endY = y ?? session.startY;
      const result = swipeFinish(session, endX, endY, Date.now(), ctx, cancelled);
      if (result.commit) {
        const sc = scrollRef.current;
        if (sc) sc.style.transform = '';
        commitSwipe(result.commit);
      } else {
        snapBack();
      }
    };

    const onTouchEnd = (e: TouchEvent) => {
      const t = e.changedTouches[0];
      finish(false, t?.clientX, t?.clientY);
    };
    const onTouchCancel = () => finish(true);

    // ── Tap-to-toggle HUD + scroll auto-hide + edge hover ────────────────
    const onPointerDown = (e: PointerEvent) => {
      lastDownPointerTypeRef.current = e.pointerType || 'mouse';
    };

    const onClick = (e: MouseEvent) => {
      if (Date.now() < suppressClickUntilRef.current) return;
      const { isNarrow: narrow, narrowSheetOpen: sheetOpen, enabled: en } = inputRef.current;
      if (!en || sheetOpen) return;
      const isTouchTap =
        lastDownPointerTypeRef.current === 'touch' || lastDownPointerTypeRef.current === 'pen';
      if (!isTouchTap && !narrow) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest(TAP_EXCLUDE_SELECTOR)) return;
      // An active text selection means the user is selecting, not tapping chrome.
      const selection = window.getSelection?.()?.toString() ?? '';
      if (selection.trim().length > 0) return;
      setHudOpen(!hudOpenRef.current);
    };

    const onScrollCapture = (e: Event) => {
      const scroller = e.target as HTMLElement;
      if (!(scroller instanceof HTMLElement) || !scroller.classList.contains('vw-scroll')) return;
      const cur = scroller.scrollTop;
      if (hudOpenRef.current && cur - lastScrollTopRef.current > HUD_SCROLL_HIDE_PX) {
        setHudOpen(false);
      }
      lastScrollTopRef.current = cur;
    };

    // Edge hover reveal (mouse only): wide 76px / narrow 44px zones at stage edges.
    const onPointerMove = (e: PointerEvent) => {
      if (e.pointerType === 'touch' || !hasHoverPointer()) return;
      const rect = stage.getBoundingClientRect();
      if (!rect.width) return;
      const zone = inputRef.current.isNarrow ? EDGE_HOVER_NARROW_PX : EDGE_HOVER_WIDE_PX;
      const inX = e.clientX >= rect.left && e.clientX <= rect.right;
      const inY = e.clientY >= rect.top && e.clientY <= rect.bottom;
      stage.classList.toggle('hover-left', inX && inY && e.clientX - rect.left <= zone);
      stage.classList.toggle('hover-right', inX && inY && rect.right - e.clientX <= zone);
    };
    const onPointerLeave = () => {
      stage.classList.remove('hover-left', 'hover-right');
    };

    // HUD interactions keep it alive — clicks inside pill/edge nav re-arm the timer.
    const onHudInteraction = (e: Event) => {
      const target = e.target as HTMLElement | null;
      if (hudOpenRef.current && target?.closest('.vw-page-pill, .vw-edge-nav')) {
        scheduleHudAutoHide();
      }
    };

    const onClickCapture = (e: MouseEvent) => {
      if (Date.now() < suppressClickUntilRef.current) {
        e.preventDefault();
        e.stopPropagation();
      }
    };

    stage.addEventListener('click', onClickCapture, true);
    stage.addEventListener('touchstart', onTouchStart, { passive: true });
    stage.addEventListener('touchmove', onTouchMove, { passive: false });
    stage.addEventListener('touchend', onTouchEnd, { passive: true });
    stage.addEventListener('touchcancel', onTouchCancel, { passive: true });
    stage.addEventListener('pointerdown', onPointerDown, { passive: true });
    stage.addEventListener('click', onClick);
    stage.addEventListener('scroll', onScrollCapture, true);
    stage.addEventListener('pointermove', onPointerMove, { passive: true });
    stage.addEventListener('pointerleave', onPointerLeave);
    stage.addEventListener('click', onHudInteraction);
    return () => {
      stage.removeEventListener('click', onClickCapture, true);
      stage.removeEventListener('touchstart', onTouchStart);
      stage.removeEventListener('touchmove', onTouchMove);
      stage.removeEventListener('touchend', onTouchEnd);
      stage.removeEventListener('touchcancel', onTouchCancel);
      stage.removeEventListener('pointerdown', onPointerDown);
      stage.removeEventListener('click', onClick);
      stage.removeEventListener('scroll', onScrollCapture, true);
      stage.removeEventListener('pointermove', onPointerMove);
      stage.removeEventListener('pointerleave', onPointerLeave);
      stage.removeEventListener('click', onHudInteraction);
    };
  }, [commitSwipe, scheduleHudAutoHide, scrollRef, setHudOpen]);

  return { stageRef, hudOpen, swipeAnimClass, setHudOpen };
}
