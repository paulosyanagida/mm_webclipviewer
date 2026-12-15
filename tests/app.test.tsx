import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryBackend } from '../src/adapters/memory/memoryBackend';
import type { BackendPort } from '../src/core/ports/backend';
import type { ListEntry, ListQuery, PortableSnapshot } from '../src/core/types/clip';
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
    listKnownTags: () => base.listKnownTags(),
    getNavCounts: () => base.getNavCounts(),
    queryItems: (q) => base.queryItems(q),
    getItem: (id) => base.getItem(id),
    getOriginalHtml: (id) => base.getOriginalHtml(id),
    getMarkers: (id) => base.getMarkers(id),
    getNote: (id) => base.getNote(id),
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
    upsertMarker: (m) => base.upsertMarker(m),
    deleteMarker: (id, mid) => base.deleteMarker(id, mid),
    replaceMarkers: (id, mks) => base.replaceMarkers(id, mks),
    exportPatch: () => base.exportPatch(),
    applyPatch: (patch) => base.applyPatch(patch),
    ...overrides,
  };
}

describe('Phase 1B: Unified Workspace Shell, LeftNav, Virtual ListPane, 3MEMO, CommandPalette & A11y', () => {
  beforeEach(() => {
    window.localStorage.clear();
    document.documentElement.dataset.theme = 'Dark';
    setViewportWidth(1440);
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
    expect(toolbarLabels).toEqual([
      '並び替え',
      '形式で絞り込み',
      'タグで絞り込み',
      '色で絞り込み',
      'カード表示へ切替',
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

    // Card view toggle
    const viewBtn = screen.getByRole('button', { name: 'カード表示へ切替' });
    fireEvent.click(viewBtn);
    expect(screen.getByRole('button', { name: 'リスト表示へ切替' })).toHaveAttribute(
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
      queryItems: async (query: ListQuery): Promise<readonly ListEntry[]> => {
        if (shouldFail) {
          throw new Error('simulated storage timeout');
        }
        return base.queryItems(query);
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
      let resolveQuery: ((res: readonly ListEntry[]) => void) | null = null;
      const slowBackend = wrapBackend(base, {
        queryItems: () =>
          new Promise<readonly ListEntry[]>((resolve) => {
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
      const realResult = await base.queryItems({ nav: 'all', search: '', sort: 'saved-desc' });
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
    fireEvent.click(screen.getByRole('button', { name: '元 HTML 表示へ切替' }));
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

  it('supports 12-color marker updates, restored inline Quote Notes, manual inserter, and Z Undo (ADR-01/02, REQ-KBD-02)', async () => {
    const backend = new MemoryBackend();
    render(<App backend={backend} />);

    await screen.findByRole('heading', { level: 1 });

    // Click inline <mark> highlight in MD -> opens Quotes tab
    const firstMarkBtn = await screen.findByRole('button', { name: /引用を開く: trigram/ });
    fireEvent.click(firstMarkBtn);

    const insp = screen.getByRole('complementary', { name: 'インスペクター: 引用 2' });
    const cards = insp.querySelectorAll('.vw-qcard');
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
    expect(cmContent?.textContent).toContain('実装メモ');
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
    fireEvent.click(screen.getByRole('button', { name: '完全削除' }));
    const alertDialog = screen.getByRole('alertdialog');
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
