/**
 * REQ-DUAL-03c / ADR-16 — FsWorkspaceBackend (Slice 3.2A read-only Workspace mode).
 *
 * Builds a byte-faithful virtual Desktop workspace (`catalog.jsonl` schema v1.1,
 * `clips/YYYY/MM/DD/<id>-<stem>/` originals, TD-12 canonical `quotes/<id>/` plus pre-TD-12
 * `notes/<id>/` compatibility quotation placement, optional `workspace-state.json` schema v1)
 * on an in-memory File System Access handle tree — the real `~/Webclip` is never touched.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { splitSafeRelativePath } from '../src/adapters/fs/fsPath';
import { FsWorkspaceBackend } from '../src/adapters/fs/fsWorkspaceBackend';
import { MemoryBackend } from '../src/adapters/memory/memoryBackend';
import { formatSizeLabel } from '../src/core/ingest/ingestLogic';
import type { VirtualFsDir } from './helpers/virtualFs';
import { createVirtualFsRoot } from './helpers/virtualFs';

const HTML_ID = 'wc-20261031-0142';
const IMAGE_ID = 'wc-20261030-0911';
const LINKONLY_ID = 'wc-20261029-1000';
const LEGACY_ID = 'wc-20261028-0800';
const BUNDLE_ID = 'wc-20261027-0700';
const BUNDLE_CHILD_ID = 'wc-20261027-0700-c1';
const EVIL_ID = 'wc-20261026-evil';

const HTML_DIR = 'clips/2026/10/31/wc-20261031-0142-sqlite-fts5/';
const IMAGE_DIR = 'clips/2026/10/30/wc-20261030-0911-sunset-photo/';
const BUNDLE_DIR = 'clips/2026/10/27/wc-20261027-0700-weekly-bundle/';

const ARTICLE_BODY = [
  '## 1. 背景',
  '',
  '日本語は語の区切りが空白で表れないため、単語単位の索引だけでは部分一致を取りこぼします。',
  '',
  'trigram トークナイザー固有の制約を確認する。',
].join('\n');

const ORIGINAL_HTML =
  '<article><h1>SQLite FTS5 trigram</h1><p>日本語は語の区切りが空白で表れない。</p></article>';

const NOTE_BODY = '索引設計のメモ本文。trigram の容量見積もりを残す。';

const MARKER_COLORS_12 = [
  'yellow',
  'orange',
  'red',
  'pink',
  'purple',
  'indigo',
  'blue',
  'cyan',
  'teal',
  'green',
  'brown',
  'gray',
] as const;

function quotationBlock(color: string, idx: number, note?: string): string {
  const meta = `<!-- wc:id=mk-${color} color=${color} order=${(idx + 1) * 10} -->`;
  const quote = `> ${color} 色の引用テキスト`;
  return note ? `${quote}\n${meta}\n\n${note}` : `${quote}\n${meta}`;
}

const QUOTATION_MD = `# SQLite FTS5 trigram で日本語全文検索を組む_quotation

${MARKER_COLORS_12.map((color, idx) =>
  quotationBlock(color, idx, color === 'blue' ? '青マーカーへのインラインメモ' : undefined),
).join('\n\n---\n\n')}
`;

const LINKONLY_NOTE = 'リンクのみ記事への独立メモ。後で読む。';
const LINKONLY_QUOTE = `# リンクのみ保存の記事_quotation

> リンク先の重要な一節
<!-- wc:id=mk-linkonly color=green order=10 -->

緑マーカーのメモ
`;

const LEGACY_QUOTE = `# 旧配置の引用メモ_quotation

> pre-TD-12 配置の引用
<!-- wc:id=mk-legacy color=red order=10 -->
`;

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const CHILD_HTML = '<article><h1>子ページ A</h1><p>子ページ本文</p></article>';

function catalogLine(overrides: Record<string, unknown>): string {
  return JSON.stringify({
    schema: 1,
    id: 'wc-00000000-0000',
    title: 'untitled',
    url: 'https://example.com',
    host: 'example.com',
    format: 'html',
    path: '',
    file_stem: 'untitled',
    saved_at: '2026-10-01T00:00:00Z',
    updated_at: '2026-10-01T00:00:00Z',
    size_bytes: 100,
    excerpt: '',
    ...overrides,
  });
}

function buildCatalogJsonl(): string {
  const lines = [
    catalogLine({
      id: HTML_ID,
      title: 'SQLite FTS5 trigram で日本語全文検索を組む',
      url: 'https://zenn.dev/example/articles/sqlite-fts5',
      host: 'zenn.dev',
      format: 'html',
      path: HTML_DIR,
      file_stem: 'sqlite-fts5',
      saved_at: '2026-10-31T00:00:00Z',
      updated_at: '2026-11-02T00:00:00Z',
      size_bytes: 421888,
      excerpt: '形態素解析を使わずに、3文字単位の索引で日本語の部分一致を高速に返す構成。',
    }),
    catalogLine({
      id: IMAGE_ID,
      title: '夕景の写真',
      url: 'https://photos.example/sunset',
      host: 'photos.example',
      format: 'image',
      path: IMAGE_DIR,
      file_stem: 'sunset-photo',
      saved_at: '2026-10-30T00:00:00Z',
      updated_at: '2026-10-30T00:00:00Z',
      size_bytes: 2048,
      excerpt: '夕景',
      cover_path: `${IMAGE_DIR}cover.png`,
      dimensions: { width: 800, height: 600 },
    }),
    catalogLine({
      id: LINKONLY_ID,
      title: 'リンクのみ保存の記事',
      url: 'https://example.com/linkonly',
      host: 'example.com',
      format: 'html',
      path: '',
      file_stem: 'link-only-article',
      saved_at: '2026-10-29T00:00:00Z',
      updated_at: '2026-10-29T00:00:00Z',
      size_bytes: 0,
      excerpt: 'リンクのみ',
      link_only: true,
    }),
    catalogLine({
      id: LEGACY_ID,
      title: '旧配置の引用メモ',
      url: 'https://example.com/legacy',
      host: 'example.com',
      format: 'html',
      path: '',
      file_stem: 'legacy-quote',
      saved_at: '2026-10-28T00:00:00Z',
      updated_at: '2026-10-28T00:00:00Z',
      size_bytes: 0,
      excerpt: '旧配置',
      link_only: true,
    }),
    catalogLine({
      id: BUNDLE_ID,
      title: '週次バンドル',
      url: '',
      host: '',
      format: 'bundle',
      path: BUNDLE_DIR,
      file_stem: 'weekly-bundle',
      saved_at: '2026-10-27T00:00:00Z',
      updated_at: '2026-10-27T00:00:00Z',
      size_bytes: 0,
      excerpt: 'バンドル',
      children: [
        {
          id: BUNDLE_CHILD_ID,
          title: '子ページ A',
          url: 'https://a.example',
          host: 'a.example',
          file_rel_path: `${BUNDLE_DIR}child-a.html`,
          saved_at: '2026-10-27T00:00:00Z',
          updated_at: '2026-10-27T00:00:00Z',
          size_bytes: 1024,
          excerpt: '子A',
          headings: ['見出し1'],
        },
      ],
    }),
    // Corrupt JSONL line — must be skipped without crashing the whole read (ADR-16 resilience).
    '{broken json line!!!',
    catalogLine({
      id: EVIL_ID,
      title: 'パストラバーサル混入レコード',
      url: 'https://evil.example',
      host: 'evil.example',
      format: 'html',
      path: '../outside.txt',
      file_stem: 'evil',
      saved_at: '2026-10-26T00:00:00Z',
      updated_at: '2026-10-26T00:00:00Z',
      size_bytes: 1,
      excerpt: 'evil',
    }),
    '',
  ];
  return lines.join('\n');
}

function buildWorkspaceStateJson(): string {
  // Wire format mirrors the webclip-core SQL schema field-for-field (ADR-16):
  // flat collection rows (parent_id/sort_order/is_system), per-item collection_id,
  // item_links rows keyed by (source_id, target_id).
  return JSON.stringify({
    schema: 1,
    collections: [
      { id: 'unsorted', name: '未分類', parent_id: null, sort_order: 0, is_system: true },
      { id: 'dev', name: '開発', parent_id: null, sort_order: 1, is_system: false },
      { id: 'dev-rust', name: 'Rust', parent_id: 'dev', sort_order: 0, is_system: false },
      { id: 'dev-web', name: 'Web', parent_id: 'dev', sort_order: 1, is_system: false },
    ],
    items: {
      [HTML_ID]: { collection_id: 'dev-rust', tags: ['sqlite', 'rust'], unread: true, fav: true },
      [IMAGE_ID]: { collection_id: 'dev', tags: ['photo'], unread: false, fav: false },
      [LINKONLY_ID]: { collection_id: 'dev', tags: ['linkonly'], unread: false, fav: false },
      [LEGACY_ID]: { collection_id: 'dev', tags: [], unread: false, fav: true },
      [BUNDLE_ID]: { collection_id: 'dev', tags: ['bundle'], unread: false, fav: false },
      [EVIL_ID]: { collection_id: 'dev', tags: [], unread: true, fav: false },
    },
    item_links: [{ source_id: HTML_ID, target_id: IMAGE_ID, created_at: '2026-10-31T00:00:00Z' }],
  });
}

function buildWorkspaceTree(options: { readonly withState?: boolean } = {}): VirtualFsDir {
  const withState = options.withState ?? true;
  const tree: VirtualFsDir = {
    'catalog.jsonl': buildCatalogJsonl(),
    clips: {
      '2026': {
        '10': {
          '31': {
            'wc-20261031-0142-sqlite-fts5': {
              'article.md': ARTICLE_BODY,
              'original.html': ORIGINAL_HTML,
              'sqlite-fts5_note.md': `# SQLite FTS5 trigram で日本語全文検索を組む_note\n\n${NOTE_BODY}\n`,
              'sqlite-fts5_quotation.md': QUOTATION_MD,
            },
          },
          '30': {
            'wc-20261030-0911-sunset-photo': {
              'original.png': PNG_BYTES,
              'cover.png': PNG_BYTES,
            },
          },
          '27': {
            'wc-20261027-0700-weekly-bundle': {
              'child-a.html': CHILD_HTML,
            },
          },
        },
      },
    },
    notes: {
      [LINKONLY_ID]: {
        'link-only-article_note.md': `# リンクのみ保存の記事_note\n\n${LINKONLY_NOTE}\n`,
      },
      [LEGACY_ID]: {
        // pre-TD-12 compatibility location: quotation stored under notes/<id>/ (ADR-16).
        'legacy-quote_quotation.md': LEGACY_QUOTE,
      },
    },
    quotes: {
      [LINKONLY_ID]: {
        // TD-12 canonical location for link-only quotations.
        'link-only-article_quotation.md': LINKONLY_QUOTE,
      },
    },
  };
  if (withState) {
    tree['workspace-state.json'] = buildWorkspaceStateJson();
  }
  return tree;
}

async function connectBackend(
  options: { readonly withState?: boolean } = {},
): Promise<FsWorkspaceBackend> {
  const root = createVirtualFsRoot(buildWorkspaceTree(options), 'VirtualWebclip');
  return FsWorkspaceBackend.connect(root);
}

/** Waits until the background content index reports final completeness. */
async function waitForIndex(backend: FsWorkspaceBackend): Promise<void> {
  await vi.waitFor(
    async () => {
      const page = await backend.queryItemsPage({ nav: 'all', search: '', sort: 'saved-desc' });
      expect(page.completeness).toBe('final');
    },
    { timeout: 5000, interval: 20 },
  );
}

