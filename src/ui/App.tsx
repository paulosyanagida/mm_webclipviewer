import { type CSSProperties, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { parseEpubCfi } from '../core/epub/epubCfi';
import type { BackendPort } from '../core/ports/backend';
import type { BundleChild, MarkerColor } from '../core/types/clip';
import { PANE_BOUNDS, useViewerController } from '../state/useViewerController';
import { BottomSheet, type BottomSheetSize } from './BottomSheet';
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

const EMPTY_BUNDLE_CHILDREN: readonly BundleChild[] = [];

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
  // REQ-SHELL-05b: 2-stage narrow inspector BottomSheet — every (re)open starts at
  // Half so the article behind stays visible, matching the mm_2.0_ui contract.
  const [sheetSize, setSheetSize] = useState<BottomSheetSize>('half');
  const [droppedFile, setDroppedFile] = useState<File | null>(null);
  const [fileDragOverlay, setFileDragOverlay] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const gChordTimerRef = useRef<number | null>(null);
  const gChordArmedRef = useRef(false);

  // Drop-handler context: like the keyboard shortcuts, the drag/drop listeners are
  // bound once and must never read stale dialog state through a stale closure.
  const dropCtxRef = useRef({
    purgeDialogItems: state.purgeDialogItems,
    closeSettingsForImport: () => {},
  });
  dropCtxRef.current = {
    purgeDialogItems: state.purgeDialogItems,
    closeSettingsForImport: () => {
      if (state.settingsOpen) actions.setSettingsOpen(false);
    },
  };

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
        // Never interrupt the permanent-delete confirmation; otherwise mirror the
        // SettingsDialog manual-import flow — close settings first so the native
        // top-layer <dialog> never occludes the import dialog.
        if (dropCtxRef.current.purgeDialogItems !== null) return;
        dropCtxRef.current.closeSettingsForImport();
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

  const activeItem =
    state.selectedItem ??
    (state.selectedId
      ? (state.entries.find((e) => e.item.id === state.selectedId)?.item ?? null)
      : null);

  const activeBundleChildren =
    activeItem?.format === 'bundle'
      ? (state.bundleChildrenById[activeItem.id] ?? EMPTY_BUNDLE_CHILDREN)
      : EMPTY_BUNDLE_CHILDREN;

  // REQ-DOC-05: adjacent articles in the list ordering — edge-arrow tooltips and
  // swipe boundary-peek titles. Index math mirrors the controller's selectRelative:
  // targets in range but not yet loaded still count as existing (commit path loads
  // them); only their title is unavailable until the window loads.
  const articleNav = useMemo(() => {
    const none = { hasPrev: false, hasNext: false, prevTitle: null, nextTitle: null };
    if (!activeItem) return none;
    let currentIndex = -1;
    for (const [idx, entry] of state.entriesByIndex) {
      if (entry.item.id === activeItem.id) {
        currentIndex = idx;
        break;
      }
    }
    if (currentIndex < 0) return none;
    const lookup = (i: number) => ({
      exists: i >= 0 && i < state.totalCount,
      title: state.entriesByIndex.get(i)?.item.title ?? null,
    });
    const prev = lookup(currentIndex - 1);
    const next = lookup(currentIndex + 1);
    return {
      hasPrev: prev.exists,
      hasNext: next.exists,
      prevTitle: prev.title,
      nextTitle: next.title,
    };
  }, [state.entriesByIndex, state.totalCount, activeItem]);

  // REQ-SHELL-05b: narrow viewports never present Split — resizing into narrow while
  // in Split auto-restores the single-column Markdown surface.
  useEffect(() => {
    if (viewport === 'narrow' && state.docViewMode === 'split') {
      actions.setDocViewMode('md');
    }
  }, [actions, state.docViewMode, viewport]);

  // Closing the inspector re-arms Half for the next open (REQ-SHELL-05b — never
  // resurrect a stale Full session). Tab switches inside the open sheet keep the size.
  const prevInspectorTabRef = useRef(state.inspectorTab);
  useEffect(() => {
    if (prevInspectorTabRef.current !== null && state.inspectorTab === null) {
      setSheetSize('half');
    }
    prevInspectorTabRef.current = state.inspectorTab;
  }, [state.inspectorTab]);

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

  const keydownContextRef = useRef({
    actions,
    activeItem,
    focusSearch,
    viewport,
    paletteOpen: state.paletteOpen,
    settingsOpen: state.settingsOpen,
    importDialogOpen: state.importDialogOpen,
    patchDialogOpen: state.patchDialogOpen,
    purgeDialogItems: state.purgeDialogItems,
    navDrawerOpen: state.navDrawerOpen,
    checkedCount: state.checkedIds.length,
  });
  keydownContextRef.current = {
    actions,
    activeItem,
    focusSearch,
    viewport,
    paletteOpen: state.paletteOpen,
    settingsOpen: state.settingsOpen,
    importDialogOpen: state.importDialogOpen,
    patchDialogOpen: state.patchDialogOpen,
    purgeDialogItems: state.purgeDialogItems,
    navDrawerOpen: state.navDrawerOpen,
    checkedCount: state.checkedIds.length,
  };

  // Global keyboard shortcuts (REQ-KBD-01, REQ-KBD-02, REQ-MGMT-03/04).
  // Bound once and backed by `keydownContextRef` so shortcuts pressed immediately after a
  // list/item render commit never read a stale `activeItem` before passive effects flush.
  useEffect(() => {
    const clearGChord = () => {
      gChordArmedRef.current = false;
      if (gChordTimerRef.current !== null) {
        window.clearTimeout(gChordTimerRef.current);
        gChordTimerRef.current = null;
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      const ctx = keydownContextRef.current;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        clearGChord();
        if (!ctx.paletteOpen && ctx.purgeDialogItems) return;
        if (!ctx.paletteOpen && ctx.settingsOpen) ctx.actions.setSettingsOpen(false);
        ctx.actions.setPaletteOpen(!ctx.paletteOpen);
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key === ',') {
        e.preventDefault();
        clearGChord();
        // Never interrupt the permanent-delete confirmation (UI-4 review follow-up).
        if (!ctx.settingsOpen && ctx.purgeDialogItems) return;
        ctx.actions.setSettingsOpen(!ctx.settingsOpen);
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key === '\\') {
        e.preventDefault();
        clearGChord();
        if (ctx.viewport === 'wide') ctx.actions.cycleLeftStage();
        else ctx.actions.toggleNavDrawer();
        return;
      }
      if (e.altKey && !e.metaKey && !e.ctrlKey && !isEditableElement(e.target)) {
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          ctx.actions.selectRelative(-1);
          return;
        }
        if (e.key === 'ArrowRight') {
          e.preventDefault();
          ctx.actions.selectRelative(1);
          return;
        }
      }
      if (e.key === 'Escape') {
        // IME conversion-in-progress: Escape belongs to the IME (it cancels the
        // conversion), never to dialog dismissal or selection clearing. keyCode 229
        // covers browsers that report the composing state only through it.
        if (e.isComposing || e.keyCode === 229) return;
        clearGChord();
        if (ctx.purgeDialogItems) {
          ctx.actions.cancelPurge();
          return;
        }
        if (ctx.settingsOpen) {
          ctx.actions.setSettingsOpen(false);
          return;
        }
        if (ctx.importDialogOpen) {
          ctx.actions.setImportDialogOpen(false);
          setDroppedFile(null);
          return;
        }
        if (ctx.patchDialogOpen) {
          ctx.actions.setPatchDialogOpen(false);
          return;
        }
        if (ctx.paletteOpen) {
          ctx.actions.setPaletteOpen(false);
          return;
        }
        if (ctx.navDrawerOpen) {
          ctx.actions.setNavDrawerOpen(false);
          return;
        }
        if (ctx.checkedCount > 0) {
          ctx.actions.clearChecked();
          return;
        }
      }

      // Modal sheets (ActionSheet / Full BottomSheet) are not part of the ctx flags
      // above — while any aria-modal dialog is open, single-key shortcuts must never
      // punch through to the background article/list (Escape/Tab/arrows are already
      // isolated natively inside the sheets; this guard covers every other key).
      const modalSheetOpen =
        document.querySelector('[role="dialog"][aria-modal="true"]') !== null ||
        (e.target instanceof Element && e.target.closest('[aria-modal="true"]') !== null);

      if (
        ctx.paletteOpen ||
        ctx.settingsOpen ||
        ctx.importDialogOpen ||
        ctx.patchDialogOpen ||
        ctx.purgeDialogItems !== null ||
        modalSheetOpen ||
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
          ctx.actions.setNav('all');
          return;
        }
        if (k === 'u') {
          e.preventDefault();
          ctx.actions.setNav('unread');
          return;
        }
        if (k === 'n') {
          e.preventDefault();
          ctx.actions.setNav('noted');
          return;
        }
        if (k === 's') {
          e.preventDefault();
          ctx.actions.setNav('fav');
          return;
        }
        if (k === 't') {
          e.preventDefault();
          ctx.actions.setNav('trash');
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

      const currentItem = ctx.activeItem;
      const isHtmlCapable = currentItem?.format === 'html' || currentItem?.format === 'bundle';

      if (e.key === '?') {
        e.preventDefault();
        ctx.actions.setPaletteOpen(true);
      } else if (e.key === '/') {
        e.preventDefault();
        ctx.focusSearch();
      } else if (e.key === 'j') {
        e.preventDefault();
        ctx.actions.selectRelative(1);
      } else if (e.key === 'k') {
        e.preventDefault();
        ctx.actions.selectRelative(-1);
      } else if (e.key === '1' && isHtmlCapable) {
        e.preventDefault();
        ctx.actions.setDocViewMode('md');
      } else if (e.key === '2' && isHtmlCapable) {
        e.preventDefault();
        ctx.actions.setDocViewMode('html');
      } else if (e.key === '3' && isHtmlCapable && ctx.viewport !== 'narrow') {
        e.preventDefault();
        ctx.actions.setDocViewMode('split');
      } else if (e.key === 'e' && currentItem) {
        e.preventDefault();
        void ctx.actions.toggleRead(currentItem.id);
      } else if (e.key === 'f' && currentItem) {
        e.preventDefault();
        void ctx.actions.toggleFav(currentItem.id);
      } else if (e.key === 't' && currentItem) {
        e.preventDefault();
        ctx.actions.openInfoTagFocus();
      } else if (e.key === 'm' && currentItem) {
        e.preventDefault();
        ctx.actions.toggleInspectorTab('note');
      } else if (e.key === '#' && currentItem && !currentItem.trashedAt) {
        e.preventDefault();
        void ctx.actions.trashItems([currentItem.id]);
      } else if (e.key === 'z' || e.key === 'Z') {
        e.preventDefault();
        void ctx.actions.undo();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      clearGChord();
    };
  }, []);

  const isWide = viewport === 'wide';
  const isNarrow = viewport === 'narrow';
  const showDockedNav = isWide && state.leftStage === 2;
  const showListPane = isNarrow ? state.mobilePane === 'list' : !isWide || state.leftStage > 0;
  const showDocPane = isNarrow ? state.mobilePane === 'doc' : true;
  const showInspector = showDocPane && state.inspectorTab !== null && activeItem !== null;

  const gridStyle: CSSProperties = {
    '--nav-w': `${state.paneWidths.nav}px`,
    '--list-w': `${state.paneWidths.list}px`,
  } as CSSProperties;

  const mainClassName = isNarrow
    ? `vw-main is-narrow${state.mobilePane === 'doc' ? ' is-mobile-doc' : ''}`
    : !isWide
      ? 'vw-main is-medium'
      : `vw-main stage-${state.leftStage}`;

  const activeItemId = activeItem?.id ?? null;

  const handleToggleLeft = useCallback(() => {
    if (isWide) actions.cycleLeftStage();
    else actions.toggleNavDrawer();
  }, [actions, isWide]);

  const handleOpenPalette = useCallback(() => actions.setPaletteOpen(true), [actions]);
  const handleOpenPatchDialog = useCallback(() => actions.setPatchDialogOpen(true), [actions]);
  const handleOpenSettings = useCallback(() => actions.setSettingsOpen(true), [actions]);
  const handleCreateCollection = useCallback(
    (name: string) => actions.createCollection(name),
    [actions],
  );
  const handleBackToList = useCallback(() => actions.setMobilePane('list'), [actions]);
  const handleDocSelectBundleChild = useCallback(
    (childId: string) => {
      if (activeItemId) actions.selectBundleChild(activeItemId, childId);
    },
    [actions, activeItemId],
  );
  const handleDocToggleFav = useCallback(() => {
    if (activeItemId) void actions.toggleFav(activeItemId);
  }, [actions, activeItemId]);
  const handleDocToggleRead = useCallback(() => {
    if (activeItemId) void actions.toggleRead(activeItemId);
  }, [actions, activeItemId]);
  const handleDocTrashItem = useCallback(
    (itemId: string) => void actions.trashItems([itemId]),
    [actions],
  );
  const handleDocRestoreItem = useCallback(
    (itemId: string) => void actions.restoreItems([itemId]),
    [actions],
  );
  const handleDocRequestPurgeItem = useCallback(
    (itemId: string) => actions.requestPurgeItems([itemId]),
    [actions],
  );
  const handleToggleFullscreenDoc = useCallback(() => {
    if (isWide) {
      actions.setLeftStage(state.leftStage === 0 ? 2 : 0);
    } else if (isNarrow) {
      actions.setMobilePane(state.mobilePane === 'doc' ? 'list' : 'doc');
    }
  }, [actions, isNarrow, isWide, state.leftStage, state.mobilePane]);
  const handleCreateMarkerFromSelection = useCallback(
    (quote: string, color: MarkerColor) => {
      if (!activeItemId) return;
      void actions.createMarker({
        itemId: activeItemId,
        quote,
        color,
      });
    },
    [actions, activeItemId],
  );
  const handleCreatePdfRectMarker = useCallback(
    (input: { quote: string; color: MarkerColor; anchor: string }) => {
      if (!activeItemId) return;
      void actions.createMarker({
        itemId: activeItemId,
        quote: input.quote,
        color: input.color,
        anchor: input.anchor,
      });
    },
    [actions, activeItemId],
  );
  const handleReassignPdfAnchor = useCallback(
    (markerId: string, anchor: string) => {
      if (!activeItemId) return;
      void actions.updateMarkerAnchor(activeItemId, markerId, anchor);
    },
    [actions, activeItemId],
  );

  // Quote-click anchor jumps (REQ-DOC-03d): EPUB CFI anchors hop across chapters —
  // the surface scrolls the freshly painted highlight into view after the switch.
  const handleQuoteAnchorJump = useCallback(
    (marker: { anchor: string; id: string }) => {
      const parsed = parseEpubCfi(marker.anchor);
      if (parsed) {
        actions.jumpToEpubChapter(parsed.chapterIndex + 1, { focusMarkerId: marker.id });
      }
    },
    [actions],
  );
  const handleUndo = useCallback(() => void actions.undo(), [actions]);
  const handleCopyUrl = useCallback((url: string) => copyText(url, 'URL'), [copyText]);
  const handleRevealInFinder = useCallback(
    (itemId: string) => void actions.revealInFinder(itemId),
    [actions],
  );

  const inspectorProps =
    state.inspectorTab && activeItem
      ? {
          tab: state.inspectorTab,
          item: activeItem,
          collections: state.collections,
          knownTags: state.knownTags,
          searchLinkCandidates: actions.searchLinkCandidates,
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
          onSaveNote: actions.saveNote,
          onMoveCollection: actions.moveItemCollection,
          onAddTag: actions.addItemTag,
          onRemoveTag: actions.removeItemTag,
          onUpdateUrl: actions.updateItemUrl,
          onAddLink: actions.addItemLink,
          onRemoveLink: actions.removeItemLink,
          onSelectItem: (id: string) => actions.selectItem(id, isNarrow),
          onSelectBundleChild: (childId: string) =>
            actions.selectBundleChild(activeItem.id, childId),
          getOriginalBinary: actions.getOriginalBinary,
          pdfCurrentPage: state.pdfCurrentPage,
          onJumpToPdfPage: actions.jumpToPdfPage,
          epubCurrentChapter: state.epubCurrentChapter,
          onJumpToEpubChapter: actions.jumpToEpubChapter,
          onQuoteAnchorJump: handleQuoteAnchorJump,
          onCheckExternalNoteChange: actions.checkExternalNoteChange,
          onResolveExternalConflict: actions.resolveExternalConflict,
          onOpenExternalEditor: actions.openExternalEditor,
          onRevealInFinder: actions.revealInFinder,
          onCopyText: copyText,
        }
      : null;

  return (
    <div
      className={`vw-app${isNarrow && showInspector ? ' has-narrow-sheet' : ''}${isNarrow && showInspector && sheetSize === 'half' ? ' has-sheet-half' : ''}`}
      style={gridStyle}
      data-runtime={state.capabilities?.runtime ?? 'booting'}
      data-viewport={viewport}
    >
      <TitleBar
        isPortable={state.capabilities?.runtime === 'singlehtml-memory'}
        workspaceFolderName={state.workspaceFolderName}
        canOpenLocalFolder={state.capabilities?.canOpenLocalFolder === true}
        onOpenLocalFolder={() => void actions.openLocalFolder()}
        onCloseLocalFolder={() => void actions.closeLocalFolder()}
        leftStage={state.leftStage}
        navDrawerOpen={state.navDrawerOpen}
        isCompactViewport={!isWide}
        theme={state.theme}
        onToggleLeft={handleToggleLeft}
        onOpenPalette={handleOpenPalette}
        onToggleTheme={actions.toggleTheme}
        onOpenPatchDialog={handleOpenPatchDialog}
        onOpenSettings={handleOpenSettings}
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
              onCreateCollection={handleCreateCollection}
              isPortable={state.capabilities?.runtime === 'singlehtml-memory'}
            />
            <PaneResizer
              label="左ナビの幅を調整"
              value={state.paneWidths.nav}
              min={PANE_BOUNDS.nav.min}
              max={PANE_BOUNDS.nav.max}
              onChange={(w) => actions.setPaneWidth('nav', w)}
              onReset={actions.resetPaneWidths}
              edge="nav"
            />
          </>
        )}

        {showListPane && (
          <>
            <ListPane
              capabilities={state.capabilities}
              entries={state.entries}
              entriesByIndex={state.entriesByIndex}
              revealRow={state.revealRow}
              totalCount={state.totalCount}
              completeness={state.queryCompleteness}
              provisionalReason={state.provisionalReason}
              indexRebuildStatus={state.indexRebuildStatus}
              onRetryIndexRebuild={() => void actions.startIndexRebuild()}
              collections={state.collections}
              selectedId={state.selectedId}
              expandedBundleIds={state.expandedBundleIds}
              bundleChildrenById={state.bundleChildrenById}
              activeBundleChildId={state.activeBundleChildId}
              checkedIds={state.checkedIds}
              selectionBusy={state.selectionBusy}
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
              onToggleReadItem={(id) => void actions.toggleRead(id)}
              onToggleFavItem={(id) => void actions.toggleFav(id)}
              onCopyItemUrl={(url) => copyText(url, 'URL')}
              onSelectItem={(id) => actions.selectItem(id, isNarrow)}
              onSelectRelative={actions.selectRelative}
              onEnsureRange={actions.ensureRangeLoaded}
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
              onBulkAddTag={(tag) => actions.bulkAddTag(tag)}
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
                edge="list"
              />
            )}
          </>
        )}

        {showDocPane && (
          <div className="vw-doc-cluster">
            {state.detailErrorMessage && (
              <div className="vw-detail-error" role="alert">
                <span className="vw-detail-error-text">
                  詳細の読み込みに失敗しました: {state.detailErrorMessage}
                </span>
                <button type="button" className="vw-btn" onClick={() => void actions.retryDetail()}>
                  <span className="vw-control-label">再試行</span>
                </button>
              </div>
            )}
            <DocViewerPane
              item={activeItem ?? null}
              markers={state.selectedMarkers}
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
              onAutoReadScrollEnd={
                state.settings.autoMarkRead && state.settings.autoMarkReadOnScrollEnd
                  ? actions.requestAutoMarkRead
                  : undefined
              }
              undoCount={state.undoCount}
              onBackToList={handleBackToList}
              onSetDocViewMode={actions.setDocViewMode}
              onToggleInspectorTab={actions.toggleInspectorTab}
              onAdjustImageZoom={actions.adjustImageZoom}
              onResetImageZoom={actions.resetImageZoom}
              onSelectBundleChild={handleDocSelectBundleChild}
              onToggleFav={handleDocToggleFav}
              onToggleRead={handleDocToggleRead}
              onTrashItem={handleDocTrashItem}
              onRestoreItem={handleDocRestoreItem}
              onRequestPurgeItem={handleDocRequestPurgeItem}
              onToggleFullscreenDoc={handleToggleFullscreenDoc}
              onFocusMarker={actions.focusMarker}
              onCreateMarkerFromSelection={handleCreateMarkerFromSelection}
              onCreatePdfRectMarker={handleCreatePdfRectMarker}
              onReassignPdfAnchor={handleReassignPdfAnchor}
              getOriginalBinary={actions.getOriginalBinary}
              pdfCurrentPage={state.pdfCurrentPage}
              pdfJumpTarget={state.pdfJumpTarget}
              onPdfCurrentPageChange={actions.setPdfCurrentPage}
              onJumpToPdfPage={actions.jumpToPdfPage}
              epubCurrentChapter={state.epubCurrentChapter}
              epubJumpTarget={state.epubJumpTarget}
              onEpubCurrentChapterChange={actions.setEpubCurrentChapter}
              onJumpToEpubChapter={actions.jumpToEpubChapter}
              onUndo={handleUndo}
              onCopyUrl={handleCopyUrl}
              onRevealInFinder={handleRevealInFinder}
              articleNav={articleNav}
              onNavigateArticle={(dir) => actions.selectRelative(dir === 'next' ? 1 : -1)}
              narrowSheetOpen={isNarrow && state.inspectorTab !== null}
              inspectorSlot={
                showInspector && inspectorProps && !isNarrow ? (
                  <InspectorPane {...inspectorProps} />
                ) : undefined
              }
            />
          </div>
        )}
      </main>

      {/* Narrow viewport nested Inspector — 2-stage BottomSheet (REQ-SHELL-05b):
          Half 52dvh keeps the article interactive behind; Full 88dvh adds the scrim,
          modal focus trap and grabber-drag staging. */}
      {showInspector && inspectorProps && isNarrow && (
        <BottomSheet
          size={sheetSize}
          onSizeChange={setSheetSize}
          onClose={() => actions.setInspectorTab(null)}
        >
          <InspectorPane {...inspectorProps} />
        </BottomSheet>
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
            onCreateCollection={handleCreateCollection}
            isPortable={state.capabilities?.runtime === 'singlehtml-memory'}
            isDrawer
          />
        </div>
      )}

      {fileDragOverlay && (
        <div className="vw-drop-overlay" aria-live="polite">
          <div className="vw-drop-overlay-card">ファイルをドロップしてクリップとして取り込む</div>
        </div>
      )}

      {state.operationError && (
        <div className="vw-toast vw-error-toast" role="alert">
          <span className="vw-toast-text">{state.operationError}</span>
          <button
            type="button"
            className="vw-btn"
            aria-label="操作エラーを閉じる"
            onClick={actions.dismissOperationError}
          >
            <span className="vw-control-label">閉じる</span>
          </button>
        </div>
      )}

      {state.ingestNotice && (
        <div className="vw-toast" role="status">
          <span className="vw-toast-text">
            {state.ingestNotice.title} を
            {state.ingestNotice.status === 'created' ? '取り込みました' : '更新しました'}
            。現在の絞り込み対象外です。
          </span>
          <button
            type="button"
            className="vw-btn"
            onClick={() => actions.openIngestedItem(isNarrow)}
          >
            <span className="vw-control-label">追加した記事を開く</span>
          </button>
          <button
            type="button"
            className="vw-btn"
            aria-label="取り込み通知を閉じる"
            onClick={actions.dismissIngestNotice}
          >
            <span className="vw-control-label">閉じる</span>
          </button>
        </div>
      )}

      <CommandPalette
        open={state.paletteOpen}
        theme={state.theme}
        viewMode={state.viewMode}
        entries={state.entries}
        selectedId={activeItem?.id ?? null}
        onClose={() => actions.setPaletteOpen(false)}
        onSelectNav={actions.setNav}
        onToggleTheme={actions.toggleTheme}
        onCycleLeftStage={actions.cycleLeftStage}
        onSetViewMode={actions.setViewMode}
        onClearFilters={actions.clearAllFilters}
        onSelectItem={(id) => actions.selectItem(id, isNarrow)}
        onToggleFavSelected={() => {
          if (activeItem) void actions.toggleFav(activeItem.id);
        }}
        onToggleReadSelected={() => {
          if (activeItem) void actions.toggleRead(activeItem.id);
        }}
        onTrashSelected={() => {
          if (activeItem && !activeItem.trashedAt) {
            void actions.trashItems([activeItem.id]);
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
        indexRebuildStatus={state.indexRebuildStatus}
        onClose={() => actions.setSettingsOpen(false)}
        onUpdateSettings={actions.updateSettings}
        systemFonts={state.systemFonts}
        onSystemFontsLoaded={actions.setSystemFonts}
        workspaceFolderName={state.workspaceFolderName}
        onOpenLocalFolder={() => void actions.openLocalFolder()}
        onCloseLocalFolder={() => void actions.closeLocalFolder()}
        onExportBackup={actions.exportBackup}
        onClearCache={actions.clearCache}
        onStartIndexRebuild={actions.startIndexRebuild}
        onOpenImportDialog={() => {
          setDroppedFile(null);
          actions.setImportDialogOpen(true);
        }}
      />

      <ImportDialog
        open={state.importDialogOpen}
        {...(state.capabilities ? { runtime: state.capabilities.runtime } : {})}
        collections={state.collections}
        maxImportSizeMb={state.settings.maxImportSizeMb}
        initialFile={droppedFile}
        onClose={() => {
          actions.setImportDialogOpen(false);
          setDroppedFile(null);
        }}
        onIngestClip={actions.ingestClip}
        onCheckDuplicate={actions.checkDuplicateClip}
        onStageAsset={actions.stageClipAsset}
        onDiscardAsset={actions.discardClipAsset}
        onOpenExistingItem={(id) => actions.selectItem(id, isNarrow)}
      />

      <PermanentDeleteDialog
        items={state.purgeDialogItems}
        isPortable={state.capabilities?.runtime === 'singlehtml-memory'}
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
