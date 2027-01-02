/**
 * REQ-DOC-05 / REQ-KBD-03 — pure touch horizontal swipe state machine.
 *
 * Dual-runtime rule #1: this module is 100% platform-agnostic. Every input that
 * would otherwise require the DOM (scroll metrics, stage width, paging targets)
 * arrives through the context object, so axis locking, resistance curves, armed
 * thresholds and commit decisions are exhaustively unit-testable in plain Node.
 *
 * Two distinct gesture families share one axis lock:
 * - **intra-article paging** — multi-page articles (bundle sheets / PDF pages /
 *   EPUB chapters) follow the finger 1:1 up to ±45% of the stage width and turn
 *   the page past `max(56px, width*0.20)` or on a fast flick;
 * - **article-boundary navigation** — at the first/last page (or for single-page
 *   articles) the drag rubber-bands with `pow(absDx, 0.72)` resistance, reveals
 *   the boundary peek card and commits cross-article navigation only past
 *   `max(96px, width*0.32)` (plus a fast-flick path for single-page articles).
 */

export interface SwipeContextInput {
  /** Width of the doc stage in px — scales caps and thresholds. */
  readonly stageWidth: number;
  /** True when the inner scroll column can pan horizontally (zoomed PDF/image). */
  readonly horizontallyScrollable: boolean;
  /** Inner scroller still has room toward the left (scrollLeft > 1). */
  readonly innerCanScrollLeft: boolean;
  /** Inner scroller still has room toward the right. */
  readonly innerCanScrollRight: boolean;
  /** A previous page/sheet/chapter exists inside the current article. */
  readonly hasPrevPage: boolean;
  /** A next page/sheet/chapter exists inside the current article. */
  readonly hasNextPage: boolean;
  /** A previous article exists in the list ordering. */
  readonly hasPrevArticle: boolean;
  /** A next article exists in the list ordering. */
  readonly hasNextArticle: boolean;
  /** The current article has multiple pages at all (gates the fast-flick path). */
  readonly multiPage: boolean;
}

export type SwipeContext = Readonly<SwipeContextInput>;

export function createSwipeContext(input: SwipeContextInput): SwipeContext {
  return Object.freeze({ ...input });
}

export type SwipePhase = 'pending' | 'vertical' | 'horizontal';

export interface SwipeSession {
  readonly startX: number;
  readonly startY: number;
  readonly startTime: number;
  readonly phase: SwipePhase;
}

export interface BoundaryPeekState {
  readonly side: 'prev' | 'next';
  /** Threshold reached with an existing target — accent emphasis + release hint. */
  readonly armed: boolean;
  /** No navigation target in this direction (list start/end). */
  readonly edgeEnd: boolean;
  /** 0..1 approach toward the armed threshold. */
  readonly progress: number;
  /** Peek card opacity — ramps slightly faster than progress. */
  readonly opacity: number;
  /** Horizontal slide-in offset for the peek card in px. */
  readonly slideOffset: number;
}

export type SwipeFrame =
  | { readonly kind: 'pending' }
  | { readonly kind: 'vertical' }
  | {
      readonly kind: 'intra';
      readonly dir: 'prev' | 'next';
      readonly dx: number;
      readonly translateX: number;
    }
  | {
      readonly kind: 'boundary';
      readonly dir: 'prev' | 'next';
      readonly dx: number;
      readonly translateX: number;
      readonly peek: BoundaryPeekState;
    };

export type SwipeCommit =
  | { readonly type: 'page-turn'; readonly dir: 'prev' | 'next' }
  | { readonly type: 'article-nav'; readonly dir: 'prev' | 'next' };

export interface SwipeMoveResult {
  readonly session: SwipeSession;
  readonly frame: SwipeFrame;
}

export interface SwipeFinishResult {
  readonly commit: SwipeCommit | null;
}

// Decision thresholds (REQ-DOC-05 contracts — do not tune casually).
export const SWIPE_AXIS_UNDECIDED_PX = 10;
export const SWIPE_VERTICAL_DOMINANCE = 0.85;
export const INTRA_DRAG_CAP_RATIO = 0.45;
export const INTRA_COMMIT_MIN_PX = 56;
export const INTRA_COMMIT_WIDTH_RATIO = 0.2;
export const INTRA_FLICK_VELOCITY = 0.45;
export const INTRA_FLICK_MIN_PX = 28;
export const RUBBER_TARGET_CAP_PX = 68;
export const RUBBER_EDGE_CAP_PX = 30;
export const RUBBER_TARGET_FACTOR = 2.1;
export const RUBBER_EDGE_FACTOR = 0.95;
export const RUBBER_EXPONENT = 0.72;
export const BOUNDARY_COMMIT_MIN_PX = 96;
export const BOUNDARY_COMMIT_WIDTH_RATIO = 0.32;
export const BOUNDARY_FLICK_VELOCITY = 0.75;
export const BOUNDARY_FLICK_MIN_PX = 64;
export const PEEK_SLIDE_PX = 16;

export function beginSwipe(startX: number, startY: number, startTime: number): SwipeSession {
  return { startX, startY, startTime, phase: 'pending' };
}

function resolveDir(dx: number): 'prev' | 'next' {
  return dx > 0 ? 'prev' : 'next';
}

/** True when the drag direction still has a page to turn inside the article. */
function isIntraDirection(ctx: SwipeContext, dir: 'prev' | 'next'): boolean {
  return dir === 'prev' ? ctx.hasPrevPage : ctx.hasNextPage;
}

