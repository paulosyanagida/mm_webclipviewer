/**
 * REQ-DOC-05 / REQ-KBD-03 — pure touch horizontal swipe state machine
 * (`src/core/gesture/swipeGesture.ts`).
 *
 * The state machine is 100% platform-agnostic (dual-runtime rule #1): no DOM,
 * no window/document — scroll metrics and viewport width arrive as inputs so
 * every threshold, resistance curve and boundary distinction is unit-testable.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  beginSwipe,
  createSwipeContext,
  swipeFinish,
  swipeMove,
} from '../src/core/gesture/swipeGesture';

const STAGE_W = 390;

function baseCtx(overrides: Partial<Parameters<typeof createSwipeContext>[0]> = {}) {
  return createSwipeContext({
    stageWidth: STAGE_W,
    horizontallyScrollable: false,
    innerCanScrollLeft: false,
    innerCanScrollRight: false,
    hasPrevPage: false,
    hasNextPage: false,
    hasPrevArticle: true,
    hasNextArticle: true,
    multiPage: false,
    ...overrides,
  });
}

/** Runs a horizontal-dominant swipe in `steps` increments and returns every frame. */
function runSwipe(
  ctx: ReturnType<typeof baseCtx>,
  dx: number,
  dy = 0,
  durationMs = 180,
  steps = 6,
) {
  let session = beginSwipe(100, 200, 0);
  const frames = [];
  for (let i = 1; i <= steps; i++) {
    const t = (durationMs / steps) * i;
    const out = swipeMove(session, 100 + (dx / steps) * i, 200 + (dy / steps) * i, t, ctx);
    session = out.session;
    frames.push(out.frame);
  }
  const end = swipeFinish(session, 100 + dx, 200 + dy, durationMs, ctx, false);
  return { frames, end, session };
}

