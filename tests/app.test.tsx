import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryBackend } from '../src/adapters/memory/memoryBackend';
import type { BackendPort } from '../src/core/ports/backend';
import type { ListPage, ListQuery, PortableSnapshot } from '../src/core/types/clip';
import { App } from '../src/ui/App';

function setViewportWidth(width: number): void {
  Object.defineProperty(window, 'innerWidth', {
    writable: true,
    configurable: true,
    value: width,
  });
  window.dispatchEvent(new Event('resize'));
}

function wrapBackend(base: MemoryBackend, overrides: Partial<BackendPort>): BackendPort {
  return {
    capabilities: () => base.capabilities(),
    listCollections: () => base.listCollections(),
    createCollection: (name, parentId) => base.createCollection(name, parentId),
    listKnownTags: () => base.listKnownTags(),
    getNavCounts: () => base.getNavCounts(),
    queryItemsPage: (q) => base.queryItemsPage(q),
    queryItemIds: (q) => base.queryItemIds(q),
    findItemPositionsInQuery: (q, ids) => base.findItemPositionsInQuery(q, ids),
    getItemsByIds: (ids) => base.getItemsByIds(ids),
    searchLinkCandidates: (id, text) => base.searchLinkCandidates(id, text),
    getItem: (id) => base.getItem(id),
    getOriginalHtml: (id) => base.getOriginalHtml(id),
    getMarkers: (id) => base.getMarkers(id),
    getNote: (id) => base.getNote(id),
    getItemLinks: (id) => base.getItemLinks(id),
    addItemLink: (src, dst) => base.addItemLink(src, dst),
    removeItemLink: (src, dst) => base.removeItemLink(src, dst),
    updateItemUrl: (id, url) => base.updateItemUrl(id, url),
    ingestClip: (input) => base.ingestClip(input),
    checkDuplicateClip: (url) => base.checkDuplicateClip(url),
    stageClipAsset: (data) => base.stageClipAsset(data),
    discardClipAsset: (token) => base.discardClipAsset(token),
    getBundleChildren: (id) => base.getBundleChildren(id),
    reorderBundleChildren: (id, childIds) => base.reorderBundleChildren(id, childIds),
    createBundle: (ids, title) => base.createBundle(ids, title),
    toggleRead: (id) => base.toggleRead(id),
    toggleFav: (id) => base.toggleFav(id),
    setItemsRead: (ids, unread) => base.setItemsRead(ids, unread),
    addTagToItems: (ids, tag) => base.addTagToItems(ids, tag),
    removeTagFromItems: (ids, tag) => base.removeTagFromItems(ids, tag),
    moveItemsToCollection: (ids, col) => base.moveItemsToCollection(ids, col),
    trashItems: (ids) => base.trashItems(ids),
    restoreItems: (ids) => base.restoreItems(ids),
    purgeItems: (ids) => base.purgeItems(ids),
    saveNote: (id, md) => base.saveNote(id, md),
    checkExternalNoteChange: (id, hash) => base.checkExternalNoteChange(id, hash),
    resolveNoteConflict: (id, note, res) => base.resolveNoteConflict(id, note, res),
    upsertMarker: (m) => base.upsertMarker(m),
    deleteMarker: (id, mid) => base.deleteMarker(id, mid),
    replaceMarkers: (id, mks) => base.replaceMarkers(id, mks),
    exportPatch: () => base.exportPatch(),
    applyPatch: (patch) => base.applyPatch(patch),
    getAppSettings: () => base.getAppSettings(),
    saveAppSettings: (s) => base.saveAppSettings(s),
    exportBackup: () => base.exportBackup(),
    clearCache: () => base.clearCache(),
    getIndexRebuildStatus: () => base.getIndexRebuildStatus(),
    startIndexRebuild: () => base.startIndexRebuild(),
    openInExternalEditor: (id, kind) => base.openInExternalEditor(id, kind),
    revealInFileManager: (id) => base.revealInFileManager(id),
    ...overrides,
  };
}

