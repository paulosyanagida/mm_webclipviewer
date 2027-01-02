/**
 * ADR-06 — pure auto-read decision logic (src/core/reading/, zero DOM globals):
 * delay clamping, eligibility gates, scroll-end detection with short-document
 * misfire protection, and AppSettings normalization of missing/abnormal values.
 */
import { describe, expect, it } from 'vitest';
import {
  clampAutoMarkReadDelaySec,
  isEligibleForAutoRead,
  isScrolledToEnd,
  normalizeAutoReadSettings,
} from '../src/core/reading/autoRead';

describe('core/reading purity (ADR-06)', () => {
  it('src/core/reading contains zero DOM globals', async () => {
    const { readFileSync, readdirSync } = await import('node:fs');
    const files = readdirSync('src/core/reading').filter((f) => f.endsWith('.ts'));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const src = readFileSync(`src/core/reading/${file}`, 'utf8');
      // Strip comments before scanning (epub-core-purity pattern).
      const stripped = src
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
      for (const pattern of [
        /\bdocument\b/,
        /\bwindow\b/,
        /\blocalStorage\b/,
        /HTMLElement/,
        /\@tauri-apps/,
      ]) {
        expect(pattern.test(stripped), `${file} must not reference ${pattern}`).toBe(false);
      }
    }
  });
});

describe('clampAutoMarkReadDelaySec', () => {
  it('clamps to 1..60 with default 3 for NaN/non-finite', () => {
    expect(clampAutoMarkReadDelaySec(0)).toBe(1);
    expect(clampAutoMarkReadDelaySec(1)).toBe(1);
    expect(clampAutoMarkReadDelaySec(30)).toBe(30);
    expect(clampAutoMarkReadDelaySec(60)).toBe(60);
    expect(clampAutoMarkReadDelaySec(61)).toBe(60);
    expect(clampAutoMarkReadDelaySec(999)).toBe(60);
    expect(clampAutoMarkReadDelaySec(Number.NaN)).toBe(3);
    expect(clampAutoMarkReadDelaySec(Number.POSITIVE_INFINITY)).toBe(3);
    expect(clampAutoMarkReadDelaySec(-5)).toBe(1);
  });

  it('rounds fractional input to integers', () => {
    expect(clampAutoMarkReadDelaySec(2.7)).toBe(3);
    expect(clampAutoMarkReadDelaySec(1.2)).toBe(1);
  });
});

describe('isEligibleForAutoRead', () => {
  const base = {
    enabled: true,
    itemUnread: true,
    itemTrashed: false,
    manuallyMarkedUnread: false,
    modalOpen: false,
    documentHidden: false,
    isListOnlyView: false,
  };

  it('true only when every gate passes', () => {
    expect(isEligibleForAutoRead(base)).toBe(true);
  });

  it('false when the master switch is off (default)', () => {
    expect(isEligibleForAutoRead({ ...base, enabled: false })).toBe(false);
  });

  it('false when already read, trashed, or manually marked unread this session', () => {
    expect(isEligibleForAutoRead({ ...base, itemUnread: false })).toBe(false);
    expect(isEligibleForAutoRead({ ...base, itemTrashed: true })).toBe(false);
    expect(isEligibleForAutoRead({ ...base, manuallyMarkedUnread: true })).toBe(false);
  });

  it('false while a modal is open, tab hidden, or narrow list-only view', () => {
    expect(isEligibleForAutoRead({ ...base, modalOpen: true })).toBe(false);
    expect(isEligibleForAutoRead({ ...base, documentHidden: true })).toBe(false);
    expect(isEligibleForAutoRead({ ...base, isListOnlyView: true })).toBe(false);
  });
});

describe('isScrolledToEnd', () => {
  it('true only past the threshold near the bottom of a genuinely scrollable container', () => {
    expect(
      isScrolledToEnd({ scrollTop: 900, clientHeight: 600, scrollHeight: 1480, thresholdPx: 24 }),
    ).toBe(true);
    expect(
      isScrolledToEnd({ scrollTop: 800, clientHeight: 600, scrollHeight: 1480, thresholdPx: 24 }),
    ).toBe(false);
  });

  it('never fires for short documents that cannot scroll (> 8px slack required)', () => {
    // scrollHeight == clientHeight — nothing to scroll, must not count as "end".
    expect(
      isScrolledToEnd({ scrollTop: 0, clientHeight: 600, scrollHeight: 600, thresholdPx: 24 }),
    ).toBe(false);
    // 4px of slack is below the 8px minimum scrollable margin.
    expect(
      isScrolledToEnd({ scrollTop: 4, clientHeight: 600, scrollHeight: 604, thresholdPx: 24 }),
    ).toBe(false);
    // 20px slack IS scrollable — at the end it fires.
    expect(
      isScrolledToEnd({ scrollTop: 20, clientHeight: 600, scrollHeight: 620, thresholdPx: 24 }),
    ).toBe(true);
  });
});

describe('normalizeAutoReadSettings', () => {
  it('defaults missing pre-4D fields to OFF/master 3s/scroll-end ON', () => {
    expect(normalizeAutoReadSettings({})).toEqual({
      autoMarkRead: false,
      autoMarkReadDelaySec: 3,
      autoMarkReadOnScrollEnd: true,
    });
  });

  it('coerces abnormal values', () => {
    expect(
      normalizeAutoReadSettings({
        autoMarkRead: true,
        autoMarkReadDelaySec: 999,
        autoMarkReadOnScrollEnd: false,
      }),
    ).toEqual({ autoMarkRead: true, autoMarkReadDelaySec: 60, autoMarkReadOnScrollEnd: false });
    expect(
      normalizeAutoReadSettings({ autoMarkRead: 'yes' as never, autoMarkReadDelaySec: Number.NaN }),
    ).toEqual({ autoMarkRead: true, autoMarkReadDelaySec: 3, autoMarkReadOnScrollEnd: true });
  });
});
