/**
 * ADR-06 — pure auto-read decision logic. Zero DOM globals, zero platform
 * dependencies: every function is trivially testable and shared verbatim by the
 * Tauri desktop shell, the browser dev runtime, and the Single-HTML runtime.
 *
 * Semantics (docs/design-docs/05-decisions-adr.md ADR-06):
 * - the DEFAULT is manual-only marking; automatic marking is an opt-in setting.
 * - automatic marking is strictly one-way (unread → read) and idempotent; it must
 *   never flip an item back to unread, and never re-fires within the same viewing
 *   session once the user manually re-marks the item unread.
 */

export const AUTO_MARK_READ_DELAY_DEFAULT_SEC = 3;
export const AUTO_MARK_READ_DELAY_MIN_SEC = 1;
export const AUTO_MARK_READ_DELAY_MAX_SEC = 60;

/** Clamps the dwell-time setting to an integer in `1..=60`; NaN/non-finite → default 3. */
export function clampAutoMarkReadDelaySec(value: number): number {
  if (!Number.isFinite(value)) return AUTO_MARK_READ_DELAY_DEFAULT_SEC;
  const rounded = Math.round(value);
  if (rounded < AUTO_MARK_READ_DELAY_MIN_SEC) return AUTO_MARK_READ_DELAY_MIN_SEC;
  if (rounded > AUTO_MARK_READ_DELAY_MAX_SEC) return AUTO_MARK_READ_DELAY_MAX_SEC;
  return rounded;
}

export interface AutoReadEligibilityInput {
  /** settings.autoMarkRead — the master switch (default OFF). */
  readonly enabled: boolean;
  /** The target item is currently unread. */
  readonly itemUnread: boolean;
  /** The target item is NOT in the trash. */
  readonly itemTrashed: boolean;
  /** The user manually re-marked this item unread during the current viewing session. */
  readonly manuallyMarkedUnread: boolean;
  /** Any modal dialog / settings / palette / action sheet is open. */
  readonly modalOpen: boolean;
  /** document.visibilityState === 'hidden' (background tab). */
  readonly documentHidden: boolean;
  /** Narrow layout showing the list pane — the article is not actually open. */
  readonly isListOnlyView: boolean;
}

/**
 * Every gate must pass for automatic marking to fire. The inputs are plain values
 * so the caller can snapshot them at fire time — never at schedule time.
 */
export function isEligibleForAutoRead(input: AutoReadEligibilityInput): boolean {
  return (
    input.enabled &&
    input.itemUnread &&
    !input.itemTrashed &&
    !input.manuallyMarkedUnread &&
    !input.modalOpen &&
    !input.documentHidden &&
    !input.isListOnlyView
  );
}

export interface ScrollEndInput {
  readonly scrollTop: number;
  readonly clientHeight: number;
  readonly scrollHeight: number;
  readonly thresholdPx: number;
}

/**
 * Scroll-end detection with short-document misfire protection: the container must
 * be genuinely scrollable (more than 8px of slack) AND the viewport edge must be
 * within `thresholdPx` of the bottom. Without the slack guard, any short note
 * would count as "scrolled to end" the moment it renders.
 */
export function isScrolledToEnd(input: ScrollEndInput): boolean {
  const { scrollTop, clientHeight, scrollHeight, thresholdPx } = input;
  if (!(scrollHeight > clientHeight + 8)) return false;
  return scrollTop + clientHeight >= scrollHeight - thresholdPx;
}

export interface AutoReadSettingsPatch {
  readonly autoMarkRead: boolean;
  readonly autoMarkReadDelaySec: number;
  readonly autoMarkReadOnScrollEnd: boolean;
}

/**
 * Boundary normalization for the three ADR-06 settings fields — tolerates missing
 * (pre-4D payloads), non-boolean, and out-of-range values. Defaults are always the
 * safe direction: master OFF, delay 3s, scroll-end ON (inert while master is OFF).
 */
export function normalizeAutoReadSettings(
  raw: {
    readonly autoMarkRead?: unknown;
    readonly autoMarkReadDelaySec?: unknown;
    readonly autoMarkReadOnScrollEnd?: unknown;
  },
): AutoReadSettingsPatch {
  return {
    autoMarkRead: raw.autoMarkRead === true || raw.autoMarkRead === 'yes',
    autoMarkReadDelaySec: clampAutoMarkReadDelaySec(
      typeof raw.autoMarkReadDelaySec === 'number' ? raw.autoMarkReadDelaySec : Number.NaN,
    ),
    autoMarkReadOnScrollEnd: raw.autoMarkReadOnScrollEnd !== false,
  };
}