describe('Phase 1B: Unified Workspace Shell, LeftNav, Virtual ListPane, 3MEMO, CommandPalette & A11y', () => {
  beforeEach(() => {
    window.localStorage.clear();
    document.documentElement.dataset.theme = 'Dark';
    setViewportWidth(1440);
  });

  it('shows the ADR-12 Portable chip + pre-operation warnings (no persistent banner) in singlehtml-memory (REQ-DUAL-03a)', async () => {
    render(<App backend={new MemoryBackend()} />);

    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1 })).toBeInTheDocument();
    });

    // The persistent banner is removed; the titlebar chip explains the boundary on demand.
    expect(document.querySelector('.vw-portable-banner')).not.toBeInTheDocument();
    const chip = screen.getByRole('button', { name: 'Portable mode の保存範囲' });
    fireEvent.click(chip);
    const popover = screen.getByRole('dialog', { name: 'Portable mode の保存範囲' });
    expect(popover).toHaveTextContent('差分パッチ');
    expect(popover).toHaveTextContent('セッション限定');
    expect(popover).toHaveTextContent('取り込んだアイテム');
    expect(popover).toHaveTextContent('注記は含まれません');
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => {
      expect(
        screen.queryByRole('dialog', { name: 'Portable mode の保存範囲' }),
      ).not.toBeInTheDocument();
    });

    // Pre-operation warning: URL inline edit (info tab).
    fireEvent.click(screen.getByRole('button', { name: '情報タブ' }));
    fireEvent.click(await screen.findByRole('button', { name: 'URL を編集' }));
    expect(
      screen.getByRole('note', { name: 'Portable mode の URL 変更について' }),
    ).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'URL を編集' }), { key: 'Escape' });

    // Pre-operation warning: links tab — visible without opening the picker (covers unlink).
    fireEvent.click(screen.getByRole('button', { name: 'リンクタブ' }));
    await screen.findByRole('button', { name: 'リンクを追加' });
    expect(
      screen.getByRole('note', { name: 'Portable mode のリンク変更について' }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'リンクを追加' }));
    expect(
      screen.getAllByRole('note', { name: 'Portable mode のリンク変更について' }),
    ).toHaveLength(1);

    // Pre-operation warning: bundle child reorder — visible on expand without bulk selection.
    fireEvent.click(screen.getByRole('button', { name: '和文組版の行間と字間の基準 を展開' }));
    expect(
      await screen.findByRole('note', { name: 'Portable mode の子ページ並べ替えについて' }),
    ).toBeInTheDocument();

    // Pre-operation warning: bulk operation header — exact patch scope.
    fireEvent.click(screen.getAllByRole('checkbox', { name: /を選択$/ })[0] as HTMLElement);
    const bulkNote = screen.getByRole('note', { name: 'Portable mode の構造変更について' });
    expect(bulkNote).toBeInTheDocument();
    expect(bulkNote).toHaveTextContent('バンドル作成と完全削除はセッション限定');
    expect(bulkNote).toHaveTextContent('差分パッチに含まれます');
  });

  it('shows no Portable chip or warnings on the Desktop (tauri) runtime', async () => {
    const base = new MemoryBackend();
    const backend = new Proxy(base, {
      get(target, prop, receiver) {
        if (prop === 'capabilities') {
          return () => ({ ...target.capabilities(), runtime: 'tauri' as const });
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as MemoryBackend;
    render(<App backend={backend} />);

    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1 })).toBeInTheDocument();
    });
    expect(
      screen.queryByRole('button', { name: 'Portable mode の保存範囲' }),
    ).not.toBeInTheDocument();
    expect(document.querySelector('.vw-portable-banner')).not.toBeInTheDocument();

    // No pre-operation warnings either — bulk operations are fully persisted on Desktop.
    fireEvent.click(screen.getAllByRole('checkbox', { name: /を選択$/ })[0] as HTMLElement);
    expect(
      screen.queryByRole('note', { name: 'Portable mode の構造変更について' }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '和文組版の行間と字間の基準 を展開' }));
    await waitFor(() => {
      expect(document.querySelectorAll('.vw-child-row').length).toBeGreaterThan(0);
    });
    expect(
      screen.queryByRole('note', { name: 'Portable mode の子ページ並べ替えについて' }),
    ).not.toBeInTheDocument();
  });

  it('renders Wide 3-pane workspace, cycles left stage (2 -> 1 -> 0 -> 2), and toggles Dark/Light theme', async () => {
    const backend = new MemoryBackend();
    render(<App backend={backend} />);

    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(
        'SQLite FTS5 trigram で日本語全文検索を組む',
      );
    });

    // Clean Bottom Canvas: left nav visible initially (stage-2)
    expect(screen.getByRole('navigation', { name: 'ライブラリ' })).toBeInTheDocument();

    // 2 -> 1 hides left nav, keeps list
    fireEvent.click(screen.getByRole('button', { name: '左ナビを隠す' }));
    expect(screen.queryByRole('navigation', { name: 'ライブラリ' })).not.toBeInTheDocument();
    expect(screen.getByRole('listbox', { name: 'アイテム一覧' })).toBeInTheDocument();

    // 1 -> 0 full-screen doc
    fireEvent.click(screen.getByRole('button', { name: '全画面で表示' }));
    expect(screen.queryByRole('listbox', { name: 'アイテム一覧' })).not.toBeInTheDocument();

    // 0 -> 2 restores 3-pane
    fireEvent.click(screen.getByRole('button', { name: '3ペインに戻す' }));
    expect(screen.getByRole('navigation', { name: 'ライブラリ' })).toBeInTheDocument();

    // Dynamic Dark <-> Light theme toggle
    expect(document.documentElement.dataset.theme).toBe('Dark');
    fireEvent.click(screen.getByRole('button', { name: 'Light モードへ切替' }));
    expect(document.documentElement.dataset.theme).toBe('Light');
  });

  it('protects IME composition (REQ-LIST-01a) and supports removable operator & warning chips (REQ-LIST-01b)', async () => {
    const backend = new MemoryBackend();
    render(<App backend={backend} />);

    const searchInput = await screen.findByRole('searchbox', { name: '検索' });
    await waitFor(() => {
      expect(screen.getByRole('status', { name: '件数' })).toHaveTextContent('6');
    });

    // During IME composition, typing should NOT filter prematurely
    fireEvent.compositionStart(searchInput);
    fireEvent.change(searchInput, { target: { value: 'type:pdf' } });
    expect(screen.getByRole('status', { name: '件数' })).toHaveTextContent('6');

    // Once composition ends, the query commits and filters the list
    fireEvent.compositionEnd(searchInput, { currentTarget: { value: 'type:pdf' } });
    await waitFor(() => {
      expect(screen.getByRole('status', { name: '件数' })).toHaveTextContent('1');
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(
        'Designing Calm Interfaces — 2026 edition',
      );
    });

    // Add unknown operator alongside valid operator and remove each chip individually
    fireEvent.change(searchInput, { target: { value: 'type:pdf unknown:op' } });
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('未対応: unknown:op');
    });

    fireEvent.click(screen.getByRole('button', { name: 'type:pdf を解除' }));
    await waitFor(() => {
      expect(searchInput).toHaveValue('unknown:op');
      expect(screen.getByRole('status', { name: '件数' })).toHaveTextContent('6');
      expect(screen.getByRole('alert')).toHaveTextContent('未対応: unknown:op');
    });

    fireEvent.click(screen.getByRole('button', { name: 'unknown:op を解除' }));
    await waitFor(() => {
      expect(searchInput).toHaveValue('');
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
  });

  it('implements 3MEMO toolbar order, stay-open multi-select filters, 12-color palette, and Card/List toggle (REQ-LIST-02a/02b)', async () => {
    const backend = new MemoryBackend();
    render(<App backend={backend} />);

    await waitFor(() => {
      expect(screen.getByRole('status', { name: '件数' })).toHaveTextContent('6');
    });

    // Exact 3MEMO toolbar button order
    const toolbar = screen.getByRole('toolbar', { name: '並び替えと絞り込み' });
    const toolbarLabels = within(toolbar)
      .getAllByRole('button')
      .map((btn) => btn.getAttribute('aria-label'));
    // UI-2A: the trailing single toggle became the 2-button `.vw-view-seg` control
    // (intentional design change — mm_2.0_ui b1b86733 `.view-seg`).
    expect(toolbarLabels).toEqual([
      '並び替え',
      '形式で絞り込み',
      'タグで絞り込み',
      '色で絞り込み',
      'リスト表示',
      'カード表示',
    ]);

    // Multi-select format filter stays open across selections
    fireEvent.click(screen.getByRole('button', { name: '形式で絞り込み' }));
    const formatMenu = screen.getByRole('menu', { name: '形式フィルター' });
    fireEvent.click(within(formatMenu).getByRole('menuitemcheckbox', { name: 'PDF' }));
    expect(screen.getByRole('menu', { name: '形式フィルター' })).toBeInTheDocument();

    fireEvent.click(within(formatMenu).getByRole('menuitemcheckbox', { name: '動画' }));
    expect(screen.getByRole('menu', { name: '形式フィルター' })).toBeInTheDocument();

    await waitFor(() => {
      expect(screen.getByRole('status', { name: '件数' })).toHaveTextContent('2');
    });

    // Reset format filter via leading "すべて"
    fireEvent.click(within(formatMenu).getByRole('menuitemcheckbox', { name: 'すべて' }));
    await waitFor(() => {
      expect(screen.getByRole('status', { name: '件数' })).toHaveTextContent('6');
    });

    // Color filter menu renders all 12 Raindrop marker colors + leading "すべて"
    fireEvent.click(screen.getByRole('button', { name: '色で絞り込み' }));
    const colorMenu = screen.getByRole('menu', { name: '色フィルター' });
    expect(within(colorMenu).getAllByRole('menuitemcheckbox')).toHaveLength(13);

    // Card view segmented control: pressing カード表示 presses that segment, and
    // リスト表示 restores the list segment.
    expect(screen.getByRole('button', { name: 'リスト表示' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    fireEvent.click(screen.getByRole('button', { name: 'カード表示' }));
    expect(screen.getByRole('button', { name: 'カード表示' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(screen.getByRole('button', { name: 'リスト表示' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    fireEvent.click(screen.getByRole('button', { name: 'リスト表示' }));
    expect(screen.getByRole('button', { name: 'リスト表示' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });

  it('supports LeftNav independent folder chevron, 12-color expansion, and footer Trash (REQ-NAV-01..05)', async () => {
    const backend = new MemoryBackend();
    render(<App backend={backend} />);

    const nav = await screen.findByRole('navigation', { name: 'ライブラリ' });
    expect(within(nav).getByRole('button', { name: /Rust/ })).toBeInTheDocument();

    // Collapsing folder chevron hides child Rust without changing active nav filter
    fireEvent.click(within(nav).getByRole('button', { name: '開発を折りたたむ' }));
    expect(within(nav).queryByRole('button', { name: /Rust/ })).not.toBeInTheDocument();
    expect(within(nav).getByRole('button', { name: /すべて/ })).toHaveAttribute(
      'aria-current',
      'true',
    );

    // Expand all 12 Raindrop colors in LeftNav
    expect(within(nav).queryByRole('button', { name: '橙' })).not.toBeInTheDocument();
    fireEvent.click(within(nav).getByRole('button', { name: '全12色を表示' }));
    expect(within(nav).getByRole('button', { name: '橙' })).toBeInTheDocument();
    expect(within(nav).getByRole('button', { name: '茶' })).toBeInTheDocument();

    // Footer Trash view shows empty trash state
    fireEvent.click(within(nav).getByRole('button', { name: 'ゴミ箱' }));
    await waitFor(() => {
      expect(screen.getByText('ゴミ箱は空です')).toBeInTheDocument();
    });
  });

  it('opens Command Palette via ⌘K / ? and executes filtered commands with keyboard (REQ-MGMT-04)', async () => {
    const backend = new MemoryBackend();
    render(<App backend={backend} />);

    await screen.findByRole('heading', { level: 1 });

    // Open with Cmd+K
    fireEvent.keyDown(window, { key: 'k', metaKey: true });
    const dialog = screen.getByRole('dialog', { name: 'コマンドパレット' });
    const input = within(dialog).getByRole('textbox', { name: 'コマンドを検索' });

    fireEvent.change(input, { target: { value: 'Light' } });
    fireEvent.keyDown(dialog, { key: 'Enter' });

    expect(screen.queryByRole('dialog', { name: 'コマンドパレット' })).not.toBeInTheDocument();
    expect(document.documentElement.dataset.theme).toBe('Light');

    // Open with '?' and close with Escape
    fireEvent.keyDown(window, { key: '?' });
    expect(screen.getByRole('dialog', { name: 'コマンドパレット' })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'コマンドパレット' })).not.toBeInTheDocument();
  });

  it('modal sheets (ActionSheet / Full BottomSheet) suppress background single-key shortcuts', async () => {
    const backend = new MemoryBackend();
    render(<App backend={backend} />);

    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(
        'SQLite FTS5 trigram で日本語全文検索を組む',
      );
    });

    // A modal sheet in the DOM (role=dialog aria-modal=true — the shared
    // ActionSheet/Full BottomSheet structure) must freeze background shortcuts.
    const modal = document.createElement('div');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    document.body.appendChild(modal);
    try {
      fireEvent.keyDown(window, { key: 'j' });
      // Give any async selection a chance to land — the heading must NOT advance.
      await new Promise((r) => setTimeout(r, 50));
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(
        'SQLite FTS5 trigram で日本語全文検索を組む',
      );
      fireEvent.keyDown(window, { key: '?' });
      expect(screen.queryByRole('dialog', { name: 'コマンドパレット' })).not.toBeInTheDocument();
    } finally {
      modal.remove();
    }

    // Sanity: once the modal is gone the same keys work again.
    fireEvent.keyDown(window, { key: 'j' });
    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(
        'Tauri 2 のIPCを薄く保つ設計メモ',
      );
    });
  });

  it('supports global j/k navigation, e/f toggles, / search focus, and PaneResizer persistence (REQ-KBD-01, REQ-SHELL-04)', async () => {
    const backend = new MemoryBackend();
    render(<App backend={backend} />);

    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(
        'SQLite FTS5 trigram で日本語全文検索を組む',
      );
    });

    // j selects next item, k returns to first item
    fireEvent.keyDown(window, { key: 'j' });
    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(
        'Tauri 2 のIPCを薄く保つ設計メモ',
      );
    });

    fireEvent.keyDown(window, { key: 'k' });
    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(
        'SQLite FTS5 trigram で日本語全文検索を組む',
      );
    });

    // f toggles favorite, e toggles read
    const favBtn = screen.getByRole('button', { name: 'お気に入り' });
    expect(favBtn).toHaveAttribute('aria-pressed', 'true');
    fireEvent.keyDown(window, { key: 'f' });
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'お気に入り' })).toHaveAttribute(
        'aria-pressed',
        'false',
      );
    });

    const readBtn = screen.getByRole('button', { name: '既読を切り替え' });
    expect(readBtn).toHaveAttribute('aria-pressed', 'false');
    fireEvent.keyDown(window, { key: 'e' });
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '既読を切り替え' })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
    });

    // / focuses search input
    fireEvent.keyDown(window, { key: '/' });
    await waitFor(() => {
      expect(screen.getByRole('searchbox', { name: '検索' })).toHaveFocus();
    });

    // PaneResizer keyboard adjust & localStorage persistence + double-click reset
    const navResizer = screen.getByRole('separator', { name: '左ナビの幅を調整' });
    expect(navResizer).toHaveAttribute('aria-valuenow', '224');
    fireEvent.keyDown(navResizer, { key: 'ArrowRight' });
    expect(navResizer).toHaveAttribute('aria-valuenow', '240');
    expect(
      JSON.parse(window.localStorage.getItem('mm-webclipviewer:pane-widths:v1') ?? '{}'),
    ).toEqual({
      nav: 240,
      list: 360,
    });
    fireEvent.doubleClick(navResizer);
    expect(navResizer).toHaveAttribute('aria-valuenow', '224');
  });

  it('switches to Medium overlay drawer at 1024px and Narrow single-pane drilldown at 390px (REQ-SHELL-05a/05b)', async () => {
    setViewportWidth(1024);
    const backend = new MemoryBackend();
    render(<App backend={backend} />);

    await screen.findByRole('heading', { level: 1 });
    expect(screen.queryByRole('navigation', { name: 'ライブラリ' })).not.toBeInTheDocument();

    // Open overlay drawer via [panel-left]
    fireEvent.click(screen.getByRole('button', { name: 'ナビゲーションを開く' }));
    const drawer = screen.getByRole('navigation', { name: 'ライブラリ' });
    expect(drawer).toBeInTheDocument();

    // Selecting a filter closes the drawer
    fireEvent.click(within(drawer).getByRole('button', { name: /お気に入り/ }));
    await waitFor(() => {
      expect(screen.queryByRole('navigation', { name: 'ライブラリ' })).not.toBeInTheDocument();
      expect(screen.getByRole('status', { name: '件数' })).toHaveTextContent('3');
    });

    // Narrow 390px single-pane list -> doc drilldown -> back to list
    act(() => {
      setViewportWidth(390);
    });
    await waitFor(() => {
      expect(screen.getByRole('listbox', { name: 'アイテム一覧' })).toBeInTheDocument();
      expect(screen.queryByRole('heading', { level: 1 })).not.toBeInTheDocument();
    });

    fireEvent.click(screen.getAllByRole('option')[0] as HTMLElement);
    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1 })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: '一覧に戻る' })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: '一覧に戻る' }));
    await waitFor(() => {
      expect(screen.getByRole('listbox', { name: 'アイテム一覧' })).toBeInTheDocument();
    });
  });

  it('shows Error/Retry recovery and >400ms Loading Skeleton states (REQ-LIST-06)', async () => {
    const base = new MemoryBackend();
    let shouldFail = true;
    const flakyBackend = wrapBackend(base, {
      queryItemsPage: async (query: ListQuery): Promise<ListPage> => {
        if (shouldFail) {
          throw new Error('simulated storage timeout');
        }
        return base.queryItemsPage(query);
      },
    });

    render(<App backend={flakyBackend} />);

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('一覧の読み込みに失敗しました');
    });

    shouldFail = false;
    fireEvent.click(screen.getByRole('button', { name: '再試行' }));
    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(
        'SQLite FTS5 trigram で日本語全文検索を組む',
      );
    });
  });

  it('displays skeleton rows only when loading exceeds 400ms (REQ-LIST-06)', async () => {
    vi.useFakeTimers();
    try {
      const base = new MemoryBackend();
      let resolveQuery: ((res: ListPage) => void) | null = null;
      const slowBackend = wrapBackend(base, {
        queryItemsPage: () =>
          new Promise<ListPage>((resolve) => {
            resolveQuery = resolve;
          }),
      });

      render(<App backend={slowBackend} />);

      // Before 400ms: no skeleton flash
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(screen.queryByRole('status', { name: '読み込み中' })).not.toBeInTheDocument();

      // Past 400ms: skeleton rows appear
      await act(async () => {
        await vi.advanceTimersByTimeAsync(250);
      });
      expect(screen.getByRole('status', { name: '読み込み中' })).toBeInTheDocument();

      // Resolve query -> skeleton disappears and items render
      const realResult = await base.queryItemsPage({
        nav: 'all',
        search: '',
        sort: 'saved-desc',
      });
      await act(async () => {
        resolveQuery?.(realResult);
        await Promise.resolve();
      });
      expect(screen.queryByRole('status', { name: '読み込み中' })).not.toBeInTheDocument();
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(
        'SQLite FTS5 trigram で日本語全文検索を組む',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('switches MD <-> isolated HTML <-> Split views and auto-collapses right inspector on Split (REQ-DOC-03a)', async () => {
    const backend = new MemoryBackend();
    render(<App backend={backend} />);

    await screen.findByRole('heading', { level: 1 });

    // Open Quotes inspector first
    fireEvent.click(screen.getByRole('button', { name: '引用タブ' }));
    expect(
      screen.getByRole('complementary', { name: 'インスペクター: 引用 2' }),
    ).toBeInTheDocument();

    // Switch to isolated HTML iframe (strict sandbox="")
    fireEvent.click(screen.getByRole('button', { name: '元 HTML 表示' }));
    const htmlIframe = screen.getByTitle('元 HTML（隔離表示）');
    expect(htmlIframe).toHaveAttribute('sandbox', '');
    expect(htmlIframe).toHaveAttribute('referrerpolicy', 'no-referrer');

    // Entering Split auto-collapses right inspector, shows both iframe and Markdown article
    fireEvent.click(screen.getByRole('button', { name: '並行表示（元 HTML と Markdown）' }));
    expect(screen.getByTitle('元 HTML（隔離表示）')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 })).toBeInTheDocument();
    expect(
      screen.queryByRole('complementary', { name: /インスペクター:/ }),
    ).not.toBeInTheDocument();

    // Inspector can still be reopened independently during Split
    fireEvent.click(screen.getByRole('button', { name: 'メモタブ' }));
    expect(screen.getByRole('complementary', { name: 'インスペクター: メモ' })).toBeInTheDocument();
  });

  it('quote toolbar implements roving tabindex with arrow/Home/End navigation (REQ-KBD-03)', async () => {
    const backend = new MemoryBackend();
    render(<App backend={backend} />);

    await screen.findByRole('heading', { level: 1 });
    const firstMarkBtn = await screen.findByRole('button', { name: /引用を開く: trigram/ });
    fireEvent.click(firstMarkBtn);

    const insp = screen.getByRole('complementary', { name: 'インスペクター: 引用 2' });
    const toolbar = within(insp).getAllByRole('toolbar', { name: '引用操作' })[0] as HTMLElement;
    const buttons = () => [...toolbar.querySelectorAll('button')] as HTMLButtonElement[];

    // Exactly one tab stop inside the toolbar at all times.
    const zeroCount = () => buttons().filter((b) => b.tabIndex === 0).length;
    const minusOneCount = () => buttons().filter((b) => b.tabIndex === -1).length;
    expect(zeroCount(), 'toolbar enters the Tab order exactly once (roving tabindex)').toBe(1);
    expect(minusOneCount()).toBe(buttons().length - 1);

    // ArrowRight / ArrowLeft / Home / End move focus within the toolbar.
    const first = buttons()[0] as HTMLButtonElement;
    first.focus();
    fireEvent.keyDown(first, { key: 'ArrowRight' });
    expect(document.activeElement, 'ArrowRight moves focus to the next button').toBe(buttons()[1]);
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'End' });
    const last = buttons()[buttons().length - 1] as HTMLButtonElement;
    expect(document.activeElement, 'End moves focus to the last button').toBe(last);
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Home' });
    expect(document.activeElement, 'Home moves focus to the first button').toBe(buttons()[0]);
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowLeft' });
    expect(document.activeElement, 'ArrowLeft wraps focus from the first button to the last').toBe(
      last,
    );

    // Expanding +12 keeps exactly one tab stop and focus on the still-mounted expander.
    const expand = within(toolbar).getByRole('button', { name: '全12色を表示' });
    (expand as HTMLButtonElement).focus();
    fireEvent.click(expand);
    await waitFor(() => {
      expect(within(toolbar).getByRole('button', { name: '主要色に戻す' })).toBeInTheDocument();
    });
    expect(zeroCount(), 'exactly one tab stop survives palette expansion').toBe(1);
    const activeAfter = document.activeElement as HTMLElement | null;
    expect(
      activeAfter !== null &&
        toolbar.contains(activeAfter) &&
        (activeAfter as HTMLButtonElement).tabIndex === 0,
      'focus stays on a valid toolbar button after expansion',
    ).toBe(true);
    // Arrow navigation still covers every visible swatch after expansion.
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Home' });
    expect(document.activeElement, 'Home after expansion lands on the first swatch').toBe(
      buttons()[0],
    );

    // Collapsing back keeps the contract too.
    fireEvent.click(within(toolbar).getByRole('button', { name: '主要色に戻す' }));
    await waitFor(() => {
      expect(within(toolbar).getByRole('button', { name: '全12色を表示' })).toBeInTheDocument();
    });
    expect(zeroCount(), 'exactly one tab stop survives palette collapse').toBe(1);
  });

  it('supports 12-color marker updates, restored inline Quote Notes, manual inserter, and Z Undo (ADR-01/02, REQ-KBD-02)', async () => {
    const backend = new MemoryBackend();
    render(<App backend={backend} />);

    await screen.findByRole('heading', { level: 1 });

    // Click inline <mark> highlight in MD -> opens Quotes tab
    const firstMarkBtn = await screen.findByRole('button', { name: /引用を開く: trigram/ });
    fireEvent.click(firstMarkBtn);

    const insp = screen.getByRole('complementary', { name: 'インスペクター: 引用 2' });
    const cards = insp.querySelectorAll('.vw-qblock');
    expect(cards).toHaveLength(2);
    const firstCard = cards[0] as HTMLElement;

    // Expand all 12 colors and switch marker to orange -> <mark> updates immediately
    fireEvent.click(within(firstCard).getByRole('button', { name: '全12色を表示' }));
    fireEvent.click(within(firstCard).getByRole('button', { name: '色を橙に変更' }));
    await waitFor(() => {
      expect(firstCard.className).toContain('c-orange');
    });

    // Edit inline quote note (ADR-02)
    fireEvent.click(within(firstCard).getByRole('button', { name: 'メモ編集' }));
    const noteBox = within(firstCard).getByRole('textbox', { name: '引用メモを編集' });
    fireEvent.change(noteBox, { target: { value: '更新後の引用メモ' } });
    fireEvent.blur(noteBox);
    await waitFor(() => {
      expect(firstCard).toHaveTextContent('更新後の引用メモ');
    });

    // Insert manual quote via `+` inserter
    const inserters = within(insp).getAllByRole('button', { name: 'ここに手動引用を挿入' });
    fireEvent.click(inserters[0] as HTMLElement);
    const draftBox = within(insp).getByRole('textbox', { name: '手動引用を入力' });
    fireEvent.change(draftBox, { target: { value: '手動で追加した引用' } });
    fireEvent.click(within(insp).getByRole('button', { name: '追加' }));
    await waitFor(() => {
      expect(
        screen.getByRole('complementary', { name: 'インスペクター: 引用 3' }),
      ).toBeInTheDocument();
    });

    // Delete without confirmation dialog, then press Z to Undo cleanly
    const deleteButtons = within(
      screen.getByRole('complementary', { name: 'インスペクター: 引用 3' }),
    ).getAllByRole('button', { name: '引用を削除' });
    fireEvent.click(deleteButtons[0] as HTMLElement);
    await waitFor(() => {
      expect(
        screen.getByRole('complementary', { name: 'インスペクター: 引用 2' }),
      ).toBeInTheDocument();
    });

    fireEvent.keyDown(window, { key: 'z' });
    await waitFor(() => {
      expect(
        screen.getByRole('complementary', { name: 'インスペクター: 引用 3' }),
      ).toBeInTheDocument();
    });
  });

  it('mounts CodeMirror 6 NoteEditor via m shortcut and renders Obsidian callout decorations (REQ-INSP-04)', async () => {
    const backend = new MemoryBackend();
    render(<App backend={backend} />);

    await screen.findByRole('heading', { level: 1 });
    fireEvent.keyDown(window, { key: 'm' });

    const noteAside = screen.getByRole('complementary', { name: 'インスペクター: メモ' });
    expect(within(noteAside).getByTestId('note-editor-cm6')).toBeInTheDocument();
    const cmContent = noteAside.querySelector('.cm-content');
    expect(cmContent).not.toBeNull();
    await waitFor(() => {
      expect(noteAside.querySelector('.cm-content')?.textContent).toContain('実装メモ');
    });
  });

  it('renders Image zoom (50-200%) and Video link stage while hiding Outline tab (REQ-DOC-03c, REQ-INSP-02)', async () => {
    const snapshot: PortableSnapshot = {
      schema: 1,
      exportedAt: '2026-12-15T00:00:00Z',
      collections: [{ id: 'unsorted', name: '未分類', isSystem: true, children: [] }],
      items: [
        {
          id: 'wc-img-1',
          title: 'Architecture Diagram',
          host: 'local',
          url: 'https://example.test/diagram.png',
          format: 'image',
          saved: '2026-12-15',
          updated: '2026-12-15',
          collection: '未分類',
          tags: ['design'],
          unread: false,
          fav: false,
          path: 'clips/img/',
          excerpt: '',
          size: '240 KB',
          dimensions: '1920 × 1080',
          body: '',
        },
        {
          id: 'wc-vid-1',
          title: 'Rust Ownership Talk',
          host: 'youtube.com',
          url: 'https://youtube.com/watch?v=demo',
          format: 'video',
          saved: '2026-12-14',
          updated: '2026-12-14',
          collection: '未分類',
          tags: ['rust'],
          unread: true,
          fav: false,
          path: '',
          excerpt: '42 分の講演リンク',
          size: '—',
          duration: '42:18',
          linkOnly: true,
          body: '',
        },
      ],
      markers: [],
      notes: {},
    };

    const backend = new MemoryBackend(snapshot);
    render(<App backend={backend} />);

    // Image item is selected first: Outline tab hidden, Zoom controls work 100% -> 125% -> 100%
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'ズームを100%に戻す' })).toHaveTextContent('100%');
    });
    expect(screen.queryByRole('button', { name: 'アウトラインタブ' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '拡大' }));
    expect(screen.getByRole('button', { name: 'ズームを100%に戻す' })).toHaveTextContent('125%');
    fireEvent.click(screen.getByRole('button', { name: 'ズームを100%に戻す' }));
    expect(screen.getByRole('button', { name: 'ズームを100%に戻す' })).toHaveTextContent('100%');

    // Switch to Video item via `j`: Outline tab still hidden, external link & duration rendered
    fireEvent.keyDown(window, { key: 'j' });
    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Rust Ownership Talk');
    });
    expect(screen.queryByRole('button', { name: 'アウトラインタブ' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: '元の動画を開く' })).toHaveAttribute(
      'href',
      'https://youtube.com/watch?v=demo',
    );
  });

  it('expands bundle children, reorders with Z Undo, and renders continuous vertical sheets with doc-pagebreak & floating page pill (REQ-LIST-04, REQ-DOC-03b/04)', async () => {
    const backend = new MemoryBackend();
    render(<App backend={backend} />);

    await screen.findByRole('heading', { level: 1 });

    // Select the bundle item and expand via toggle button
    const bundleRow = screen.getByRole('option', {
      name: /和文組版の行間と字間の基準/,
    });
    fireEvent.click(bundleRow);

    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('1. 行送りと行長の基準');
    });

    // Continuous sheets: 3 folios (`1 / 3` .. `3 / 3`) and exact 2 `role="doc-pagebreak"` <hr> (none after final sheet)
    const breaks = document.querySelectorAll('hr[role="doc-pagebreak"]');
    expect(breaks).toHaveLength(2);
    expect(screen.getByLabelText('ページ 1 / 3')).toHaveTextContent('1 / 3');
    expect(screen.getByLabelText('ページ 3 / 3')).toHaveTextContent('3 / 3');

    // Bottom floating page pill: Enter clamps `99` -> page `3`
    const pageNav = screen.getByRole('navigation', { name: 'ページ送り' });
    const pageInput = within(pageNav).getByRole('textbox', { name: 'ページ番号' });
    expect(pageInput).toHaveValue('1');
    fireEvent.focus(pageInput);
    fireEvent.change(pageInput, { target: { value: '99' } });
    fireEvent.keyDown(pageInput, { key: 'Enter' });
    await waitFor(() => {
      expect(pageInput).toHaveValue('3');
    });

    // Expand bundle children via ArrowRight on listbox and reorder with move-down + Z Undo
    const listbox = screen.getByRole('listbox', { name: 'アイテム一覧' });
    fireEvent.keyDown(listbox, { key: 'ArrowRight' });
    await waitFor(() => {
      expect(screen.getByRole('option', { name: /1\. 行送りと行長の基準/ })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: '1. 行送りと行長の基準 を下へ移動' }));
    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(
        '2. 約物と禁則処理の設計',
      );
    });

    // Z Undo restores original child order
    fireEvent.keyDown(window, { key: 'z' });
    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('1. 行送りと行長の基準');
    });

    // ArrowLeft collapses bundle children
    fireEvent.keyDown(listbox, { key: 'ArrowLeft' });
    await waitFor(() => {
      expect(
        screen.queryByRole('option', { name: /1\. 行送りと行長の基準/ }),
      ).not.toBeInTheDocument();
    });
  });

  it('supports multi-select 2-tier bulk bar (tag, move, read, create bundle) and Z Undo (REQ-LIST-05)', async () => {
    const backend = new MemoryBackend();
    render(<App backend={backend} />);

    await waitFor(() => {
      expect(screen.getByRole('status', { name: '件数' })).toHaveTextContent('6');
    });

    // Check first two non-bundle items
    fireEvent.click(
      screen.getByRole('checkbox', {
        name: 'SQLite FTS5 trigram で日本語全文検索を組む を選択',
      }),
    );
    fireEvent.click(
      screen.getByRole('checkbox', {
        name: 'Tauri 2 のIPCを薄く保つ設計メモ を選択',
      }),
    );

    const bulkBar = screen.getByRole('region', { name: '一括操作' });
    expect(bulkBar).toHaveTextContent('2 件選択');

    // Bulk add tag -> Undo removes tag
    fireEvent.click(within(bulkBar).getByRole('button', { name: 'タグ' }));
    const tagInput = within(bulkBar).getByRole('textbox', { name: '追加するタグ名' });
    fireEvent.change(tagInput, { target: { value: 'bulk-tag' } });
    fireEvent.click(within(bulkBar).getByRole('button', { name: '追加' }));

    await waitFor(async () => {
      const it = await backend.getItem('wc-20261031-0142');
      expect(it?.tags).toContain('bulk-tag');
    });

    fireEvent.keyDown(window, { key: 'z' });
    await waitFor(async () => {
      const it = await backend.getItem('wc-20261031-0142');
      expect(it?.tags).not.toContain('bulk-tag');
    });

    // Bulk bundle 2 selected items -> item count drops from 6 to 5 and new bundle appears
    fireEvent.click(within(bulkBar).getByRole('button', { name: '束ねる' }));
    await waitFor(() => {
      expect(screen.getByRole('status', { name: '件数' })).toHaveTextContent('5');
    });
  });

  it('soft-trashes via # shortcut, restores with Z Undo, and permanently purges via native alertdialog while clearing Undo stack (REQ-MGMT-02, REQ-KBD-02, ADR-03)', async () => {
    const backend = new MemoryBackend();
    render(<App backend={backend} />);

    await waitFor(() => {
      expect(screen.getByRole('status', { name: '件数' })).toHaveTextContent('6');
    });

    // Soft-delete active item via `#` shortcut
    fireEvent.keyDown(window, { key: '#' });
    await waitFor(() => {
      expect(screen.getByRole('status', { name: '件数' })).toHaveTextContent('5');
    });

    // Undo restores item from Trash
    fireEvent.keyDown(window, { key: 'z' });
    await waitFor(() => {
      expect(screen.getByRole('status', { name: '件数' })).toHaveTextContent('6');
    });

    // Re-select wc-20261031-0142 and soft-delete again, then switch to Trash nav
    fireEvent.click(
      screen.getByRole('option', { name: /SQLite FTS5 trigram で日本語全文検索を組む/ }),
    );
    fireEvent.keyDown(window, { key: '#' });
    await waitFor(() => {
      expect(screen.getByRole('status', { name: '件数' })).toHaveTextContent('5');
    });

    const nav = screen.getByRole('navigation', { name: 'ライブラリ' });
    fireEvent.click(within(nav).getByRole('button', { name: /ゴミ箱/ }));
    await waitFor(() => {
      expect(screen.getByRole('status', { name: '件数' })).toHaveTextContent('1');
    });

    // Click permanent delete -> native <dialog role="alertdialog" closedby="closerequest">
    fireEvent.click(await screen.findByRole('button', { name: '完全削除' }));
    const alertDialog = await screen.findByRole('alertdialog');
    expect(alertDialog.tagName).toBe('DIALOG');
    expect(alertDialog).toHaveAttribute('closedby', 'closerequest');
    expect(alertDialog).toHaveTextContent(
      'Raindrop 連携済み項目は Raindrop 側からも完全削除されます',
    );

    // Initial focus lands on safe "キャンセル" button
    expect(within(alertDialog).getByRole('button', { name: 'キャンセル' })).toHaveFocus();

    // Confirm permanent deletion -> item removed AND Undo history cleared
    fireEvent.click(within(alertDialog).getByRole('button', { name: '完全削除する' }));
    await waitFor(() => {
      expect(screen.getByText('ゴミ箱は空です')).toBeInTheDocument();
    });

    // Pressing Z after permanent purge must NOT restore the purged item
    fireEvent.keyDown(window, { key: 'z' });
    expect(await backend.getItem('wc-20261031-0142')).toBeNull();
  });

  it('exports .webclip-patch.json and non-destructively merges with conflict report in PatchDialog (REQ-DUAL-03a/03b)', async () => {
    const backend = new MemoryBackend();
    render(<App backend={backend} />);

    await screen.findByRole('heading', { level: 1 });

    // Mutate favorite & note, then open PatchDialog via header sync button
    await backend.saveNote('wc-20261031-0142', 'Single-HTML 側の編集');
    fireEvent.click(screen.getByRole('button', { name: '差分パッチ書き出し・取り込み' }));

    const dialog = screen.getByRole('dialog', { name: '差分パッチ（.webclip-patch.json）' });
    const exportBox = within(dialog).getByRole('textbox', { name: '書き出しパッチ JSON' });
    await waitFor(() => {
      expect((exportBox as HTMLTextAreaElement).value).toContain('Single-HTML 側の編集');
    });
    const exportedJson = (exportBox as HTMLTextAreaElement).value;

    // Simulate local Desktop divergence before importing the portable patch
    await backend.saveNote('wc-20261031-0142', 'ローカルで先に進んだ別メモ');

    const importBox = within(dialog).getByRole('textbox', { name: '取り込みパッチ JSON' });
    fireEvent.change(importBox, { target: { value: exportedJson } });
    fireEvent.click(within(dialog).getByRole('button', { name: '非破壊マージで取り込む' }));

    await waitFor(() => {
      expect(within(dialog).getByRole('status')).toHaveTextContent('適用: 1 件');
      expect(within(dialog).getByRole('list', { name: '競合退避一覧' })).toHaveTextContent(
        '_note.conflict-',
      );
    });
    expect(await backend.getNote('wc-20261031-0142')).toBe('ローカルで先に進んだ別メモ');
  });
});