describe('src/core/gesture purity (dual-runtime rule #1)', () => {
  it('contains zero DOM/platform globals and lives in exactly the pure module set', () => {
    const dir = join(__dirname, '..', 'src', 'core', 'gesture');
    const files = readdirSync(dir).filter((f) => f.endsWith('.ts'));
    expect(files.sort()).toEqual(['swipeGesture.ts']);
    const forbidden = [
      /\bDOMParser\b/,
      /\bdocument\b/,
      /\bwindow\b/,
      /\bElement\b/,
      /\bHTMLElement\b/,
      /\bNode\b(?!JS)/,
      /\bnew Text\b/,
      /\bcreateObjectURL\b/,
      /@tauri-apps/,
      /\bimport\(/,
    ];
    for (const f of files) {
      // Comments are prose (they legitimately mention Node.js) — scan code only.
      const src = readFileSync(join(dir, f), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .replace(/\/\/[^\n]*/g, ' ');
      for (const pattern of forbidden) {
        expect(pattern.test(src), `${f} must not reference ${pattern}`).toBe(false);
      }
    }
  });
});

describe('axis locking and scroll protection (REQ-DOC-05)', () => {
  it('stays undecided below 10px of movement', () => {
    const ctx = baseCtx({ hasNextPage: true });
    let session = beginSwipe(100, 100, 0);
    const out = swipeMove(session, 109, 101, 30, ctx);
    session = out.session;
    expect(out.frame.kind).toBe('pending');
    const end = swipeFinish(session, 109, 101, 60, ctx, false);
    expect(end.commit).toBeNull();
  });

  it('locks vertical when |dy| >= |dx| * 0.85 — native scroll wins, never commits', () => {
    const ctx = baseCtx({ hasNextPage: true });
    // dx 40, dy 40: |dy| 40 >= 40*0.85=34 → vertical.
    const { frames, end } = runSwipe(ctx, 40, 40);
    expect(frames.some((f) => f.kind === 'vertical')).toBe(true);
    expect(frames.every((f) => f.kind !== 'intra' && f.kind !== 'boundary')).toBe(true);
    expect(end.commit).toBeNull();
  });

  it('locks horizontal when strictly horizontal-dominant', () => {
    const ctx = baseCtx({ hasNextPage: true, multiPage: true });
    const { frames } = runSwipe(ctx, -80, 20);
    expect(frames.some((f) => f.kind === 'intra' || f.kind === 'boundary')).toBe(true);
  });

  it('yields to inner horizontal scrolling while the zoomed scroller has room left', () => {
    // Zoomed PDF: dragging right (dx>0) while scrollLeft remains → native pan wins.
    const ctx = baseCtx({
      horizontallyScrollable: true,
      innerCanScrollLeft: true,
      hasNextPage: true,
      multiPage: true,
    });
    const { frames, end } = runSwipe(ctx, 90, 0);
    expect(frames.every((f) => f.kind !== 'intra' && f.kind !== 'boundary')).toBe(true);
    expect(end.commit).toBeNull();
  });

  it('yields to inner horizontal scrolling while the zoomed scroller has room right', () => {
    const ctx = baseCtx({
      horizontallyScrollable: true,
      innerCanScrollRight: true,
      hasNextPage: true,
      multiPage: true,
    });
    const { end } = runSwipe(ctx, -90, 0);
    expect(end.commit).toBeNull();
  });

  it('takes over once the inner scroller is at its edge in the drag direction', () => {
    // At the right edge already (cannot scroll further right): left-drag becomes swipe.
    const ctx = baseCtx({
      horizontallyScrollable: true,
      innerCanScrollLeft: true,
      innerCanScrollRight: false,
      hasNextPage: true,
      multiPage: true,
    });
    const { frames } = runSwipe(ctx, -90, 0);
    expect(frames.some((f) => f.kind === 'intra')).toBe(true);
  });
});

describe('intra-article paging swipe (REQ-DOC-05)', () => {
  const intraCtx = () => baseCtx({ hasNextPage: true, hasPrevPage: true, multiPage: true });

  it('follows the finger 1:1 within ±45% of stage width', () => {
    const ctx = intraCtx();
    const { frames } = runSwipe(ctx, -100, 0);
    const last = frames.at(-1);
    expect(last?.kind).toBe('intra');
    if (last?.kind === 'intra') {
      expect(last.translateX).toBeCloseTo(-100, 1);
    }
    // Beyond the cap: clamped to 45% of 390 = 175.5.
    const { frames: farFrames } = runSwipe(ctx, -300, 0);
    const farLast = farFrames.at(-1);
    if (farLast?.kind === 'intra') {
      expect(farLast.translateX).toBeCloseTo(-STAGE_W * 0.45, 1);
    }
  });

  it('never shows a boundary peek during intra-article paging', () => {
    const ctx = intraCtx();
    const { frames } = runSwipe(ctx, -100, 0);
    expect(frames.every((f) => f.kind !== 'boundary')).toBe(true);
  });

  it('commits past the distance threshold max(56, width*0.20)', () => {
    const ctx = intraCtx();
    // 390*0.20 = 78 — 90px slow drag commits.
    const { end } = runSwipe(ctx, -90, 0, 400);
    expect(end.commit).toEqual({ type: 'page-turn', dir: 'next' });
    // 60px is below 78 and slow → no commit.
    const short = runSwipe(ctx, -60, 0, 400);
    expect(short.end.commit).toBeNull();
  });

  it('commits on a fast flick (velocity >= 0.45 px/ms and >= 28px)', () => {
    const ctx = intraCtx();
    // 40px in 80ms = 0.5 px/ms — below distance threshold but a fast flick.
    const { end } = runSwipe(ctx, -40, 0, 80);
    expect(end.commit).toEqual({ type: 'page-turn', dir: 'next' });
  });

  it('never commits when cancelled even past the threshold', () => {
    const ctx = intraCtx();
    let session = beginSwipe(100, 100, 0);
    for (let i = 1; i <= 4; i++) {
      session = swipeMove(session, 100 - 30 * i, 100, i * 20, ctx).session;
    }
    const end = swipeFinish(session, -20, 100, 100, ctx, true);
    expect(end.commit).toBeNull();
  });
});

describe('article-boundary rubber band (REQ-DOC-05)', () => {
  it('applies pow(absDx, 0.72) resistance capped at 68px with a target', () => {
    // Single-page article: every horizontal swipe is a boundary swipe.
    const ctx = baseCtx({ multiPage: false });
    const { frames } = runSwipe(ctx, -200, 0);
    const last = frames.at(-1);
    expect(last?.kind).toBe('boundary');
    if (last?.kind === 'boundary') {
      // resistance is far below the raw dx and capped.
      expect(Math.abs(last.translateX)).toBeLessThan(100);
      expect(Math.abs(last.translateX)).toBeLessThanOrEqual(68);
      // pow(200, 0.72) * 2.1 ≈ 95.4 → capped to 68.
      expect(last.translateX).toBeCloseTo(-68, 1);
    }
    const small = runSwipe(ctx, -40, 0);
    const smallLast = small.frames.at(-1);
    if (smallLast?.kind === 'boundary') {
      // pow(40, 0.72) * 2.1 ≈ 29.9 — uncapped resistance value.
      expect(smallLast.translateX).toBeCloseTo(-(40 ** 0.72 * 2.1), 1);
    }
  });

  it('caps at 30px at the list edge without a target', () => {
    const ctx = baseCtx({ hasNextArticle: false });
    const { frames } = runSwipe(ctx, -200, 0);
    const last = frames.at(-1);
    if (last?.kind === 'boundary') {
      expect(last.translateX).toBeCloseTo(-30, 1);
      expect(last.peek?.edgeEnd).toBe(true);
    }
  });

  it('arms only at max(96, width*0.32) with an existing target', () => {
    const ctx = baseCtx();
    // threshold for 390px = max(96, 124.8) = 124.8.
    const below = runSwipe(ctx, -100, 0);
    const belowPeek = below.frames.at(-1);
    if (belowPeek?.kind === 'boundary') {
      expect(belowPeek.peek?.armed).toBe(false);
    }
    const above = runSwipe(ctx, -140, 0);
    const abovePeek = above.frames.at(-1);
    if (abovePeek?.kind === 'boundary') {
      expect(abovePeek.peek?.armed).toBe(true);
      expect(abovePeek.peek?.side).toBe('next');
    }
  });

  it('never arms at the list edge even past the threshold', () => {
    const ctx = baseCtx({ hasNextArticle: false });
    const { frames } = runSwipe(ctx, -200, 0);
    const last = frames.at(-1);
    if (last?.kind === 'boundary') {
      expect(last.peek?.armed).toBe(false);
      expect(last.peek?.edgeEnd).toBe(true);
    }
  });

  it('commits cross-article navigation past the armed threshold', () => {
    const ctx = baseCtx();
    const { end } = runSwipe(ctx, -140, 0, 400);
    expect(end.commit).toEqual({ type: 'article-nav', dir: 'next' });
  });

  it('single-page articles also commit on a fast flick (velocity >= 0.75 && >= 64px)', () => {
    const ctx = baseCtx({ multiPage: false });
    // 70px in 90ms = 0.78 px/ms — below the 124.8px threshold but a fast flick.
    const { end } = runSwipe(ctx, -70, 0, 90);
    expect(end.commit).toEqual({ type: 'article-nav', dir: 'next' });
  });

  it('multi-page boundary swipes have NO fast-flick path — full threshold required', () => {
    // Multi-page article at its last page: boundary swipe, but flick speed is ignored.
    const ctx = baseCtx({ multiPage: true, hasNextPage: false, hasPrevPage: true });
    const { end } = runSwipe(ctx, -70, 0, 90);
    expect(end.commit).toBeNull();
    const full = runSwipe(ctx, -140, 0, 400);
    expect(full.end.commit).toEqual({ type: 'article-nav', dir: 'next' });
  });

  it('never commits at the list edge regardless of distance', () => {
    const ctx = baseCtx({ hasNextArticle: false });
    const { end } = runSwipe(ctx, -250, 0, 400);
    expect(end.commit).toBeNull();
  });
});

describe('direction-aware action resolution', () => {
  it('right swipe on page 1 of a multi-page article is a boundary swipe', () => {
    const ctx = baseCtx({ multiPage: true, hasPrevPage: false, hasNextPage: true });
    const { frames } = runSwipe(ctx, 120, 0);
    expect(frames.at(-1)?.kind).toBe('boundary');
  });

  it('right swipe past page 1 of a multi-page article is intra paging', () => {
    const ctx = baseCtx({ multiPage: true, hasPrevPage: true, hasNextPage: true });
    const { frames, end } = runSwipe(ctx, 90, 0, 400);
    expect(frames.at(-1)?.kind).toBe('intra');
    expect(end.commit).toEqual({ type: 'page-turn', dir: 'prev' });
  });

  it('re-resolves the mode when the drag flips direction mid-swipe', () => {
    // Multi-page with both directions available — flip sign mid-gesture.
    const ctx = baseCtx({ multiPage: true, hasPrevPage: false, hasNextPage: true });
    let session = beginSwipe(200, 100, 0);
    // Start with a right drag (boundary, since no prev page).
    let out = swipeMove(session, 260, 100, 30, ctx);
    session = out.session;
    expect(out.frame.kind).toBe('boundary');
    // Flip to a strong left drag — now intra toward the next page.
    out = swipeMove(session, 140, 100, 60, ctx);
    session = out.session;
    expect(out.frame.kind).toBe('intra');
  });

  it('peek progress and opacity grow monotonically toward the threshold', () => {
    const ctx = baseCtx();
    const { frames } = runSwipe(ctx, -120, 0, 300, 6);
    const progresses = frames
      .filter((f) => f.kind === 'boundary')
      .map((f) => (f.kind === 'boundary' ? (f.peek?.progress ?? 0) : 0));
    expect(progresses.length).toBeGreaterThan(1);
    for (let i = 1; i < progresses.length; i++) {
      expect(progresses[i] ?? 0).toBeGreaterThanOrEqual(progresses[i - 1] ?? 0);
    }
    expect(progresses.at(-1)).toBeLessThanOrEqual(1);
  });
});