/** Stubs URL.createObjectURL/revokeObjectURL with tracking arrays (jsdom has no blob URLs). */
function stubObjectUrls(tracking: { objectUrls: string[]; revokedUrls: string[] }): void {
  tracking.objectUrls.length = 0;
  tracking.revokedUrls.length = 0;
  vi.stubGlobal(
    'URL',
    Object.assign(URL, {
      createObjectURL: vi.fn(() => {
        const url = `blob:mock-${tracking.objectUrls.length}`;
        tracking.objectUrls.push(url);
        return url;
      }),
      revokeObjectURL: vi.fn((url: string) => {
        tracking.revokedUrls.push(url);
      }),
    }),
  );
}

describe('REQ-DUAL-03c FsWorkspaceBackend — Slice 3.2A read-only workspace connection', () => {
  const objectUrls: string[] = [];
  const revokedUrls: string[] = [];

  beforeEach(() => {
    stubObjectUrls({ objectUrls, revokedUrls });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('catalog + workspace-state reading', () => {
    it('lists items with catalog metadata merged with workspace-state.json mutable state', async () => {
      const backend = await connectBackend();
      const page = await backend.queryItemsPage({ nav: 'all', search: '', sort: 'saved-desc' });
      const ids = page.items.map((e) => e.item.id);
      expect(ids).toContain(HTML_ID);
      expect(ids).toContain(IMAGE_ID);
      expect(ids).toContain(LINKONLY_ID);
      expect(ids).toContain(LEGACY_ID);
      expect(ids).toContain(BUNDLE_ID);
      expect(page.totalCount).toBe(6); // corrupt JSONL line skipped, evil record still listed

      const html = page.items.find((e) => e.item.id === HTML_ID)?.item;
      expect(html).toBeDefined();
      expect(html?.saved).toBe('2026-10-31');
      expect(html?.updated).toBe('2026-11-02');
      expect(html?.size).toBe(formatSizeLabel(421888));
      expect(html?.collection).toBe('Rust');
      expect(html?.tags).toEqual(['sqlite', 'rust']);
      expect(html?.unread).toBe(true);
      expect(html?.fav).toBe(true);
      expect(html?.path).toBe(HTML_DIR);
      expect(html?.fileStem).toBe('sqlite-fts5');
      expect(html?.format).toBe('html');

      const legacy = page.items.find((e) => e.item.id === LEGACY_ID)?.item;
      expect(legacy?.fav).toBe(true);
      expect(legacy?.linkOnly).toBe(true);
      backend.dispose();
    });

    it('exposes the workspace-state.json collection tree via listCollections', async () => {
      const backend = await connectBackend();
      const cols = await backend.listCollections();
      const flat = cols.flatMap((c) => [c, ...c.children]);
      expect(flat.map((c) => c.name)).toEqual(
        expect.arrayContaining(['未分類', '開発', 'Rust', 'Web']),
      );
      backend.dispose();
    });

    it('rebuilds the nested tree from flat SQL-mirroring rows ordered by sort_order', async () => {
      const backend = await connectBackend();
      const cols = await backend.listCollections();
      const dev = cols.find((c) => c.id === 'dev');
      // Flat rows with parent_id nest correctly, ordered by sort_order then id.
      expect(dev?.children.map((c) => c.id)).toEqual(['dev-rust', 'dev-web']);
      // Roots: unsorted (sort_order 0) before dev (sort_order 1).
      expect(cols.map((c) => c.id)).toEqual(['unsorted', 'dev']);
      backend.dispose();
    });

    it('resolves collection_id through the tree and falls back for unknown ids', async () => {
      const backend = await connectBackend();
      // HTML_ID points at the nested dev-rust row — the domain carries the resolved NAME.
      const html = await backend.getItem(HTML_ID);
      expect(html?.collection).toBe('Rust');
      const image = await backend.getItem(IMAGE_ID);
      expect(image?.collection).toBe('開発');
      backend.dispose();

      // Unknown collection_id degrades to 未分類 (mirroring ON DELETE SET DEFAULT).
      const tree = buildWorkspaceTree();
      const state = JSON.parse(tree['workspace-state.json'] as string) as {
        items: Record<string, unknown>;
      };
      state.items[IMAGE_ID] = { collection_id: 'ghost-collection' };
      tree['workspace-state.json'] = JSON.stringify(state);
      const backend2 = await FsWorkspaceBackend.connect(createVirtualFsRoot(tree));
      const orphan = await backend2.getItem(IMAGE_ID);
      expect(orphan?.collection).toBe('未分類');
      backend2.dispose();
    });

    it('re-roots cyclic or self-referencing collections instead of dropping them', async () => {
      const tree = buildWorkspaceTree();
      const state = JSON.parse(tree['workspace-state.json'] as string) as {
        collections: Record<string, unknown>[];
      };
      // a↔b cycle plus a self-parented row — all must survive as top-level nodes.
      state.collections.push(
        { id: 'cyc-a', name: '循環A', parent_id: 'cyc-b', sort_order: 2, is_system: false },
        { id: 'cyc-b', name: '循環B', parent_id: 'cyc-a', sort_order: 3, is_system: false },
        { id: 'self-p', name: '自己参照', parent_id: 'self-p', sort_order: 4, is_system: false },
      );
      tree['workspace-state.json'] = JSON.stringify(state);
      const backend = await FsWorkspaceBackend.connect(createVirtualFsRoot(tree));
      const cols = await backend.listCollections();
      const names = cols.map((c) => c.name);
      expect(names).toContain('循環A');
      expect(names).toContain('循環B');
      expect(names).toContain('自己参照');
      backend.dispose();
    });

    it('starts up cleanly without workspace-state.json using safe defaults', async () => {
      const backend = await connectBackend({ withState: false });
      const cols = await backend.listCollections();
      expect(cols.some((c) => c.id === 'unsorted')).toBe(true);
      const page = await backend.queryItemsPage({ nav: 'all', search: '', sort: 'saved-desc' });
      expect(page.totalCount).toBe(6);
      const html = page.items.find((e) => e.item.id === HTML_ID)?.item;
      expect(html?.collection).toBe('未分類');
      expect(html?.tags).toEqual([]);
      expect(html?.unread).toBe(true);
      expect(html?.fav).toBe(false);
      backend.dispose();
    });

    it('survives a corrupt workspace-state.json by falling back to defaults', async () => {
      const tree = buildWorkspaceTree();
      tree['workspace-state.json'] = '{{{not json';
      const backend = await FsWorkspaceBackend.connect(createVirtualFsRoot(tree));
      const page = await backend.queryItemsPage({ nav: 'all', search: '', sort: 'saved-desc' });
      expect(page.totalCount).toBe(6);
      backend.dispose();
    });
  });

  describe('paging, sorting, search and nav counts (shared query engine)', () => {
    it('pages with limit/offset/hasMore and sorts by saved-desc', async () => {
      const backend = await connectBackend();
      const page1 = await backend.queryItemsPage({
        nav: 'all',
        search: '',
        sort: 'saved-desc',
        offset: 0,
        limit: 2,
      });
      expect(page1.items).toHaveLength(2);
      expect(page1.totalCount).toBe(6);
      expect(page1.hasMore).toBe(true);
      expect(page1.items[0]?.item.id).toBe(HTML_ID); // newest first
      const page2 = await backend.queryItemsPage({
        nav: 'all',
        search: '',
        sort: 'saved-desc',
        offset: 2,
        limit: 2,
      });
      expect(page2.items.map((e) => e.item.id)).not.toContain(HTML_ID);
      backend.dispose();
    });

    it('matches title/body/tag/collection/quote/note free text once indexing completes', async () => {
      const backend = await connectBackend();
      await waitForIndex(backend);

      const byBody = await backend.queryItemsPage({
        nav: 'all',
        search: '取りこぼします',
        sort: 'saved-desc',
      });
      expect(byBody.items.map((e) => e.item.id)).toEqual([HTML_ID]);

      const byTag = await backend.queryItemsPage({
        nav: 'all',
        search: 'tag:sqlite',
        sort: 'saved-desc',
      });
      expect(byTag.items.map((e) => e.item.id)).toEqual([HTML_ID]);

      const byQuote = await backend.queryItemsPage({
        nav: 'all',
        search: '色の引用テキスト',
        sort: 'saved-desc',
      });
      expect(byQuote.items.map((e) => e.item.id)).toEqual([HTML_ID]);

      const byNote = await backend.queryItemsPage({
        nav: 'all',
        search: '容量見積もりを残す',
        sort: 'saved-desc',
      });
      expect(byNote.items.map((e) => e.item.id)).toEqual([HTML_ID]);

      const byLinkOnlyNote = await backend.queryItemsPage({
        nav: 'all',
        search: '後で読む',
        sort: 'saved-desc',
      });
      expect(byLinkOnlyNote.items.map((e) => e.item.id)).toEqual([LINKONLY_ID]);
      backend.dispose();
    });

    it('reports provisional completeness while the content index is still building', async () => {
      const backend = await connectBackend();
      const page = await backend.queryItemsPage({ nav: 'all', search: '', sort: 'saved-desc' });
      if (page.completeness === 'provisional') {
        expect(page.provisionalReason).toBe('body-index-pending');
      }
      await waitForIndex(backend);
      backend.dispose();
    });

    it('computes nav counts for all/unread/fav/noted/collections/tags/colors', async () => {
      const backend = await connectBackend();
      await waitForIndex(backend);
      const counts = await backend.getNavCounts();
      expect(counts.all).toBe(6);
      expect(counts.unread).toBe(2); // html + evil
      expect(counts.fav).toBe(2); // html + legacy
      expect(counts.noted).toBe(2); // html clip note + link-only note
      const rustCol = Object.keys(counts.collections).find((k) => k === 'dev-rust');
      expect(rustCol).toBeDefined();
      expect(counts.collections['dev-rust']).toBe(1);
      expect(counts.tags.sqlite).toBe(1);
      expect(counts.colors.yellow).toBe(1); // html item has all 12 colors
      expect(counts.colors.brown).toBe(1);
      backend.dispose();
    });

    it('filters nav views: unread, fav, noted, col-*, tag-*, color-*', async () => {
      const backend = await connectBackend();
      await waitForIndex(backend);
      const unread = await backend.queryItemsPage({
        nav: 'unread',
        search: '',
        sort: 'saved-desc',
      });
      expect(unread.items.map((e) => e.item.id).sort()).toEqual([EVIL_ID, HTML_ID].sort());
      const noted = await backend.queryItemsPage({ nav: 'noted', search: '', sort: 'saved-desc' });
      expect(noted.items.map((e) => e.item.id).sort()).toEqual([HTML_ID, LINKONLY_ID].sort());
      const colRust = await backend.queryItemsPage({
        nav: 'col-dev-rust',
        search: '',
        sort: 'saved-desc',
      });
      expect(colRust.items.map((e) => e.item.id)).toEqual([HTML_ID]);
      const tagPhoto = await backend.queryItemsPage({
        nav: 'tag-photo',
        search: '',
        sort: 'saved-desc',
      });
      expect(tagPhoto.items.map((e) => e.item.id)).toEqual([IMAGE_ID]);
      const colorGreen = await backend.queryItemsPage({
        nav: 'color-green',
        search: '',
        sort: 'saved-desc',
      });
      expect(colorGreen.items.map((e) => e.item.id).sort()).toEqual([HTML_ID, LINKONLY_ID].sort());
      backend.dispose();
    });

    it('supports queryItemIds / findItemPositionsInQuery / getItemsByIds / searchLinkCandidates', async () => {
      const backend = await connectBackend();
      const ids = await backend.queryItemIds({
        nav: 'all',
        search: '',
        sort: 'saved-desc',
        limit: 3,
      });
      expect(ids).toHaveLength(3);
      const positions = await backend.findItemPositionsInQuery(
        { nav: 'all', search: '', sort: 'saved-desc' },
        [IMAGE_ID],
      );
      expect(positions[0]).not.toBeNull();
      const byIds = await backend.getItemsByIds([HTML_ID]);
      expect(byIds[0]?.id).toBe(HTML_ID);
      const candidates = await backend.searchLinkCandidates(IMAGE_ID, 'SQLite');
      expect(candidates.map((c) => c.id)).toContain(HTML_ID);
      // already-linked targets are excluded
      const excluded = await backend.searchLinkCandidates(HTML_ID, '夕景');
      expect(excluded.map((c) => c.id)).not.toContain(IMAGE_ID);
      backend.dispose();
    });
  });

  describe('lazy detail reading', () => {
    it('getItem returns article.md as the body for html clips', async () => {
      const backend = await connectBackend();
      const item = await backend.getItem(HTML_ID);
      expect(item?.body).toBe(ARTICLE_BODY);
      expect(item?.title).toBe('SQLite FTS5 trigram で日本語全文検索を組む');
      backend.dispose();
    });

    it('getOriginalHtml returns original.html bytes for html clips', async () => {
      const backend = await connectBackend();
      expect(await backend.getOriginalHtml(HTML_ID)).toBe(ORIGINAL_HTML);
      backend.dispose();
    });

    it('getNote reads the companion note with the disk H1 header stripped', async () => {
      const backend = await connectBackend();
      expect(await backend.getNote(HTML_ID)).toBe(NOTE_BODY);
      expect(await backend.getNote(LINKONLY_ID)).toBe(LINKONLY_NOTE);
      expect(await backend.getNote(IMAGE_ID)).toBe('');
      backend.dispose();
    });

    it('getMarkers parses all 12 colors with inline quote memos', async () => {
      const backend = await connectBackend();
      const markers = await backend.getMarkers(HTML_ID);
      expect(markers).toHaveLength(12);
      const colors = markers.map((m) => m.color);
      for (const color of MARKER_COLORS_12) {
        expect(colors).toContain(color);
      }
      const blue = markers.find((m) => m.color === 'blue');
      expect(blue?.note).toBe('青マーカーへのインラインメモ');
      expect(blue?.quote).toContain('blue 色の引用テキスト');
      backend.dispose();
    });

    it('reads link-only quotations from the TD-12 canonical quotes/<id>/ location', async () => {
      const backend = await connectBackend();
      const markers = await backend.getMarkers(LINKONLY_ID);
      expect(markers).toHaveLength(1);
      expect(markers[0]?.color).toBe('green');
      expect(markers[0]?.note).toBe('緑マーカーのメモ');
      backend.dispose();
    });

    it('reads pre-TD-12 quotations from the legacy notes/<id>/ compatibility location', async () => {
      const backend = await connectBackend();
      const markers = await backend.getMarkers(LEGACY_ID);
      expect(markers).toHaveLength(1);
      expect(markers[0]?.color).toBe('red');
      expect(markers[0]?.quote).toContain('pre-TD-12 配置の引用');
      backend.dispose();
    });

    it('getBundleChildren returns catalog children in stable order', async () => {
      const backend = await connectBackend();
      const children = await backend.getBundleChildren(BUNDLE_ID);
      expect(children).toHaveLength(1);
      expect(children[0]?.id).toBe(BUNDLE_CHILD_ID);
      expect(children[0]?.title).toBe('子ページ A');
      expect(children[0]?.fileRelPath).toBe(`${BUNDLE_DIR}child-a.html`);
      expect(children[0]?.headings).toEqual(['見出し1']);
      backend.dispose();
    });

    it('getItemLinks resolves outgoing and backlinks from workspace-state itemLinks', async () => {
      const backend = await connectBackend();
      const outgoing = await backend.getItemLinks(HTML_ID);
      expect(outgoing.outgoing.map((l) => l.id)).toEqual([IMAGE_ID]);
      const backlinks = await backend.getItemLinks(IMAGE_ID);
      expect(backlinks.backlinks.map((l) => l.id)).toEqual([HTML_ID]);
      backend.dispose();
    });

    it('exportBackup settles indexing then snapshots items/notes/markers/links faithfully', async () => {
      const backend = await connectBackend();
      const backup = await backend.exportBackup();
      expect(backup.snapshotJson).toBeDefined();
      const snapshot = JSON.parse(backup.snapshotJson ?? '{}') as {
        schema: number;
        items: readonly { id: string }[];
        notes: Record<string, string>;
        markers: readonly { itemId: string; color: string }[];
        links: readonly [string, string][];
        collections: readonly { id: string; children: readonly { id: string }[] }[];
      };
      expect(snapshot.schema).toBe(1);
      expect(snapshot.items).toHaveLength(6);
      // Companion content must be complete — never a partial mid-indexing snapshot.
      expect(Object.keys(snapshot.notes).length).toBeGreaterThan(0);
      expect(snapshot.markers.some((m) => m.itemId === HTML_ID)).toBe(true);
      expect(snapshot.links).toContainEqual([HTML_ID, IMAGE_ID]);
      const dev = snapshot.collections.find((c) => c.id === 'dev');
      expect(dev?.children.map((c) => c.id)).toEqual(['dev-rust', 'dev-web']);
      expect(backup.sizeBytes).toBeGreaterThan(0);
      backend.dispose();
    });
  });

  describe('image originals via temporary ObjectURL (ADR-16: never persisted to IndexedDB)', () => {
    it('exposes a blob ObjectURL on image items and revokes it on dispose()', async () => {
      const backend = await connectBackend();
      const item = await backend.getItem(IMAGE_ID);
      expect(item?.coverUrl).toMatch(/^blob:mock-/);
      expect(objectUrls.length).toBeGreaterThan(0);
      backend.dispose();
      for (const url of objectUrls) {
        expect(revokedUrls).toContain(url);
      }
    });

    it('revokes the previous item ObjectURL when a different item original is requested', async () => {
      const backend = await connectBackend();
      const first = await backend.getItem(IMAGE_ID);
      const firstUrl = first?.coverUrl;
      expect(firstUrl).toMatch(/^blob:/);
      // Switching the selection to another image-bearing item releases the first URL.
      await backend.getItem(HTML_ID);
      expect(revokedUrls).toContain(firstUrl);
      backend.dispose();
    });
  });

  describe('fail-closed path traversal protection', () => {
    it('splitSafeRelativePath rejects traversal, absolute, backslash and drive-letter paths', () => {
      expect(splitSafeRelativePath('../outside.txt')).toBeNull();
      expect(splitSafeRelativePath('a/../../b')).toBeNull();
      expect(splitSafeRelativePath('/etc/passwd')).toBeNull();
      expect(splitSafeRelativePath('a\\b')).toBeNull();
      expect(splitSafeRelativePath('C:\\Windows\\x')).toBeNull();
      expect(splitSafeRelativePath('a//b')).toBeNull();
      expect(splitSafeRelativePath('./x')).toBeNull();
      expect(splitSafeRelativePath('')).toBeNull();
      expect(splitSafeRelativePath('clips/2026/10/31/item/')).toEqual([
        'clips',
        '2026',
        '10',
        '31',
        'item',
      ]);
    });

    it('never resolves content outside the workspace for malicious catalog paths', async () => {
      const backend = await connectBackend();
      const evil = await backend.getItem(EVIL_ID);
      expect(evil).not.toBeNull();
      expect(evil?.body ?? '').toBe('');
      expect(await backend.getOriginalHtml(EVIL_ID)).toBeNull();
      expect(await backend.getNote(EVIL_ID)).toBe('');
      expect(await backend.getMarkers(EVIL_ID)).toEqual([]);
      backend.dispose();
    });
  });

  describe('capabilities', () => {
    // Slice 3.2B spec change: the read-only boundary intentionally moved — persistent
    // writes are now implemented (covered exhaustively in fs-workspace-write.test.ts).
    it('rejects writes after dispose instead of silent no-ops', async () => {
      const backend = await connectBackend();
      backend.dispose();
      await expect(backend.saveNote(HTML_ID, 'x')).rejects.toThrow();
      await expect(
        backend.upsertMarker({
          id: 'mk-x',
          itemId: HTML_ID,
          order: 10,
          color: 'yellow',
          quote: 'q',
          anchor: '',
          created: '',
        }),
      ).rejects.toThrow();
    });

    it('reports singlehtml-fs capabilities per the runtime matrix', async () => {
      const backend = await connectBackend();
      const caps = backend.capabilities();
      expect(caps.runtime).toBe('singlehtml-fs');
      expect(caps.canOpenLocalFolder).toBe(true);
      expect(caps.canRevealInFileManager).toBe(false);
      expect(caps.canOpenExternalEditor).toBe(false);
      expect(caps.canWatchFilesystem).toBe(false);
      backend.dispose();
    });

    it('MemoryBackend canOpenLocalFolder reflects showDirectoryPicker availability', () => {
      const backend = new MemoryBackend();
      // jsdom has no showDirectoryPicker → unsupported.
      expect(backend.capabilities().canOpenLocalFolder).toBe(false);
      const w = window as unknown as { showDirectoryPicker?: unknown };
      w.showDirectoryPicker = () => Promise.resolve(null);
      try {
        expect(backend.capabilities().canOpenLocalFolder).toBe(true);
      } finally {
        delete w.showDirectoryPicker;
      }
    });
  });
});

/**
 * Rewrites a fixture tree's catalog records through `mutate`, preserving corrupt fixture
 * lines verbatim — the fixture intentionally contains one unparseable line, so naive
 * JSON.parse-everything helpers crash before the backend ever runs.
 */
function rewriteCatalogRecords(
  tree: VirtualFsDir,
  mutate: (records: Record<string, unknown>[]) => void,
): VirtualFsDir {
  const rawLines = (tree['catalog.jsonl'] as string).split('\n').filter((l) => l.trim().length > 0);
  const records: Record<string, unknown>[] = [];
  const slots: (string | null)[] = [];
  for (const line of rawLines) {
    try {
      records.push(JSON.parse(line) as Record<string, unknown>);
      slots.push(null);
    } catch {
      slots.push(line);
    }
  }
  mutate(records);
  // Mutated records serialize in their (possibly re-ordered/extended) sequence; corrupt
  // fixture lines survive verbatim at the end — they are unparseable either way, so their
  // position never affects record semantics.
  const corruptLines = slots.filter((slot): slot is string => slot !== null);
  tree['catalog.jsonl'] = [...records.map((r) => JSON.stringify(r)), ...corruptLines].join('\n');
  return tree;
}

describe('PR20 review hardening: catalog validation + duplicate ids (Fix 1)', () => {
  function catalogWithOverrides(
    overrides: (records: Record<string, unknown>[]) => void,
  ): VirtualFsDir {
    return rewriteCatalogRecords(buildWorkspaceTree(), overrides);
  }

  it('survives a non-array children field without crashing the connection', async () => {
    const tree = catalogWithOverrides((records) => {
      const bundle = records.find((r) => r.format === 'bundle');
      if (bundle) bundle.children = { not: 'an array' };
    });
    const backend = await FsWorkspaceBackend.connect(createVirtualFsRoot(tree));
    const children = await backend.getBundleChildren(BUNDLE_ID);
    expect(children).toEqual([]);
    const page = await backend.queryItemsPage({ nav: 'all', search: '', sort: 'saved-desc' });
    expect(page.totalCount).toBe(6);
    backend.dispose();
  });

  it('drops null entries and children missing required fields, keeping valid siblings', async () => {
    const tree = catalogWithOverrides((records) => {
      const bundle = records.find((r) => r.format === 'bundle');
      if (bundle) {
        bundle.children = [
          null,
          { id: 'broken-child', title: 'no file_rel_path' },
          {
            id: 'wc-20261027-0700-c1',
            title: 'バンドル子ページ',
            url: 'https://example.com/child',
            host: 'example.com',
            file_rel_path: `${BUNDLE_DIR}child-a.html`,
            saved_at: '2026-10-27T07:00:00Z',
            updated_at: '2026-10-27T07:00:00Z',
            size_bytes: 100,
            excerpt: 'x',
            headings: 'not-an-array',
          },
        ];
      }
    });
    const backend = await FsWorkspaceBackend.connect(createVirtualFsRoot(tree));
    const children = await backend.getBundleChildren(BUNDLE_ID);
    expect(children.map((c) => c.id)).toEqual([BUNDLE_CHILD_ID]);
    expect(children[0]?.headings).toEqual([]);
    backend.dispose();
  });

  it('never throws on type-garbled scalar fields', async () => {
    const tree = catalogWithOverrides((records) => {
      const html = records.find((r) => r.id === HTML_ID);
      if (html) {
        html.format = 42;
        html.size_bytes = 'huge';
        html.pages = 'many';
        html.duration_sec = 'long';
        html.cover_url = 7;
        html.cover_path = false;
      }
    });
    const backend = await FsWorkspaceBackend.connect(createVirtualFsRoot(tree));
    const item = await backend.getItem(HTML_ID);
    expect(item).not.toBeNull();
    expect(item?.format).toBe('html');
    backend.dispose();
  });

  it('applies last-write-wins for duplicate ids so list and itemsById stay consistent', async () => {
    const tree = catalogWithOverrides((records) => {
      const first = records.find((r) => r.id === HTML_ID);
      if (first) {
        records.push({ ...first, title: 'duplicate-last-wins-title' });
      }
    });
    const backend = await FsWorkspaceBackend.connect(createVirtualFsRoot(tree));
    const page = await backend.queryItemsPage({ nav: 'all', search: '', sort: 'saved-desc' });
    // The duplicate collapses to a single logical item carrying the LAST record's title.
    expect(page.totalCount).toBe(6);
    expect(page.items.filter((e) => e.item.id === HTML_ID)).toHaveLength(1);
    const item = await backend.getItem(HTML_ID);
    expect(item?.title).toBe('duplicate-last-wins-title');
    backend.dispose();
  });
});

describe('PR20 review hardening: image ObjectURL generation guard (Fix 2)', () => {
  const objectUrls: string[] = [];
  const revokedUrls: string[] = [];
  beforeEach(() => {
    stubObjectUrls({ objectUrls, revokedUrls });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('a stale image read never revokes the current item ObjectURL', async () => {
    // Turn the html item into a second image so both selections vend ObjectURLs.
    const tree = rewriteCatalogRecords(buildWorkspaceTree(), (records) => {
      const htmlRec = records.find((r) => r.id === HTML_ID);
      if (htmlRec) htmlRec.format = 'image';
    });
    // Give image A a real original file too.
    const clips = tree.clips as VirtualFsDir;
    const y2026 = clips['2026'] as VirtualFsDir;
    const m10 = y2026['10'] as VirtualFsDir;
    const d31 = m10['31'] as VirtualFsDir;
    const htmlDirEntry = d31['wc-20261031-0142-sqlite-fts5'] as VirtualFsDir;
    htmlDirEntry['original.png'] = PNG_BYTES;

    // Wrap the virtual root so reads of image A's original.png hang until released.
    const inner = createVirtualFsRoot(tree);
    type Handle = {
      name: string;
      getDirectoryHandle(n: string): Promise<Handle>;
      getFileHandle(n: string): Promise<{ name: string; getFile(): Promise<File> }>;
      removeEntry?(n: string, o?: { recursive?: boolean }): Promise<void>;
    };
    let gateResolve: (f: File) => void = () => undefined;
    const wrap = (node: Handle, path: string): Handle => ({
      name: node.name,
      getDirectoryHandle: async (n: string) =>
        wrap(await node.getDirectoryHandle(n), `${path}${n}/`),
      getFileHandle: async (n: string) => {
        const fh = await node.getFileHandle(n);
        const fullPath = `${path}${n}`;
        return {
          name: fh.name,
          getFile: () => {
            if (fullPath === `${HTML_DIR}original.png`) {
              return new Promise<File>((resolve) => {
                gateResolve = resolve;
              });
            }
            return fh.getFile();
          },
          // Write surface pass-through: the wrapper only intercepts reads.
          createWritable: () =>
            (fh as unknown as { createWritable(): Promise<unknown> }).createWritable(),
        };
      },
      removeEntry: (n: string, o?: { recursive?: boolean }) =>
        (
          node as unknown as { removeEntry(x: string, y?: { recursive?: boolean }): Promise<void> }
        ).removeEntry(n, o),
    });

    const backend = await FsWorkspaceBackend.connect(
      wrap(
        inner as unknown as Handle,
        '',
      ) as unknown as import('../src/adapters/fs/fsTypes').FsDirectoryHandleLite,
    );
    // Kick off image A (hangs inside getFile), then navigate to image B which completes.
    const promiseA = backend.getItem(HTML_ID);
    await new Promise((r) => setTimeout(r, 20));
    const itemB = await backend.getItem(IMAGE_ID);
    expect(itemB?.coverUrl).toMatch(/^blob:mock-/);
    const urlB = itemB?.coverUrl ?? '';
    // Image A's read finishes AFTER B is already the live selection.
    gateResolve(new File([PNG_BYTES.slice().buffer as ArrayBuffer], 'original.png'));
    await promiseA;
    // B's URL must still be live — the stale A completion revoked nothing.
    expect(revokedUrls).not.toContain(urlB);
    backend.dispose();
  });
});

describe('PR20 review hardening: search normalization + query caching (Fix 3)', () => {
  it('reuses normalized search fields across repeated identical queries', async () => {
    const backend = await connectBackend();
    await waitForIndex(backend);
    const spy = vi.spyOn(
      FsWorkspaceBackend.prototype as unknown as {
        getSearchFields: (...args: never[]) => unknown;
      },
      'getSearchFields',
    );
    const query = { nav: 'all' as const, search: 'trigram', sort: 'saved-desc' as const };
    await backend.queryItemsPage(query);
    await backend.queryItemsPage(query);
    await backend.queryItemIds(query);
    // With caching, repeated identical queries do not rebuild normalized fields at all.
    expect(spy.mock.calls.length).toBeLessThanOrEqual(6);
    spy.mockRestore();
    backend.dispose();
  });

  it('search hits newly indexed body content after indexing completes', async () => {
    const backend = await connectBackend();
    await waitForIndex(backend);
    const hit = await backend.queryItemsPage({
      nav: 'all',
      search: '部分一致',
      sort: 'saved-desc',
    });
    expect(hit.items.some((e) => e.item.id === HTML_ID)).toBe(true);
    backend.dispose();
  });
});

describe('PR20 review hardening: cover_path resolution + path normalization (Fix 5)', () => {
  const objectUrls: string[] = [];
  const revokedUrls: string[] = [];
  beforeEach(() => {
    stubObjectUrls({ objectUrls, revokedUrls });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function treeWithImageCover(coverPathValue: string, pathOverride?: string): VirtualFsDir {
    return rewriteCatalogRecords(buildWorkspaceTree(), (records) => {
      const img = records.find((r) => r.id === IMAGE_ID);
      if (img) {
        img.cover_path = coverPathValue;
        if (pathOverride !== undefined) img.path = pathOverride;
      }
    });
  }

  it('reads body/companions/image for items whose catalog path lacks the trailing slash', async () => {
    const tree = rewriteCatalogRecords(buildWorkspaceTree(), (records) => {
      for (const rec of records) {
        if (typeof rec.path === 'string' && rec.path.endsWith('/')) {
          rec.path = rec.path.slice(0, -1);
        }
      }
    });
    const backend = await FsWorkspaceBackend.connect(createVirtualFsRoot(tree));
    await waitForIndex(backend);
    const item = await backend.getItem(HTML_ID);
    expect(item?.body).toContain('日本語は語の区切り');
    const note = await backend.getNote(HTML_ID);
    expect(note.length).toBeGreaterThan(0);
    const image = await backend.getItem(IMAGE_ID);
    expect(image?.coverUrl).toMatch(/^blob:mock-/);
    backend.dispose();
  });

  it('resolves a clip-relative cover_path (custom-cover.png) inside the clip directory', async () => {
    const tree = treeWithImageCover('custom-cover.png');
    const clips = tree.clips as VirtualFsDir;
    const y2026 = clips['2026'] as VirtualFsDir;
    const m10 = y2026['10'] as VirtualFsDir;
    const d30 = m10['30'] as VirtualFsDir;
    const imgDir = d30['wc-20261030-0911-sunset-photo'] as VirtualFsDir;
    imgDir['custom-cover.png'] = PNG_BYTES;
    // Remove the probed originals so ONLY the cover path can produce the URL.
    delete imgDir['original.png'];
    const backend = await FsWorkspaceBackend.connect(createVirtualFsRoot(tree));
    const image = await backend.getItem(IMAGE_ID);
    expect(image?.coverUrl).toMatch(/^blob:mock-/);
    backend.dispose();
  });

  it('rejects malicious cover_path values escaping the owning clip', async () => {
    for (const evil of [
      'workspace-state.json',
      `${HTML_DIR}original.html`,
      `../10/31/wc-20261031-0142-sqlite-fts5/original.html`,
      'clips/2026/10/30/wc-20261030-0911-sunset-photo/sub/cover.png',
    ]) {
      const tree = treeWithImageCover(evil);
      const clips = tree.clips as VirtualFsDir;
      const y2026 = clips['2026'] as VirtualFsDir;
      const m10 = y2026['10'] as VirtualFsDir;
      const d30 = m10['30'] as VirtualFsDir;
      const imgDir = d30['wc-20261030-0911-sunset-photo'] as VirtualFsDir;
      delete imgDir['original.png'];
      const backend = await FsWorkspaceBackend.connect(createVirtualFsRoot(tree));
      const image = await backend.getItem(IMAGE_ID);
      expect(image?.coverUrl ?? '').not.toMatch(/^blob:mock-/);
      backend.dispose();
    }
  });

  it('accepts a workspace-relative cover_path inside the owning clip directory', async () => {
    const tree = treeWithImageCover(`${IMAGE_DIR}cover.png`);
    const clips = tree.clips as VirtualFsDir;
    const y2026 = clips['2026'] as VirtualFsDir;
    const m10 = y2026['10'] as VirtualFsDir;
    const d30 = m10['30'] as VirtualFsDir;
    const imgDir = d30['wc-20261030-0911-sunset-photo'] as VirtualFsDir;
    delete imgDir['original.png'];
    const backend = await FsWorkspaceBackend.connect(createVirtualFsRoot(tree));
    const image = await backend.getItem(IMAGE_ID);
    expect(image?.coverUrl).toMatch(/^blob:mock-/);
    backend.dispose();
  });
});
