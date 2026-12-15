import { type CSSProperties, useCallback, useEffect, useRef, useState } from 'react';
import type { BackendPort } from '../core/ports/backend';
import { PANE_BOUNDS, useViewerController } from '../state/useViewerController';
import { CommandPalette } from './CommandPalette';
import { ArrowLeftIcon, CheckIcon, MaximizeIcon, MinimizeIcon, StarIcon } from './icons';
import { LeftNav } from './LeftNav';
import { ListPane } from './ListPane';
import { PaneResizer } from './PaneResizer';
import { TitleBar } from './TitleBar';

type ViewportTier = 'wide' | 'medium' | 'narrow';

function getViewportTier(): ViewportTier {
  if (typeof window === 'undefined') return 'wide';
  const w = window.innerWidth;
  if (w < 900) return 'narrow';
  if (w < 1280) return 'medium';
  return 'wide';
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

export interface AppProps {
  readonly backend?: BackendPort;
}

export function App({ backend }: AppProps) {
  const { state, actions } = useViewerController(backend);
  const [viewport, setViewport] = useState<ViewportTier>(() => getViewportTier());
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onResize = () => setViewport(getViewportTier());
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const activeEntry =
    state.entries.find((e) => e.item.id === state.selectedId) ?? state.entries[0] ?? null;

  const focusSearch = useCallback(() => {
    if (viewport === 'wide' && state.leftStage === 0) {
      actions.setLeftStage(1);
    }
    if (viewport === 'narrow') {
      actions.setMobilePane('list');
    }
    window.setTimeout(() => searchInputRef.current?.focus(), 0);
  }, [actions, state.leftStage, viewport]);

  // Global keyboard shortcuts (REQ-KBD-01, REQ-MGMT-04)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        actions.setPaletteOpen(!state.paletteOpen);
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key === '\\') {
        e.preventDefault();
        if (viewport === 'wide') actions.cycleLeftStage();
        else actions.toggleNavDrawer();
        return;
      }
      if (e.key === 'Escape') {
        if (state.paletteOpen) {
          actions.setPaletteOpen(false);
          return;
        }
        if (state.navDrawerOpen) {
          actions.setNavDrawerOpen(false);
          return;
        }
      }

      if (state.paletteOpen || isEditableElement(e.target) || e.metaKey || e.ctrlKey || e.altKey) {
        return;
      }

      if (e.key === '?') {
        e.preventDefault();
        actions.setPaletteOpen(true);
      } else if (e.key === '/') {
        e.preventDefault();
        focusSearch();
      } else if (e.key === 'j') {
        e.preventDefault();
        actions.selectRelative(1);
      } else if (e.key === 'k') {
        e.preventDefault();
        actions.selectRelative(-1);
      } else if (e.key === 'e' && activeEntry) {
        e.preventDefault();
        void actions.toggleRead(activeEntry.item.id);
      } else if (e.key === 'f' && activeEntry) {
        e.preventDefault();
        void actions.toggleFav(activeEntry.item.id);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [actions, activeEntry, focusSearch, state.navDrawerOpen, state.paletteOpen, viewport]);

  const isWide = viewport === 'wide';
  const isNarrow = viewport === 'narrow';
  const showDockedNav = isWide && state.leftStage === 2;
  const showListPane = isNarrow ? state.mobilePane === 'list' : !isWide || state.leftStage > 0;
  const showDocPane = isNarrow ? state.mobilePane === 'doc' : true;

  const gridStyle: CSSProperties = {
    '--nav-w': `${state.paneWidths.nav}px`,
    '--list-w': `${state.paneWidths.list}px`,
  } as CSSProperties;

  const mainClassName = isNarrow
    ? `vw-main is-narrow${state.mobilePane === 'doc' ? ' is-mobile-doc' : ''}`
    : !isWide
      ? 'vw-main is-medium'
      : `vw-main stage-${state.leftStage}`;

  const handleToggleLeft = () => {
    if (isWide) actions.cycleLeftStage();
    else actions.toggleNavDrawer();
  };

  const handleToggleFullscreenDoc = () => {
    if (isWide) {
      actions.setLeftStage(state.leftStage === 0 ? 2 : 0);
    } else if (isNarrow) {
      actions.setMobilePane(state.mobilePane === 'doc' ? 'list' : 'doc');
    }
  };

  return (
    <div
      className="vw-app"
      style={gridStyle}
      data-runtime={state.capabilities?.runtime ?? 'booting'}
      data-viewport={viewport}
    >
      <TitleBar
        leftStage={state.leftStage}
        navDrawerOpen={state.navDrawerOpen}
        isCompactViewport={!isWide}
        theme={state.theme}
        onToggleLeft={handleToggleLeft}
        onOpenPalette={() => actions.setPaletteOpen(true)}
        onToggleTheme={actions.toggleTheme}
        onRefresh={actions.retry}
      />

      <main className={mainClassName}>
        {showDockedNav && (
          <>
            <LeftNav
              nav={state.nav}
              collections={state.collections}
              knownTags={state.knownTags}
              navCounts={state.navCounts}
              onSelectNav={actions.setNav}
            />
            <PaneResizer
              label="左ナビの幅を調整"
              value={state.paneWidths.nav}
              min={PANE_BOUNDS.nav.min}
              max={PANE_BOUNDS.nav.max}
              onChange={(w) => actions.setPaneWidth('nav', w)}
              onReset={actions.resetPaneWidths}
            />
          </>
        )}

        {showListPane && (
          <>
            <ListPane
              nav={state.nav}
              totalActiveCount={state.navCounts?.all ?? 0}
              entries={state.entries}
              selectedId={activeEntry?.item.id ?? null}
              isLoading={state.isLoading}
              errorMessage={state.errorMessage}
              searchInput={state.searchInput}
              parsedSearch={state.parsedSearch}
              sort={state.sort}
              viewMode={state.viewMode}
              filterFormats={state.filterFormats}
              filterTags={state.filterTags}
              filterColors={state.filterColors}
              knownTags={state.knownTags}
              searchInputRef={searchInputRef}
              onSearchInput={actions.setSearchInput}
              onCommitSearch={actions.commitSearch}
              onRemoveSearchChip={actions.removeSearchChip}
              onClearSearch={actions.clearSearch}
              onClearAllFilters={actions.clearAllFilters}
              onSetSort={actions.setSort}
              onSetViewMode={actions.setViewMode}
              onToggleFormat={actions.toggleFormatFilter}
              onClearFormats={actions.clearFormatFilters}
              onToggleTag={actions.toggleTagFilter}
              onClearTags={actions.clearTagFilters}
              onToggleColor={actions.toggleColorFilter}
              onClearColors={actions.clearColorFilters}
              onSelectItem={(id) => actions.selectItem(id, isNarrow)}
              onSelectRelative={actions.selectRelative}
              onRetry={actions.retry}
            />
            {!isNarrow && (
              <PaneResizer
                label="一覧ペインの幅を調整"
                value={state.paneWidths.list}
                min={PANE_BOUNDS.list.min}
                max={PANE_BOUNDS.list.max}
                onChange={(w) => actions.setPaneWidth('list', w)}
                onReset={actions.resetPaneWidths}
              />
            )}
          </>
        )}

        {showDocPane && (
          <section className="vw-pane vw-doc-pane" aria-label="本文">
            <div className="vw-doc-topbar" role="toolbar" aria-label="文書操作">
              {isNarrow && (
                <button
                  type="button"
                  className="vw-back-btn"
                  aria-label="一覧に戻る"
                  onClick={() => actions.setMobilePane('list')}
                >
                  <ArrowLeftIcon size={13} />
                  <span>一覧</span>
                </button>
              )}
              <span className="vw-spacer" />
              {activeEntry && (
                <>
                  <button
                    type="button"
                    className="vw-ib is-fav"
                    aria-pressed={activeEntry.item.fav}
                    aria-label="お気に入り"
                    title="お気に入り（f）"
                    onClick={() => void actions.toggleFav(activeEntry.item.id)}
                  >
                    <StarIcon filled={activeEntry.item.fav} />
                  </button>
                  <button
                    type="button"
                    className="vw-ib is-read"
                    aria-pressed={!activeEntry.item.unread}
                    aria-label="既読を切り替え"
                    title={activeEntry.item.unread ? '既読にする（e）' : '未読に戻す（e）'}
                    onClick={() => void actions.toggleRead(activeEntry.item.id)}
                  >
                    <CheckIcon />
                  </button>
                </>
              )}
              {isWide && (
                <button
                  type="button"
                  className="vw-ib"
                  aria-pressed={state.leftStage === 0}
                  aria-label={state.leftStage === 0 ? '全画面を解除' : '本文を全画面表示'}
                  title={state.leftStage === 0 ? '全画面を解除' : '本文を全画面表示'}
                  onClick={handleToggleFullscreenDoc}
                >
                  {state.leftStage === 0 ? <MinimizeIcon size={13} /> : <MaximizeIcon size={13} />}
                </button>
              )}
            </div>

            <div className="vw-scroll">
              {activeEntry ? (
                <article className="vw-doc-article">
                  <h1 id="doc-h1">{activeEntry.item.title}</h1>
                  <p>{activeEntry.item.body}</p>
                  {state.selectedMarkers.length > 0 && (
                    <section className="vw-doc-quotes" aria-label="引用">
                      {state.selectedMarkers.map((m) => (
                        <blockquote key={m.id} className={`vw-quote c-${m.color}`}>
                          <p className="vw-quote-text">{m.quote}</p>
                          {m.note && <p className="vw-quote-note">{m.note}</p>}
                        </blockquote>
                      ))}
                    </section>
                  )}
                </article>
              ) : (
                <div className="vw-empty">
                  <p>表示する記事がありません</p>
                </div>
              )}
            </div>
          </section>
        )}
      </main>

      {/* Medium / Narrow overlay LeftNav drawer with scrim (REQ-SHELL-05a/05b) */}
      {!isWide && state.navDrawerOpen && (
        <div className="vw-scrim is-drawer-scrim">
          <button
            type="button"
            className="vw-scrim-backdrop"
            aria-label="ナビゲーションを閉じる"
            tabIndex={-1}
            onClick={() => actions.setNavDrawerOpen(false)}
          />
          <LeftNav
            nav={state.nav}
            collections={state.collections}
            knownTags={state.knownTags}
            navCounts={state.navCounts}
            onSelectNav={actions.setNav}
            isDrawer
          />
        </div>
      )}

      <CommandPalette
        open={state.paletteOpen}
        theme={state.theme}
        viewMode={state.viewMode}
        entries={state.entries}
        selectedId={activeEntry?.item.id ?? null}
        onClose={() => actions.setPaletteOpen(false)}
        onSelectNav={actions.setNav}
        onToggleTheme={actions.toggleTheme}
        onCycleLeftStage={actions.cycleLeftStage}
        onSetViewMode={actions.setViewMode}
        onClearFilters={actions.clearAllFilters}
        onSelectItem={(id) => actions.selectItem(id, isNarrow)}
        onToggleFavSelected={() => {
          if (activeEntry) void actions.toggleFav(activeEntry.item.id);
        }}
        onToggleReadSelected={() => {
          if (activeEntry) void actions.toggleRead(activeEntry.item.id);
        }}
        onFocusSearch={focusSearch}
      />
    </div>
  );
}