function hasArticleTarget(ctx: SwipeContext, dir: 'prev' | 'next'): boolean {
  return dir === 'prev' ? ctx.hasPrevArticle : ctx.hasNextArticle;
}

export function intraTranslateX(dx: number, stageWidth: number): number {
  const cap = stageWidth * INTRA_DRAG_CAP_RATIO;
  return Math.max(-cap, Math.min(cap, dx));
}

/** Diminishing-returns rubber-band displacement for boundary drags. */
export function rubberBandTranslateX(absDx: number, sign: 1 | -1, hasTarget: boolean): number {
  const cap = hasTarget ? RUBBER_TARGET_CAP_PX : RUBBER_EDGE_CAP_PX;
  const factor = hasTarget ? RUBBER_TARGET_FACTOR : RUBBER_EDGE_FACTOR;
  return sign * Math.min(cap, absDx ** RUBBER_EXPONENT * factor);
}

export function boundaryThresholdPx(stageWidth: number): number {
  return Math.max(BOUNDARY_COMMIT_MIN_PX, stageWidth * BOUNDARY_COMMIT_WIDTH_RATIO);
}

function intraCommitThresholdPx(stageWidth: number): number {
  return Math.max(INTRA_COMMIT_MIN_PX, stageWidth * INTRA_COMMIT_WIDTH_RATIO);
}

function lockAxis(session: SwipeSession, x: number, y: number, ctx: SwipeContext): SwipeSession {
  const dx = x - session.startX;
  const dy = y - session.startY;
  if (Math.abs(dy) >= Math.abs(dx) * SWIPE_VERTICAL_DOMINANCE) {
    return { ...session, phase: 'vertical' };
  }
  // Horizontal scrolling inside a zoomed surface keeps priority until the inner
  // scroller reaches its edge in the drag direction — the swipe only takes over
  // when the content can no longer pan that way.
  if (ctx.horizontallyScrollable) {
    if (dx > 0 && ctx.innerCanScrollLeft) return { ...session, phase: 'vertical' };
    if (dx < 0 && ctx.innerCanScrollRight) return { ...session, phase: 'vertical' };
  }
  return { ...session, phase: 'horizontal' };
}

export function swipeMove(
  session: SwipeSession,
  x: number,
  y: number,
  _time: number,
  ctx: SwipeContext,
): SwipeMoveResult {
  const dx = x - session.startX;
  const dy = y - session.startY;

  let next = session;
  if (session.phase === 'pending') {
    if (Math.hypot(dx, dy) < SWIPE_AXIS_UNDECIDED_PX) {
      return { session, frame: { kind: 'pending' } };
    }
    next = lockAxis(session, x, y, ctx);
  }
  if (next.phase === 'vertical') {
    return { session: next, frame: { kind: 'vertical' } };
  }
  if (next.phase === 'pending') {
    return { session: next, frame: { kind: 'pending' } };
  }

  const dir = resolveDir(dx);
  if (isIntraDirection(ctx, dir)) {
    return {
      session: next,
      frame: {
        kind: 'intra',
        dir,
        dx,
        translateX: intraTranslateX(dx, ctx.stageWidth),
      },
    };
  }

  const absDx = Math.abs(dx);
  const sign: 1 | -1 = dx >= 0 ? 1 : -1;
  const hasTarget = hasArticleTarget(ctx, dir);
  const threshold = boundaryThresholdPx(ctx.stageWidth);
  const progress = Math.min(1, absDx / threshold);
  const armed = hasTarget && absDx >= threshold;
  const peek: BoundaryPeekState = {
    side: dir,
    armed,
    edgeEnd: !hasTarget,
    progress,
    opacity: Math.min(1, progress * 1.35),
    slideOffset: sign * (-PEEK_SLIDE_PX * (1 - progress)),
  };
  return {
    session: next,
    frame: {
      kind: 'boundary',
      dir,
      dx,
      translateX: rubberBandTranslateX(absDx, sign, hasTarget),
      peek,
    },
  };
}

export function swipeFinish(
  session: SwipeSession,
  x: number,
  _y: number,
  time: number,
  ctx: SwipeContext,
  cancelled: boolean,
): SwipeFinishResult {
  if (cancelled || session.phase !== 'horizontal') return { commit: null };
  const dx = x - session.startX;
  const absDx = Math.abs(dx);
  const elapsed = Math.max(1, time - session.startTime);
  const velocity = absDx / elapsed;
  const dir = resolveDir(dx);

  if (isIntraDirection(ctx, dir)) {
    const threshold = intraCommitThresholdPx(ctx.stageWidth);
    if (absDx >= threshold || (velocity >= INTRA_FLICK_VELOCITY && absDx >= INTRA_FLICK_MIN_PX)) {
      return { commit: { type: 'page-turn', dir } };
    }
    return { commit: null };
  }

  if (!hasArticleTarget(ctx, dir)) return { commit: null };
  const threshold = boundaryThresholdPx(ctx.stageWidth);
  if (absDx >= threshold) return { commit: { type: 'article-nav', dir } };
  if (!ctx.multiPage && velocity >= BOUNDARY_FLICK_VELOCITY && absDx >= BOUNDARY_FLICK_MIN_PX) {
    return { commit: { type: 'article-nav', dir } };
  }
  return { commit: null };
}
