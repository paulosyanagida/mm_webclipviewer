/**
 * PR #21 review-round regression tests (Codex P1×2/P2×3 + independent findings ×4).
 * Every test here is written RED-first against the defects the reviewers identified.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FsWorkspaceBackend } from '../src/adapters/fs/fsWorkspaceBackend';
import { hashTextDeterministic } from '../src/core/patch/patchMerge';
import type { VirtualFsDir } from './helpers/virtualFs';
import { createVirtualFsRoot, type VirtualFsRoot } from './helpers/virtualFs';

const HTML_ID = 'wc-20261031-0142';
const IMAGE_ID = 'wc-20261030-0911';
const LINKONLY_ID = 'wc-20261029-1000';
const HTML_DIR = 'clips/2026/10/31/wc-20261031-0142-sqlite-fts5/';
const IMAGE_DIR = 'clips/2026/10/30/wc-20261030-0911-sunset-photo/';
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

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

function workspaceTree(): VirtualFsDir {
  return {
    'catalog.jsonl': `${[
      catalogLine({
        id: HTML_ID,
        title: 'SQLite FTS5 trigram',
        url: 'https://zenn.dev/example/articles/sqlite-fts5',
        host: 'zenn.dev',
        format: 'html',
        path: HTML_DIR,
        file_stem: 'sqlite-fts5',
        excerpt: 'trigram 索引の記事',
      }),
      catalogLine({
        id: IMAGE_ID,
        title: '夕景の写真',
        url: 'https://photos.example/sunset',
        host: 'photos.example',
        format: 'image',
        path: IMAGE_DIR,
        file_stem: 'sunset-photo',
        cover_path: 'original.png',
      }),
      catalogLine({
        id: LINKONLY_ID,
        title: 'リンクのみ記事',
        url: 'https://example.com/linkonly',
        host: 'example.com',
        link_only: true,
        file_stem: 'linkonly',
      }),
    ].join('\n')}\n`,
    clips: {
      '2026': {
        '10': {
          '31': {
            'wc-20261031-0142-sqlite-fts5': {
              'article.md': '記事本文の Markdown。',
              'original.html': '<article><h1>SQLite FTS5 trigram</h1></article>',
            },
          },
          '30': {
            'wc-20261030-0911-sunset-photo': {
              'original.png': PNG_BYTES,
            },
          },
        },
      },
    },
  };
}

async function connectPair(
  tree: VirtualFsDir,
): Promise<{ backend: FsWorkspaceBackend; root: VirtualFsRoot }> {
  const root = createVirtualFsRoot(tree, 'ReviewWS');
  const backend = await FsWorkspaceBackend.connect(root);
  return { backend, root };
}

beforeEach(() => {
  vi.useRealTimers();
  let seq = 0;
  vi.stubGlobal(
    'URL',
    Object.assign(URL, {
      createObjectURL: vi.fn(() => `blob:mock-${++seq}`),
      revokeObjectURL: vi.fn(() => undefined),
    }),
  );
});

describe('Fix 1: external note edit detection + ADR-09 first-write protection', () => {
  it('checkExternalNoteChange re-reads the DISK file even when the note is cached', async () => {
    const { backend, root } = await connectPair(workspaceTree());
    await backend.saveNote(HTML_ID, 'viewer baseline');
    const baseHash = hashTextDeterministic('viewer baseline');
    // External edit behind the backend's back — cache still holds the old note.
    root.controls.writeExternal(
      `${HTML_DIR}sqlite-fts5_note.md`,
      '# SQLite FTS5 trigram_note\n\n外部で書き換えた本文\n',
    );
    const result = await backend.checkExternalNoteChange(HTML_ID, baseHash);
    expect(result.changed).toBe(true);
    expect(result.diskNote).toBe('外部で書き換えた本文');
    backend.dispose();
  });

  it('first saveNote after connect byte-preserves externally written note bytes', async () => {
    const tree = workspaceTree();
    // Seed a note on disk BEFORE connect so the first read materializes the projection.
    const dir = (((tree.clips as VirtualFsDir)['2026'] as VirtualFsDir)['10'] as VirtualFsDir)[
      '31'
    ] as VirtualFsDir;
    (dir['wc-20261031-0142-sqlite-fts5'] as VirtualFsDir)['sqlite-fts5_note.md'] =
      '# SQLite FTS5 trigram_note\n\n接続前のメモ\n';
    const { backend, root } = await connectPair(tree);
    // Load content so the cache materializes, then externally rewrite.
    await backend.getNote(HTML_ID);
    root.controls.writeExternal(
      `${HTML_DIR}sqlite-fts5_note.md`,
      '# SQLite FTS5 trigram_note\n\n外部編集バイト\n',
    );
    // First viewer save must byte-preserve the external content, not silently clobber it.
    await backend.saveNote(HTML_ID, 'viewer overwrite');
    const files = root.controls.listFiles();
    const conflict = files.find((f) => f.includes('_note.conflict-'));
    expect(conflict).toBeDefined();
    expect(root.controls.readRaw(conflict as string)).toBe(
      '# SQLite FTS5 trigram_note\n\n外部編集バイト\n',
    );
    backend.dispose();
  });

  it('first upsertMarker after connect byte-preserves externally edited quotations', async () => {
    const tree = workspaceTree();
    const dir = (((tree.clips as VirtualFsDir)['2026'] as VirtualFsDir)['10'] as VirtualFsDir)[
      '31'
    ] as VirtualFsDir;
    (dir['wc-20261031-0142-sqlite-fts5'] as VirtualFsDir)['sqlite-fts5_quotation.md'] =
      '# SQLite FTS5 trigram_quotation\n\n> 接続前引用\n<!-- wc:id=mk-seed color=blue order=10 -->\n';
    const { backend, root } = await connectPair(tree);
    await backend.getMarkers(HTML_ID);
    root.controls.writeExternal(
      `${HTML_DIR}sqlite-fts5_quotation.md`,
      '# SQLite FTS5 trigram_quotation\n\n> 外部追加分\n<!-- wc:id=mk-ext color=red order=20 -->\n',
    );
    await backend.upsertMarker({
      id: 'mk-new',
      itemId: HTML_ID,
      order: 30,
      color: 'green',
      quote: 'viewer marker',
      anchor: '',
      created: '2026-12-31T00:00:00Z',
    });
    const files = root.controls.listFiles();
    const conflict = files.find((f) => f.includes('_quotation.conflict-'));
    expect(conflict).toBeDefined();
    expect(root.controls.readRaw(conflict as string)).toContain('外部追加分');
    backend.dispose();
  });
});

describe('Fix 2: bundle child file resolution after reconnect', () => {
  it('children resolve originalHtml/body from directory file_rel_path after reconnect', async () => {
    const { backend, root } = await connectPair(workspaceTree());
    const a = await backend.ingestClip({
      title: 'html source',
      url: 'https://example.com/alpha',
      format: 'html',
      body: 'alpha body markdown',
      originalHtml: '<article><h1>alpha</h1></article>',
    });
    const b = await backend.ingestClip({
      title: 'md source',
      url: 'https://example.com/beta',
      format: 'html',
      body: 'beta body markdown',
    });
    const bundle = await backend.createBundle([a.item.id, b.item.id], 'mixed bundle');
    expect(bundle).not.toBeNull();
    backend.dispose();

    const reconnected = await FsWorkspaceBackend.connect(root);
    const children = await reconnected.getBundleChildren((bundle as { id: string }).id);
    expect(children).toHaveLength(2);
    const htmlChild = children.find((c) => c.title === 'html source');
    const mdChild = children.find((c) => c.title === 'md source');
    expect(htmlChild?.originalHtml).toBe('<article><h1>alpha</h1></article>');
    expect(htmlChild?.body).toBe('alpha body markdown');
    expect(mdChild?.body).toBe('beta body markdown');
    reconnected.dispose();
  });
});

describe('Fix 3: collection_id stability across duplicate display names', () => {
  it('state writes preserve the original collection_id row even with same-name siblings', async () => {
    const tree = workspaceTree();
    tree['workspace-state.json'] = JSON.stringify({
      schema: 1,
      updated_at: '2026-10-31T00:00:00Z',
      collections: [
        { id: 'unsorted', name: '未分類', parent_id: null, sort_order: 0, is_system: true },
        { id: 'col-a', name: '調査', parent_id: null, sort_order: 1, is_system: false },
        { id: 'col-b', name: '調査', parent_id: 'col-a', sort_order: 1, is_system: false },
      ],
      items: {
        [HTML_ID]: { collection_id: 'col-b', tags: [], unread: true, fav: false },
      },
      item_links: [],
    });
    const { backend, root } = await connectPair(tree);
    await backend.toggleRead(HTML_ID);
    backend.dispose();

    const stateText = root.controls.readRaw('workspace-state.json') as string;
    const parsed = JSON.parse(stateText) as {
      items: Record<string, { collection_id: string }>;
    };
    expect(parsed.items[HTML_ID]?.collection_id).toBe('col-b');

    const reconnected = await FsWorkspaceBackend.connect(root);
    // Round-trip: the item still reads back inside a 調査 collection — the col-b row.
    const item = await reconnected.getItem(HTML_ID);
    expect(item?.collection).toBe('調査');
    reconnected.dispose();
  });
});

describe('Fix 4: createBundle persists workspace-state and leaves no residue', () => {
  it('bundle collection/tags/fav survive reconnect and source state rows are cleaned', async () => {
    const tree = workspaceTree();
    tree['workspace-state.json'] = JSON.stringify({
      schema: 1,
      updated_at: '2026-10-31T00:00:00Z',
      collections: [
        { id: 'unsorted', name: '未分類', parent_id: null, sort_order: 0, is_system: true },
        { id: 'dev', name: '研究', parent_id: null, sort_order: 1, is_system: false },
      ],
      items: {},
      item_links: [],
    });
    const { backend, root } = await connectPair(tree);
    const a = await backend.ingestClip({
      title: 'bundle src A',
      url: 'https://example.com/ba',
      format: 'html',
      body: 'a body',
    });
    const b = await backend.ingestClip({
      title: 'bundle src B',
      url: 'https://example.com/bb',
      format: 'html',
      body: 'b body',
    });
    await backend.moveItemsToCollection([a.item.id], '研究');
    await backend.addTagToItems([a.item.id], '統合タグ');
    await backend.toggleFav(b.item.id);
    const bundle = await backend.createBundle([a.item.id, b.item.id], 'state bundle');
    expect(bundle).not.toBeNull();
    backend.dispose();

    const reconnected = await FsWorkspaceBackend.connect(root);
    const bundleItem = await reconnected.getItem((bundle as { id: string }).id);
    expect(bundleItem?.collection).toBe('研究');
    expect(bundleItem?.tags).toContain('統合タグ');
    expect(bundleItem?.fav).toBe(true);
    const stateText = root.controls.readRaw('workspace-state.json') as string;
    const parsed = JSON.parse(stateText) as { items: Record<string, unknown> };
    expect(parsed.items[a.item.id]).toBeUndefined();
    expect(parsed.items[b.item.id]).toBeUndefined();
    reconnected.dispose();
  });
});

describe('Fix 5: purgeItems full rollback + dangling link cleanup', () => {
  it('catalog write failure leaves the item in catalog.jsonl and memory intact', async () => {
    const { backend, root } = await connectPair(workspaceTree());
    root.controls.failWritesFor('catalog.jsonl');
    await expect(backend.purgeItems([HTML_ID])).rejects.toThrow();
    root.controls.clearWriteFailures();
    // A subsequent catalog write must still carry the failed-purge item.
    await backend.updateItemUrl(HTML_ID, 'https://example.com/changed');
    const catalogText = root.controls.readRaw('catalog.jsonl') as string;
    expect(catalogText).toContain(HTML_ID);
    expect((await backend.getItem(HTML_ID))?.url).toBe('https://example.com/changed');
    backend.dispose();
  });

  it('state write failure restores items + wireRecords and best-effort restores catalog', async () => {
    const { backend, root } = await connectPair(workspaceTree());
    const catalogBefore = root.controls.readRaw('catalog.jsonl') as string;
    root.controls.failWritesFor('workspace-state.json');
    await expect(backend.purgeItems([HTML_ID])).rejects.toThrow();
    root.controls.clearWriteFailures();
    expect(root.controls.readRaw('catalog.jsonl')).toBe(catalogBefore);
    expect(await backend.getItem(HTML_ID)).not.toBeNull();
    backend.dispose();
  });

  it('successful purge removes dangling links referencing the purged item', async () => {
    const { backend, root } = await connectPair(workspaceTree());
    await backend.addItemLink(HTML_ID, IMAGE_ID);
    await backend.purgeItems([HTML_ID]);
    backend.dispose();
    const stateText = root.controls.readRaw('workspace-state.json') as string;
    const parsed = JSON.parse(stateText) as {
      item_links: { source_id: string; target_id: string }[];
    };
    expect(
      parsed.item_links.filter((l) => l.source_id === HTML_ID || l.target_id === HTML_ID),
    ).toEqual([]);
    const reconnected = await FsWorkspaceBackend.connect(root);
    const links = await reconnected.getItemLinks(IMAGE_ID);
    expect(links.outgoing).toEqual([]);
    expect(links.backlinks).toEqual([]);
    reconnected.dispose();
  });
});

describe('Fix 6: ingest rollback completeness + image ObjectURL invalidation', () => {
  it('update-path state failure restores memory and disk to the pre-update state', async () => {
    const { backend, root } = await connectPair(workspaceTree());
    const before = await backend.getItem(HTML_ID);
    const catalogBefore = root.controls.readRaw('catalog.jsonl') as string;
    root.controls.failWritesFor('workspace-state.json');
    await expect(
      backend.ingestClip({
        title: 'renamed',
        url: 'https://zenn.dev/example/articles/sqlite-fts5',
        format: 'html',
        body: 'new body',
        duplicatePolicy: 'update',
      }),
    ).rejects.toThrow();
    root.controls.clearWriteFailures();
    // Memory must not carry the update.
    const after = await backend.getItem(HTML_ID);
    expect(after?.title).toBe(before?.title);
    // Catalog must be byte-restored.
    expect(root.controls.readRaw('catalog.jsonl')).toBe(catalogBefore);
    backend.dispose();
  });

  it('conflict error leaves no orphan payload and keeps the external catalog intact', async () => {
    const { backend, root } = await connectPair(workspaceTree());
    const original = root.controls.readRaw('catalog.jsonl') as string;
    root.controls.writeExternal('catalog.jsonl', `${original}${catalogLine({ id: 'wc-ext' })}\n`);
    const filesBefore = root.controls.listFiles();
    await expect(
      backend.ingestClip({
        title: 'conflict doomed',
        url: 'https://example.com/doomed-x',
        format: 'html',
        body: 'payload that must be cleaned',
        originalHtml: '<article>x</article>',
      }),
    ).rejects.toThrow();
    // No orphan files from the failed ingest.
    const after = root.controls.listFiles();
    expect(after.filter((f) => !filesBefore.includes(f))).toEqual([]);
    // Externally edited catalog is untouched (no clobber from rollback re-write).
    expect(root.controls.readRaw('catalog.jsonl')).toContain('wc-ext');
    backend.dispose();
  });

  it('image update replaces the ObjectURL so the next read returns new bytes', async () => {
    const { backend } = await connectPair(workspaceTree());
    const first = await backend.getItem(IMAGE_ID);
    const firstUrl = first?.coverUrl;
    expect(firstUrl).toBeDefined();
    const NEW_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9, 9, 9]);
    const result = await backend.ingestClip({
      title: '夕景の写真 v2',
      url: 'https://photos.example/sunset',
      format: 'image',
      fileName: 'sunset.png',
      originalFileBytes: NEW_PNG,
      duplicatePolicy: 'update',
    });
    expect(result.status).toBe('updated');
    const second = await backend.getItem(IMAGE_ID);
    expect(second?.coverUrl).toBeDefined();
    expect(second?.coverUrl).not.toBe(firstUrl);
    backend.dispose();
  });
});

describe('Fix 7: applyPatch cache deep-rollback + precise conflict-file ownership', () => {
  it('conflict file lands in the patching item directory even with duplicate file stems', async () => {
    const tree = workspaceTree();
    const { backend, root } = await connectPair(tree);
    // TRUE duplicate fileStems: same title slug in two different clip directories.
    const first = await backend.ingestClip({
      title: 'shared stem',
      url: 'https://example.com/stem-one',
      format: 'html',
      body: 'first body',
    });
    const second = await backend.ingestClip({
      title: 'shared stem',
      url: 'https://example.com/stem-two',
      format: 'html',
      body: 'second body',
    });
    expect(first.item.fileStem).toBe(second.item.fileStem);
    expect(first.item.id).not.toBe(second.item.id);
    // Locally advance the SECOND clip's note so the patch conflicts there.
    await backend.saveNote(second.item.id, 'locally advanced note');
    const report = await backend.applyPatch({
      schema: 1,
      exportedAt: '2026-12-31T00:00:00Z',
      baseSnapshotAt: '2026-01-01T00:00:00Z',
      sourceRuntime: 'singlehtml-memory',
      items: [
        {
          itemId: second.item.id,
          updatedAt: '2026-12-31T00:00:00Z',
          note: 'パッチ側のメモ',
        },
      ],
    });
    expect(report.conflicts.length).toBeGreaterThan(0);
    const files = root.controls.listFiles();
    const conflict = files.find((f) => f.includes('_note.conflict-'));
    expect(conflict).toBeDefined();
    // The conflict file must live inside the SECOND clip's directory — never the first's.
    expect(conflict).toContain(second.item.path ?? 'unreachable');
    expect(conflict).not.toContain(first.item.path ?? 'unreachable');
    backend.dispose();
  });

  it('state write failure rolls the in-memory cache back to pre-patch values', async () => {
    const tree = workspaceTree();
    const { backend, root } = await connectPair(tree);
    await backend.saveNote(HTML_ID, 'pre-patch note');
    const before = await backend.getNote(HTML_ID);
    expect(before).toBe('pre-patch note');
    root.controls.failWritesFor('workspace-state.json');
    await expect(
      backend.applyPatch({
        schema: 1,
        exportedAt: '2026-12-31T00:00:00Z',
        baseSnapshotAt: '2026-01-01T00:00:00Z',
        sourceRuntime: 'singlehtml-memory',
        items: [
          {
            itemId: HTML_ID,
            updatedAt: '2026-12-31T00:00:00Z',
            tagsAdd: ['patch-tag'],
            // Clean fast-forward note application — the merge MUTATES the shared cache
            // objects in place, which is exactly what the shallow-copy rollback misses.
            note: 'post-patch note',
            baseNoteHash: hashTextDeterministic('pre-patch note'),
          },
        ],
      }),
    ).rejects.toThrow();
    root.controls.clearWriteFailures();
    // Memory must reflect the PRE-patch state — the shallow-copy rollback regression
    // left mutated cache objects in place.
    const item = await backend.getItem(HTML_ID);
    expect(item?.tags).not.toContain('patch-tag');
    expect(await backend.getNote(HTML_ID)).toBe('pre-patch note');
    backend.dispose();
  });
});

describe('Fix 8: pre-TD-12 legacy retirement only preserves truly divergent bytes', () => {
  it('silent retirement when legacy content matches the expected projection', async () => {
    const tree = workspaceTree();
    // Seed link-only item with legacy quotation in pre-TD-12 location.
    const notesDir: VirtualFsDir = {};
    notesDir[LINKONLY_ID] = {
      'linkonly_quotation.md':
        '# リンクのみ記事_quotation\n\n> 旧配置引用\n<!-- wc:id=mk-legacy color=red order=10 -->\n',
    };
    tree.notes = notesDir;
    const { backend, root } = await connectPair(tree);
    // Read through the compatibility path (projection materializes), then write a write
    // whose serialized output MATCHES the legacy content modulo location — retirement must
    // not produce a conflict file because the bytes carry no unmirrored user data.
    await backend.getMarkers(LINKONLY_ID);
    await backend.upsertMarker({
      id: 'mk-legacy',
      itemId: LINKONLY_ID,
      order: 10,
      color: 'red',
      quote: '旧配置引用',
      anchor: '',
      created: '2026-12-31T00:00:00Z',
    });
    const files = root.controls.listFiles();
    expect(
      files.find((f) => f.includes('notes/') && f.includes('_quotation.conflict-')),
    ).toBeUndefined();
    expect(root.controls.readRaw(`notes/${LINKONLY_ID}/linkonly_quotation.md`)).toBeUndefined();
    backend.dispose();
  });
});