describe('Phase 3 (v1.0 MVP): 5-Tab Inspector, ADR-09 External Conflict, Manual Ingest, 5-Tab Settings & Shortcuts', () => {
  beforeEach(() => {
    window.localStorage.clear();
    document.documentElement.dataset.theme = 'Dark';
    document.documentElement.dataset.readingFont = 'sans';
    document.documentElement.style.removeProperty('--reading-size');
    setViewportWidth(1440);
  });

  it('edits collection, unified tags (t shortcut + ×), and inline URL in Info tab with Z Undo (REQ-INSP-01)', async () => {
    const backend = new MemoryBackend();
    render(<App backend={backend} />);

    await screen.findByRole('heading', { level: 1 });

    // `t` opens Info tab & reveals searchable/creatable tag combobox
    fireEvent.keyDown(window, { key: 't' });
    const tagInput = await screen.findByRole('textbox', { name: 'タグを検索または作成' });
    fireEvent.change(tagInput, { target: { value: 'v1-mvp' } });
    fireEvent.keyDown(tagInput, { key: 'Enter' });

    await screen.findByRole('button', { name: '#v1-mvp を削除' });

    // Remove tag via hover-transparent ×, then Undo Z restores it
    fireEvent.click(screen.getByRole('button', { name: '#v1-mvp を削除' }));
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: '#v1-mvp を削除' })).not.toBeInTheDocument();
    });
    fireEvent.keyDown(window, { key: 'z' });
    await screen.findByRole('button', { name: '#v1-mvp を削除' });

    // Change collection via dropdown & Undo Z
    const colSelect = screen.getByRole('combobox', { name: 'コレクション' });
    expect(colSelect).toHaveValue('開発');
    fireEvent.change(colSelect, { target: { value: '読書' } });
    await waitFor(() => expect(colSelect).toHaveValue('読書'));
    fireEvent.keyDown(window, { key: 'z' });
    await waitFor(() => expect(colSelect).toHaveValue('開発'));

    // Edit URL inline & Undo Z
    fireEvent.click(screen.getByRole('button', { name: 'URL を編集' }));
    const urlInput = screen.getByRole('textbox', { name: 'URL を編集' });
    fireEvent.change(urlInput, {
      target: { value: 'https://zenn.dev/example/articles/sqlite-fts5-updated' },
    });
    fireEvent.keyDown(urlInput, { key: 'Enter' });
    await waitFor(async () => {
      expect((await backend.getItem('wc-20261031-0142'))?.url).toBe(
        'https://zenn.dev/example/articles/sqlite-fts5-updated',
      );
    });
    fireEvent.keyDown(window, { key: 'z' });
    await waitFor(async () => {
      expect((await backend.getItem('wc-20261031-0142'))?.url).toBe(
        'https://zenn.dev/example/articles/sqlite-fts5-trigram',
      );
    });
  });

  it('renders recursive Outline tree (single & Bundle) and manages Links & Backlinks with Undo (REQ-INSP-02/05)', async () => {
    const backend = new MemoryBackend();
    render(<App backend={backend} />);

    await screen.findByRole('heading', { level: 1 });

    // Bundle recursive Outline tree (pages as collapsible parent nodes)
    fireEvent.click(screen.getByRole('option', { name: /和文組版の行間と字間の基準/ }));
    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('1. 行送りと行長の基準');
    });
    fireEvent.click(screen.getByRole('button', { name: 'アウトラインタブ' }));
    const tree = screen.getByRole('tree', { name: '文書アウトライン' });
    expect(tree).toHaveTextContent('1. 行送りと行長の基準');
    expect(tree).toHaveTextContent('2. 約物と禁則処理の設計');

    // Links & Backlinks tab: shows counts (0 included, never `なし`), adds & removes links with Undo
    fireEvent.click(
      screen.getByRole('option', { name: /SQLite FTS5 trigram で日本語全文検索を組む/ }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'リンクタブ' }));
    await screen.findByText('リンク 1');
    expect(screen.getByText('バックリンク 0')).toBeInTheDocument();
    expect(screen.queryByText('なし')).not.toBeInTheDocument();

    // Add link to another item via combobox
    fireEvent.click(screen.getByRole('button', { name: 'リンクを追加' }));
    const linkSearch = screen.getByRole('textbox', { name: 'リンク先を検索' });
    fireEvent.change(linkSearch, { target: { value: 'Designing Calm' } });
    const linkOptions = await screen.findByRole('listbox', { name: 'リンク先候補' });
    fireEvent.click(within(linkOptions).getByRole('option', { name: /Designing Calm Interfaces/ }));
    await screen.findByText('リンク 2');

    // Remove newly added link via × and Undo Z
    fireEvent.click(
      screen.getByRole('button', {
        name: 'Designing Calm Interfaces — 2026 edition のリンクを解除',
      }),
    );
    await screen.findByText('リンク 1');
    fireEvent.keyDown(window, { key: 'z' });
    await screen.findByText('リンク 2');

    // Navigate via link to target and observe live backlink
    const linksRegion = screen.getByRole('region', { name: 'リンク' });
    fireEvent.click(within(linksRegion).getByRole('button', { name: /tauri\.app/ }));
    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(
        'Tauri 2 のIPCを薄く保つ設計メモ',
      );
    });
    await screen.findByText('バックリンク 1');
  });

  it('auto-reloads clean external note changes and shows ADR-09 conflict banner when dirty (REQ-INGEST-05)', async () => {
    const backend = new MemoryBackend();
    render(<App backend={backend} />);

    await screen.findByRole('heading', { level: 1 });
    fireEvent.click(screen.getByRole('button', { name: 'メモタブ' }));
    await screen.findByTestId('note-editor-cm6');

    // 1. Clean external change -> auto-reloads seamlessly on menu check
    await backend.saveNote('wc-20261031-0142', '外部エディターで先に保存された追記');
    fireEvent.click(screen.getByRole('button', { name: 'メモメニュー' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '外部変更を確認' }));
    await waitFor(() => {
      expect(screen.getByTestId('note-editor-cm6')).toHaveTextContent(
        '外部エディターで先に保存された追記',
      );
    });

    // 2. Concurrent edit: external disk changes again, then Viewer attempts to clear/save -> ADR-09 conflict banner
    await backend.saveNote('wc-20261031-0142', '外部エディター側の競合テキスト');
    fireEvent.click(screen.getByRole('button', { name: 'メモメニュー' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'メモをクリア' }));

    const conflictAlert = await screen.findByRole('alert');
    expect(conflictAlert).toHaveTextContent('外部エディターでメモが更新されました');

    // Resolve by keeping external (backs up viewer draft to _note.conflict-*.md)
    fireEvent.click(
      within(conflictAlert).getByRole('button', { name: '外部再読込（Viewer 側を退避）' }),
    );
    await waitFor(() => {
      expect(screen.queryByText('外部エディターでメモが更新されました')).not.toBeInTheDocument();
      expect(screen.getByTestId('note-editor-cm6')).toHaveTextContent(
        '外部エディター側の競合テキスト',
      );
    });
  });

  it('supports manual URL ingest, ADR-07 3-way duplicate resolution, and >100MB link-only warning (REQ-INGEST-01..03)', async () => {
    const backend = new MemoryBackend();
    render(<App backend={backend} />);

    await screen.findByRole('heading', { level: 1 });

    // Open ImportDialog from CommandPalette
    fireEvent.keyDown(window, { key: 'k', metaKey: true });
    fireEvent.click(screen.getByRole('option', { name: /クリップを取り込む/ }));

    const dialog = screen.getByRole('dialog', { name: 'クリップを取り込む' });
    fireEvent.change(within(dialog).getByLabelText('URL'), {
      target: {
        value: 'HTTPS://ZENN.DEV:443/example/articles/sqlite-fts5-trigram#duplicate-test',
      },
    });
    fireEvent.change(within(dialog).getByLabelText('タイトル'), {
      target: { value: 'SQLite FTS5 再取得版' },
    });
    fireEvent.change(within(dialog).getByLabelText('本文 Markdown / 抜粋'), {
      target: { value: '## 再取得された本文' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: '取り込む' }));

    // ADR-07 duplicate alert with 3 choices
    const dupAlert = await within(dialog).findByRole('alert');
    expect(dupAlert).toHaveTextContent('同じ URL のクリップが既に存在します');
    expect(within(dupAlert).getByRole('button', { name: '既存を開く' })).toBeInTheDocument();
    expect(
      within(dupAlert).getByRole('button', { name: '本文を再取得・更新（引用・メモ保持）' }),
    ).toBeInTheDocument();
    expect(
      within(dupAlert).getByRole('button', { name: '別アイテムとして新規保存' }),
    ).toBeInTheDocument();

    // Update existing body while keeping original markers
    fireEvent.click(
      within(dupAlert).getByRole('button', { name: '本文を再取得・更新（引用・メモ保持）' }),
    );
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'クリップを取り込む' })).not.toBeInTheDocument();
    });
    expect(await backend.getMarkers('wc-20261031-0142')).toHaveLength(2);
    expect((await backend.getItem('wc-20261031-0142'))?.body).toContain('再取得された本文');
  });

  it('surfaces fire-and-forget mutation failures visibly instead of dropping IPC rejections (REQ-NFR-02)', async () => {
    const base = new MemoryBackend();
    const backend = wrapBackend(base, {
      toggleFav: async () => {
        throw new Error('simulated sqlite write failure');
      },
    });
    render(<App backend={backend} />);

    await screen.findByRole('heading', { level: 1 });
    fireEvent.keyDown(window, { key: 'f' });

    await screen.findByText(/お気に入り切替に失敗しました/);
    expect(screen.getByText(/simulated sqlite write failure/)).toBeInTheDocument();
  });

  it('surfaces patch export failure when the patch dialog auto-loads the diff (REQ-NFR-02, REQ-DUAL-03a)', async () => {
    const base = new MemoryBackend();
    const backend = wrapBackend(base, {
      exportPatch: async () => {
        throw new Error('patch read failure');
      },
    });
    render(<App backend={backend} />);

    await screen.findByRole('heading', { level: 1 });
    fireEvent.keyDown(window, { key: 'k', metaKey: true });
    fireEvent.click(screen.getByRole('option', { name: /差分パッチを書き出す/ }));

    await screen.findByRole('dialog', { name: '差分パッチ（.webclip-patch.json）' });
    await screen.findByText(/差分パッチ書き出しに失敗しました/);
    expect(screen.getByText(/patch read failure/)).toBeInTheDocument();
  });

  it('keeps manual quote input and surfaces the error when marker persistence fails (REQ-NFR-02)', async () => {
    const base = new MemoryBackend();
    const backend = wrapBackend(base, {
      upsertMarker: async () => {
        throw new Error('marker write failure');
      },
    });
    render(<App backend={backend} />);

    await screen.findByRole('heading', { level: 1 });
    fireEvent.click(screen.getByRole('button', { name: '引用タブ' }));
    const insp = screen.getByRole('complementary', { name: 'インスペクター: 引用 2' });
    const inserters = within(insp).getAllByRole('button', { name: 'ここに手動引用を挿入' });
    fireEvent.click(inserters[0] as HTMLElement);
    const draftBox = within(insp).getByRole('textbox', { name: '手動引用を入力' });
    fireEvent.change(draftBox, { target: { value: '失敗時にも残したい引用' } });
    fireEvent.click(within(insp).getByRole('button', { name: '追加' }));

    await screen.findByText(/マーカー作成に失敗しました/);
    expect(screen.getByText(/marker write failure/)).toBeInTheDocument();
    expect(within(insp).getByRole('textbox', { name: '手動引用を入力' })).toHaveValue(
      '失敗時にも残したい引用',
    );
  });

  it('loads selected document detail through getItem even when list rows omit body (REQ-DATA-01/05)', async () => {
    const base = new MemoryBackend();
    const getItemSpy = vi.fn((id: string) => base.getItem(id));
    const backend = wrapBackend(base, {
      queryItemsPage: async (query) => {
        const page = await base.queryItemsPage(query);
        return {
          ...page,
          items: page.items.map((entry) => ({
            ...entry,
            item: { ...entry.item, body: '' },
          })),
        };
      },
      getItem: getItemSpy,
    });

    render(<App backend={backend} />);

    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(
        'SQLite FTS5 trigram で日本語全文検索を組む',
      );
    });
    await waitFor(() => {
      expect(getItemSpy).toHaveBeenCalledWith('wc-20261031-0142');
    });
    await screen.findByText(/日本語は語の区切りが空白で表れない/);
  });

  it('keeps the current selection when ingest falls outside active filters and offers explicit open action (REQ-INGEST-02, REQ-LIST-01a)', async () => {
    const backend = new MemoryBackend();
    render(<App backend={backend} />);

    const initialTitle = 'SQLite FTS5 trigram で日本語全文検索を組む';
    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(initialTitle);
    });

    const nav = screen.getByRole('navigation', { name: 'ライブラリ' });
    fireEvent.click(within(nav).getByRole('button', { name: /お気に入り/ }));
    await waitFor(() => {
      expect(screen.getByRole('status', { name: '件数' })).toHaveTextContent('3');
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(initialTitle);
    });

    fireEvent.keyDown(window, { key: 'k', metaKey: true });
    fireEvent.click(screen.getByRole('option', { name: /クリップを取り込む/ }));
    const dialog = screen.getByRole('dialog', { name: 'クリップを取り込む' });
    fireEvent.change(within(dialog).getByLabelText('URL'), {
      target: { value: 'https://example.dev/outside-favorites' },
    });
    fireEvent.change(within(dialog).getByLabelText('タイトル'), {
      target: { value: 'Filtered Out New Clip' },
    });
    fireEvent.change(within(dialog).getByLabelText('本文 Markdown / 抜粋'), {
      target: { value: 'new filtered body' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: '取り込む' }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'クリップを取り込む' })).not.toBeInTheDocument();
    });
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(initialTitle);
    expect(screen.getByRole('status', { name: '件数' })).toHaveTextContent('3');

    const openIngested = await screen.findByRole('button', { name: '追加した記事を開く' });
    fireEvent.click(openIngested);
    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Filtered Out New Clip');
      expect(screen.getByRole('status', { name: '件数' })).toHaveTextContent('7');
    });
  });

  it('opens 5-category SettingsDialog (⌘,), applies 18px Serif + Backup, runs g-chord/1-3 shortcuts, and creates collections (REQ-MGMT-03, REQ-KBD-01)', async () => {
    const backend = new MemoryBackend();
    render(<App backend={backend} />);

    await screen.findByRole('heading', { level: 1 });

    // `⌘,` opens 5-category SettingsDialog (NO separate Shortcuts tab!)
    fireEvent.keyDown(window, { key: ',', metaKey: true });
    const dialog = screen.getByRole('dialog', { name: '設定' });
    const tabs = within(dialog).getAllByRole('tab');
    expect(tabs.map((t) => t.textContent)).toEqual([
      'コンテンツ',
      'Raindrop',
      '自動更新',
      '表示',
      'データ',
    ]);

    // Appearance tab: 18px + 明朝 + Light theme
    fireEvent.click(within(dialog).getByRole('tab', { name: '表示' }));
    fireEvent.click(within(dialog).getByRole('button', { name: '18px' }));
    fireEvent.click(within(dialog).getByRole('button', { name: '明朝' }));
    await waitFor(() => {
      expect(document.documentElement.style.getPropertyValue('--reading-size')).toBe('18px');
      expect(document.documentElement.dataset.readingFont).toBe('serif');
    });

    // Data tab: cache clear + backup export
    fireEvent.click(within(dialog).getByRole('tab', { name: 'データ' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'キャッシュを削除' }));
    await within(dialog).findByText(/キャッシュを削除しました/);

    // Mock URL.createObjectURL/revokeObjectURL for jsdom download
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => 'blob:mock-backup');
    URL.revokeObjectURL = vi.fn();
    try {
      fireEvent.click(within(dialog).getByRole('button', { name: 'バックアップを書き出す' }));
      await within(dialog).findByText(/最新バックアップ:/);
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }

    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '設定' })).not.toBeInTheDocument();
    });

    // `1` / `2` / `3` view mode shortcuts
    fireEvent.keyDown(window, { key: '2' });
    await screen.findByTitle('元 HTML（隔離表示）');
    fireEvent.keyDown(window, { key: '1' });
    await waitFor(() => {
      expect(screen.queryByTitle('元 HTML（隔離表示）')).not.toBeInTheDocument();
    });

    // `g u` navigates to Unread (4 unread seed items), `g a` returns to All
    fireEvent.keyDown(window, { key: 'g' });
    fireEvent.keyDown(window, { key: 'u' });
    await waitFor(() => {
      expect(screen.getByRole('status', { name: '件数' })).toHaveTextContent('4');
    });
    fireEvent.keyDown(window, { key: 'g' });
    fireEvent.keyDown(window, { key: 'a' });
    await waitFor(() => {
      expect(screen.getByRole('status', { name: '件数' })).toHaveTextContent('6');
    });

    // LeftNav `+` creates a new collection
    fireEvent.click(screen.getByRole('button', { name: 'コレクションを追加' }));
    const colInput = screen.getByRole('textbox', { name: '新しいコレクション名' });
    fireEvent.change(colInput, { target: { value: 'リサーチ2026' } });
    fireEvent.keyDown(colInput, { key: 'Enter' });
    await screen.findByRole('button', { name: 'リサーチ2026' });
  });
});
