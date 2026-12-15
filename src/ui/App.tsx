import { type CSSProperties, useCallback, useEffect, useRef, useState } from 'react';
import type { BackendPort } from '../core/ports/backend';
import { PANE_BOUNDS, useViewerController } from '../state/useViewerController';
import { CommandPalette } from './CommandPalette';
import { DocViewerPane } from './DocViewerPane';
import { ImportDialog } from './ImportDialog';
import { InspectorPane } from './InspectorPane';
import { LeftNav } from './LeftNav';
import { ListPane } from './ListPane';
import { PaneResizer } from './PaneResizer';
import { PatchDialog } from './PatchDialog';
import { PermanentDeleteDialog } from './PermanentDeleteDialog';
import { SettingsDialog } from './SettingsDialog';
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
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) {
    return true;
  }
  return target.closest('[contenteditable="true"]') !== null;
}

export interface AppProps {
  readonly backend?: BackendPort;
}

export function App({ backend }: AppProps) {
  const { state, actions } = useViewerController(backend);
  const [viewport, setViewport] = useState<ViewportTier>(() => getViewportTier());
  const [droppedFile, setDroppedFile] = useState<File | null>(null);
  const [fileDragOverlay, setFileDragOverlay] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const gChordTimerRef = useRef<number | null>(null);
  const gChordArmedRef = useRef(false);

  useEffect(() => {
    const onResize = () => setViewport(getViewportTier());
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // Global local file Drag & Drop ingest (REQ-INGEST-01)
  useEffect(() => {
    const hasFiles = (e: DragEvent): boolean =>
      Boolean(e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes('Files'));

    const onDragOver = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      setFileDragOverlay(true);
    };

    const onDragLeave = (e: DragEvent) => {
      if (e.relatedTarget === null) {
        setFileDragOverlay(false);
      }
    };

    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      setFileDragOverlay(false);
      const file = e.dataTransfer?.files?.[0];
      if (file) {
        setDroppedFile(file);
        actions.setImportDialogOpen(true);
      }
    };

    window.addEventListener('dragover', onDragOver);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', onDrop);
    };
  }, [actions]);

  const activeEntry =
    state.entries.find((e) => e.item.id === state.selectedId) ?? state.entries[0] ?? null;

  const activeBundleChildren =
    activeEntry?.item.format === 'bundle'
      ? (state.bundleChildrenById[activeEntry.item.id] ?? [])
      : [];

  const focusSearch = useCallback(() => {
    if (viewport === 'wide' && state.leftStage === 0) {
      actions.setLeftStage(1);
    }
    if (viewport === 'narrow') {
      actions.setMobilePane('list');
    }
    window.setTimeout(() => searchInputRef.current?.focus(), 0);
  }, [actions, state.leftStage, viewport]);

  const copyText = useCallback(
    (text: string, label: string) => {
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
          void navigator.clipboard.writeText(text);
        }
        actions.announce(`${label}をコピーしました`);
      } catch {
        actions.announce(`${label}のコピーに失敗しました`);
      }
    },
    [actions],
  );

  // Global keyboard shortcuts (REQ-KBD-01, REQ-KBD-02, REQ-MGMT-03/04)
  useEffect(() => {
    const clearGChord = () => {
      gChordArmedRef.current = false;
      if (gChordTimerRef.current !== null) {
        window.clearTimeout(gChordTimerRef.current);
        gChordTimerRef.current = null;
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        clearGChord();
        actions.setPaletteOpen(!state.paletteOpen);
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key === ',') {
        e.preventDefault();
        clearGChord();
        actions.setSettingsOpen(!state.settingsOpen);
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key === '\\') {
        e.preventDefault();
        clearGChord();
        if (viewport === 'wide') actions.cycleLeftStage();
        else actions.toggleNavDrawer();
        return;
      }
      if (e.altKey && !e.metaKey && !e.ctrlKey && !isEditableElement(e.target)) {
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          actions.selectRelative(-1);
          return;
        }
        if (e.key === 'ArrowRight') {
          e.preventDefault();
          actions.selectRelative(1);
          return;
        }
      }
      if (e.key === 'Escape') {
        clearGChord();
        if (state.purgeDialogItems) {
          actions.cancelPurge();
          return;
        }
        if (state.importDialogOpen) {
          actions.setImportDialogOpen(false);
          setDroppedFile(null);
          return;
        }
        if (state.settingsOpen) {
          actions.setSettingsOpen(false);
          return;
        }
        if (state.patchDialogOpen) {
          actions.setPatchDialogOpen(false);
          return;
        }
        if (state.paletteOpen) {
          actions.setPaletteOpen(false);
          return;
        }
        if (state.navDrawerOpen) {
          actions.setNavDrawerOpen(false);
          return;
        }
        if (state.checkedIds.length > 0) {
          actions.clearChecked();
          return;
        }
      }

      if (
        state.paletteOpen ||
        state.settingsOpen ||
        state.importDialogOpen ||
        state.patchDialogOpen ||
        state.purgeDialogItems !== null ||
        isEditableElement(e.target) ||
        e.metaKey ||
        e.ctrlKey ||
        e.altKey ||
        e.isComposing
      ) {
        return;
      }

      // `g` chord navigation: g a (all) / g u (unread) / g n (noted) / g s (fav) / g t (trash)
      if (gChordArmedRef.current) {
        clearGChord();
        const k = e.key.toLowerCase();
        if (k === 'a') {
          e.preventDefault();
          actions.setNav('all');
          return;
        }
        if (k === 'u') {
          e.preventDefault();
          actions.setNav('unread');
          return;
        }
        if (k === 'n') {
          e.preventDefault();
          actions.setNav('noted');
          return;
        }
        if (k === 's') {
          e.preventDefault();
          actions.setNav('fav');
          return;
        }
        if (k === 't') {
          e.preventDefault();
          actions.setNav('trash');
          return;
        }
      }

      if (e.key === 'g') {
        e.preventDefault();
        gChordArmedRef.current = true;
        if (gChordTimerRef.current !== null) window.clearTimeout(gChordTimerRef.current);
        gChordTimerRef.current = window.setTimeout(() => {
          gChordArmedRef.current = false;
          gChordTimerRef.current = null;
        }, 800);
        return;
      }

      const isHtmlCapable =
        activeEntry?.item.format === 'html' || activeEntry?.item.format === 'bundle';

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
      } else if (e.key === '1' && isHtmlCapable) {
        e.preventDefault();
        actions.setDocViewMode('md');
      } else if (e.key === '2' && isHtmlCapable) {
        e.preventDefault();
        actions.setDocViewMode('html');
      } else if (e.key === '3' && isHtmlCapable) {
        e.preventDefault();
        actions.setDocViewMode('split');
      } else if (e.key === 'e' && activeEntry) {
        e.preventDefault();
        void actions.toggleRead(activeEntry.item.id);
      } else if (e.key === 'f' && activeEntry) {
        e.preventDefault();
        void actions.toggleFav(activeEntry.item.id);
      } else if (e.key === 't' && activeEntry) {
        e.preventDefault();
        actions.openInfoTagFocus();
      } else if (e.key === 'm' && activeEntry) {
        e.preventDefault();
        actions.toggleInspectorTab('note');
      } else if (e.key === '#' && activeEntry && !activeEntry.item.trashedAt) {
        e.preventDefault();
        void actions.trashItems([activeEntry.item.id]);
      } else if (e.key === 'z' || e.key === 'Z') {
        e.preventDefault();
        void actions.undo();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      clearGChord();
    };
  }, [
    actions,
    activeEntry,
    focusSearch,
    state.checkedIds.length,
    state.importDialogOpen,
    state.navDrawerOpen,
    state.paletteOpen,
    state.patchDialogOpen,
    state.purgeDialogItems,
    state.settingsOpen,
    viewport,
  ]);

  const isWide = viewport === 'wide';
  const isNarrow = viewport === 'narrow';
  const showDockedNav = isWide && state.leftStage === 2;
  const showListPane = isNarrow ? state.mobilePane === 'list' : !isWide || state.leftStage > 0;
  const showDocPane = isNarrow ? state.mobilePane === 'doc' : true;
  const showInspector = showDocPane && state.inspectorTab !== null && activeEntry !== null;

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

  const inspectorProps =
    state.inspectorTab && activeEntry
      ? {
          tab: state.inspectorTab,
          item: activeEntry.item,
          collections: state.collections,
          knownTags: state.knownTags,
          allEntries: state.entries,
          bundleChildren: activeBundleChildren,
          markers: state.selectedMarkers,
          note: state.selectedNote,
          links: state.selectedLinks,
          externalNoteConflict: state.externalNoteConflict,
          capabilities: state.capabilities,
          focusedMarkerId: state.focusedMarkerId,
          focusTagInputSeq: state.focusTagInputSeq,
          onClose: () => actions.setInspectorTab(null),
          onCreateMarker: actions.createMarker,
          onUpdateMarkerColor: actions.updateMarkerColor,
          onUpdateMarkerNote: actions.updateMarkerNote,
          onDeleteMarker: actions.deleteMarker,
          onDeleteAllMarkers: actions.deleteAllMarkers,
          onSaveNote: (
            itemId: string,
            md: string,
            opts?: { recordUndo?: boolean; previousNote?: string },
          ) => void actions.saveNote(itemId, md, opts),
          onMoveCollection: actions.moveItemCollection,
          onAddTag: actions.addItemTag,
          onRemoveTag: actions.removeItemTag,
          onUpdateUrl: actions.updateItemUrl,
          onAddLink: actions.addItemLink,
          onRemoveLink: actions.removeItemLink,
          onSelectItem: (id: string) => actions.selectItem(id, isNarrow),
          onSelectBundleChild: (childId: string) =>
            actions.selectBundleChild(activeEntry.item.id, childId),
          onCheckExternalNoteChange: actions.checkExternalNoteChange,
          onResolveExternalConflict: actions.resolveExternalConflict,
          onOpenExternalEditor: actions.openExternalEditor,
          onRevealInFinder: actions.revealInFinder,
          onCopyText: copyText,
        }
      : null;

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
        onOpenPatchDialog={() => actions.setPatchDialogOpen(true)}
        onOpenSettings={() => actions.setSettingsOpen(true)}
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
              onCreateCollection={(name) => actions.createCollection(name)}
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
              entries={state.entries}
              collections={state.collections}
              selectedId={activeEntry?.item.id ?? null}
              expandedBundleIds={state.expandedBundleIds}
              bundleChildrenById={state.bundleChildrenById}
              activeBundleChildId={state.activeBundleChildId}
              checkedIds={state.checkedIds}
              nav={state.nav}
              totalActiveCount={state.navCounts?.all ?? 0}
              searchInput={state.searchInput}
              parsedSearch={state.parsedSearch}
              sort={state.sort}
              viewMode={state.viewMode}
              filterFormats={state.filterFormats}
              filterTags={state.filterTags}
              filterColors={state.filterColors}
              knownTags={state.knownTags}
              isLoading={state.isLoading}
              errorMessage={state.errorMessage}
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
              onToggleBundleExpand={(bundleId) => void actions.toggleBundleExpand(bundleId)}
              onSetBundleExpanded={(bundleId, open) =>
                void actions.setBundleExpanded(bundleId, open)
              }
              onSelectBundleChild={(bundleId, childId) =>
                actions.selectBundleChild(bundleId, childId, isNarrow)
              }
              onReorderBundleChildren={(bundleId, nextIds) =>
                void actions.reorderBundleChildren(bundleId, nextIds)
              }
              onToggleCheckItem={actions.toggleCheckItem}
              onSelectAllChecked={actions.selectAllChecked}
              onClearChecked={actions.clearChecked}
              onBulkCreateBundle={() => void actions.bulkCreateBundle()}
              onBulkAddTag={(tag) => void actions.bulkAddTag(tag)}
              onBulkMoveCollection={(col) => void actions.bulkMoveCollection(col)}
              onBulkToggleRead={() => void actions.bulkToggleRead()}
              onTrashItems={(ids) => void actions.trashItems(ids)}
              onRestoreItems={(ids) => void actions.restoreItems(ids)}
              onRequestPurgeItems={actions.requestPurgeItems}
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
          <div className={`vw-doc-cluster${showInspector && !isNarrow ? ' has-inspector' : ''}`}>
            <DocViewerPane
              item={activeEntry?.item ?? null}
              markers={state.selectedMarkers}
              hasNote={state.selectedNote.trim().length > 0}
              originalHtml={state.selectedOriginalHtml}
              bundleChildren={activeBundleChildren}
              activeBundleChildId={state.activeBundleChildId}
              docViewMode={state.docViewMode}
              inspectorTab={state.inspectorTab}
              imageZoom={state.imageZoom}
              theme={state.theme}
              capabilities={state.capabilities}
              isWide={isWide}
              isNarrow={isNarrow}
              isFullscreenDoc={state.leftStage === 0}
              undoCount={state.undoCount}
              onBackToList={() => actions.setMobilePane('list')}
              onSetDocViewMode={actions.setDocViewMode}
              onToggleInspectorTab={actions.toggleInspectorTab}
              onAdjustImageZoom={actions.adjustImageZoom}
              onResetImageZoom={actions.resetImageZoom}
              onSelectBundleChild={(childId) => {
                if (activeEntry) actions.selectBundleChild(activeEntry.item.id, childId);
              }}
              onToggleFav={() => {
                if (activeEntry) void actions.toggleFav(activeEntry.item.id);
              }}
              onToggleRead={() => {
                if (activeEntry) void actions.toggleRead(activeEntry.item.id);
              }}
              onTrashItem={(itemId) => void actions.trashItems([itemId])}
              onRestoreItem={(itemId) => void actions.restoreItems([itemId])}
              onRequestPurgeItem={(itemId) => actions.requestPurgeItems([itemId])}
              onToggleFullscreenDoc={handleToggleFullscreenDoc}
              onFocusMarker={actions.focusMarker}
              onCreateMarkerFromSelection={(quote, color) => {
                if (!activeEntry) return;
                void actions.createMarker({
                  itemId: activeEntry.item.id,
                  quote,
                  color,
                });
              }}
              onUndo={() => void actions.undo()}
              onCopyUrl={(url) => copyText(url, 'URL')}
              onRevealInFinder={(itemId) => void actions.revealInFinder(itemId)}
            />

            {showInspector && inspectorProps && !isNarrow && <InspectorPane {...inspectorProps} />}
          </div>
        )}
      </main>

      {/* Narrow viewport nested Inspector sheet */}
      {showInspector && inspectorProps && isNarrow && (
        <div className="vw-scrim is-sheet-scrim">
          <button
            type="button"
            className="vw-scrim-backdrop"
            aria-label="インスペクターを閉じる"
            tabIndex={-1}
            onClick={() => actions.setInspectorTab(null)}
          />
          <div className="vw-narrow-sheet">
            <InspectorPane {...inspectorProps} />
          </div>
        </div>
      )}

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
            onCreateCollection={(name) => actions.createCollection(name)}
            isDrawer
          />
        </div>
      )}

      {fileDragOverlay && (
        <div className="vw-drop-overlay" aria-live="polite">
          <div className="vw-drop-overlay-card">ファイルをドロップしてクリップとして取り込む</div>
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
        onTrashSelected={() => {
          if (activeEntry && !activeEntry.item.trashedAt) {
            void actions.trashItems([activeEntry.item.id]);
          }
        }}
        onOpenPatchDialog={() => actions.setPatchDialogOpen(true)}
        onOpenSettings={() => actions.setSettingsOpen(true)}
        onOpenImportDialog={() => {
          setDroppedFile(null);
          actions.setImportDialogOpen(true);
        }}
        onOpenInfoTagFocus={actions.openInfoTagFocus}
        onFocusSearch={focusSearch}
      />

      <SettingsDialog
        open={state.settingsOpen}
        settings={state.settings}
        capabilities={state.capabilities}
        lastBackup={state.lastBackup}
        onClose={() => actions.setSettingsOpen(false)}
        onUpdateSettings={actions.updateSettings}
        onExportBackup={actions.exportBackup}
        onClearCache={actions.clearCache}
        onOpenImportDialog={() => {
          setDroppedFile(null);
          actions.setImportDialogOpen(true);
        }}
      />

      <ImportDialog
        open={state.importDialogOpen}
        collections={state.collections}
        maxImportSizeMb={state.settings.maxImportSizeMb}
        initialFile={droppedFile}
        onClose={() => {
          actions.setImportDialogOpen(false);
          setDroppedFile(null);
        }}
        onIngestClip={actions.ingestClip}
        onOpenExistingItem={(id) => actions.selectItem(id, isNarrow)}
      />

      <PermanentDeleteDialog
        items={state.purgeDialogItems}
        onCancel={actions.cancelPurge}
        onConfirm={() => void actions.confirmPurgeItems()}
      />

      <PatchDialog
        open={state.patchDialogOpen}
        lastReport={state.lastPatchReport}
        onClose={() => actions.setPatchDialogOpen(false)}
        onExportPatch={actions.exportPatch}
        onImportPatchJson={actions.importPatchJson}
        onCopyText={copyText}
      />

      {/* Screen-reader polite status announcement (REQ-KBD-03) */}
      <output className="vw-sr-only" aria-live="polite">
        {state.statusAnnouncement}
      </output>
    </div>
  );
}
