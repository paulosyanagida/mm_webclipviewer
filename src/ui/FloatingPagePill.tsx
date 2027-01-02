/**
 * Shared bottom-center floating page pill (REQ-DOC-04, Phase 4 Slice 4A).
 *
 * One component carries the contract for every multi-page format — bundles today,
 * PDF pages in Slice 4A, EPUB chapters in Slice 4B:
 * - `[‹] [direct input] / total [›]`, hidden by default;
 * - the host scroll column calls `poke()` on mouse move / scroll interaction, which
 *   reveals the pill and starts a 2.5 s idle fade — hovering the pill itself or
 *   focusing the page input pins it visible;
 * - `Enter` commits a clamped jump into `1..total` and restores focus to the scroll
 *   column (IME composition is respected via `isComposing`), `Escape` cancels the draft.
 */
import {
  forwardRef,
  type KeyboardEvent,
  type RefObject,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react';
import { clampPageNumber } from '../core/pdf/pdfAnchor';
import { ChevronLeftIcon, ChevronRightIcon } from './icons';

export interface FloatingPagePillHandle {
  /** Reveals the pill and (unless pinned) restarts the 2.5 s auto-fade timer. */
  poke: () => void;
}

export interface FloatingPagePillLabels {
  /** nav landmark label — default `ページ送り`. */
  readonly nav?: string;
  /** Previous-unit button aria-label/title — default `前のページ`. */
  readonly prev?: string;
  /** Next-unit button aria-label/title — default `次のページ`. */
  readonly next?: string;
  /** Direct-input aria-label — default `ページ番号`. */
  readonly input?: string;
}

export interface FloatingPagePillProps {
  /** 1-based current page, kept in sync with the scroll position by the host. */
  readonly currentPage: number;
  readonly totalPages: number;
  /** Jump request — the host performs the scroll/selection move itself. */
  readonly onJump: (oneBasedPage: number, restoreScrollFocus: boolean) => void;
  /** `.vw-doc-scroll` element receiving focus back after keyboard commits. */
  readonly scrollFocusRef: RefObject<HTMLElement | null>;
  /**
   * Unit wording overrides (REQ-DOC-04) — EPUB chapters pass 「前の章」etc. while
   * bundles and PDF pages keep the default page wording byte-identically.
   */
  readonly labels?: FloatingPagePillLabels;
  /**
   * Narrow/touch tap-HUD override (REQ-DOC-05): while true the pill stays visible
   * regardless of the idle-fade timer. Mouse-driven 2.5 s fade behavior is
   * completely unchanged when the flag is off.
   */
  readonly forceVisible?: boolean;
  /**
   * Initial mount visibility — wide mouse desktops keep the legacy `true` (the
   * pill flashes on mount, then fades). Narrow/touch surfaces pass `false` so the
   * pill is part of the tap-HUD contract instead (REQ-DOC-05): hidden until a tap
   * reveals the HUD, then driven by `forceVisible`.
   */
  readonly defaultVisible?: boolean;
}

const FADE_IDLE_MS = 2500;

export const FloatingPagePill = forwardRef<FloatingPagePillHandle, FloatingPagePillProps>(
  function FloatingPagePill(
    {
      currentPage,
      totalPages,
      onJump,
      scrollFocusRef,
      labels,
      forceVisible,
      defaultVisible = true,
    },
    ref,
  ) {
    const navLabel = labels?.nav ?? 'ページ送り';
    const prevLabel = labels?.prev ?? '前のページ';
    const nextLabel = labels?.next ?? '次のページ';
    const inputLabel = labels?.input ?? 'ページ番号';
    const [visible, setVisible] = useState(defaultVisible);
    const [pinned, setPinned] = useState(false);
    const [pageDraft, setPageDraft] = useState<string | null>(null);
    const timerRef = useRef<number | null>(null);
    const skipBlurCommitRef = useRef(false);
    // Latest-pin ref: the fade timer closure must read the pin state at fire time,
    // not at schedule time, or a pin during the window would still fade.
    const pinnedRef = useRef(pinned);
    pinnedRef.current = pinned;

    useEffect(() => {
      return () => {
        if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      };
    }, []);

    useImperativeHandle(ref, () => ({
      poke: () => {
        setVisible(true);
        if (timerRef.current !== null) window.clearTimeout(timerRef.current);
        timerRef.current = window.setTimeout(() => {
          if (!pinnedRef.current) setVisible(false);
        }, FADE_IDLE_MS);
      },
    }));

    /** Returns true when the input actually parsed and a jump was dispatched. */
    const commitJump = (restoreScrollFocus: boolean): boolean => {
      const raw = (pageDraft ?? String(currentPage)).trim();
      const parsed = Number.parseInt(raw, 10);
      if (Number.isFinite(parsed)) {
        onJump(clampPageNumber(parsed, totalPages), restoreScrollFocus);
        setPageDraft(null);
        return true;
      }
      setPageDraft(null);
      return false;
    };

    const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
      // IME composition must never be mistaken for a commit (REQ-DOC-04 contract).
      // keyCode 229 is the legacy in-composition marker some browsers still emit with
      // isComposing left false — both guards are required.
      if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        skipBlurCommitRef.current = true;
        // Focus returns to the scroll column only when a jump truly happened — an
        // unparsable draft keeps editing context, matching the original pill contract.
        if (commitJump(true)) {
          scrollFocusRef.current?.focus({ preventScroll: true });
        }
      } else if (e.key === 'Escape') {
        e.preventDefault();
        // The pill owns this Escape — the App-level global handler must not race it.
        e.stopPropagation();
        skipBlurCommitRef.current = true;
        setPageDraft(null);
        scrollFocusRef.current?.focus({ preventScroll: true });
      }
    };

    return (
      <nav
        className={`vw-page-pill${visible || pinned || forceVisible ? ' is-visible' : ''}`}
        aria-label={navLabel}
        onMouseEnter={() => {
          setPinned(true);
          setVisible(true);
        }}
        onMouseLeave={() => {
          setPinned(false);
          if (timerRef.current !== null) window.clearTimeout(timerRef.current);
          timerRef.current = window.setTimeout(() => {
            if (!pinnedRef.current) setVisible(false);
          }, FADE_IDLE_MS);
        }}
      >
        <button
          type="button"
          className="vw-ib"
          disabled={currentPage <= 1}
          aria-label={prevLabel}
          title={prevLabel}
          onClick={() => onJump(clampPageNumber(currentPage - 1, totalPages), false)}
        >
          <ChevronLeftIcon size={12} />
        </button>
        <input
          type="text"
          inputMode="numeric"
          className="vw-page-input"
          aria-label={inputLabel}
          value={pageDraft ?? String(currentPage)}
          onFocus={() => {
            setPinned(true);
            setVisible(true);
            setPageDraft(String(currentPage));
          }}
          onChange={(e) => setPageDraft(e.target.value)}
          onBlur={() => {
            setPinned(false);
            if (skipBlurCommitRef.current) {
              skipBlurCommitRef.current = false;
              return;
            }
            commitJump(false);
          }}
          onKeyDown={handleKeyDown}
        />
        <span className="vw-page-total">/ {totalPages}</span>
        <button
          type="button"
          className="vw-ib"
          disabled={currentPage >= totalPages}
          aria-label={nextLabel}
          title={nextLabel}
          onClick={() => onJump(clampPageNumber(currentPage + 1, totalPages), false)}
        >
          <ChevronRightIcon size={12} />
        </button>
      </nav>
    );
  },
);
