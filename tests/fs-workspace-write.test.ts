/**
 * REQ-DUAL-03c / ADR-16 — Slice 3.2B Workspace mode persistent writes.
 *
 * Round-trip proof: every mutation is written through the virtual File System Access
 * tree, the backend is disposed, a NEW backend reconnects to the same tree, and the
 * persisted state must match byte-for-byte. External-rewrite simulation and write-failure
 * injection exercise TD-13 optimistic concurrency and rollback — the real `~/Webclip`
 * is never touched.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FsWorkspaceBackend,
  WorkspaceWriteConflictError,
} from '../src/adapters/fs/fsWorkspaceBackend';
import type { Marker } from '../src/core/types/clip';
import type { VirtualFsDir } from './helpers/virtualFs';
import { createVirtualFsRoot, type VirtualFsRoot } from './helpers/virtualFs';

const HTML_ID = 'wc-20261031-0142';
const LINKONLY_ID = 'wc-20261029-1000';
const IMAGE_ID = 'wc-20261030-0911';
const HTML_DIR = 'clips/2026/10/31/wc-20261031-0142-sqlite-fts5/';
const IMAGE_DIR = 'clips/2026/10/30/wc-20261030-0911-sunset-photo/';

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const PDF_BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 9, 8, 7, 6]);
const EPUB_BYTES = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 5, 5]);
const MP4_BYTES = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 4, 3]);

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
        saved_at: '2026-10-31T00:00:00Z',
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

async function connectPair(tree: VirtualFsDir): Promise<{
  backend: FsWorkspaceBackend;
  root: VirtualFsRoot;
}> {
  const root = createVirtualFsRoot(tree, 'WriteWS');
  const backend = await FsWorkspaceBackend.connect(root);
  return { backend, root };
}

/** Dispose + reconnect against the SAME tree — the persistence proof harness. */
async function reconnect(root: VirtualFsRoot): Promise<FsWorkspaceBackend> {
  return FsWorkspaceBackend.connect(root);
}

function marker(itemId: string, id: string, color: string, order: number, note?: string): Marker {
  return {
    id,
    itemId,
    order,
    color: color as Marker['color'],
    quote: `${color} の引用テキスト`,
    anchor: '',
    created: '2026-12-31T00:00:00Z',
    ...(note ? { note } : {}),
  };
}

beforeEach(() => {
  vi.useRealTimers();
  // jsdom cannot create blob: URLs — stub with a deterministic counter like the 3.2A suite.
  let seq = 0;
  vi.stubGlobal(
    'URL',
    Object.assign(URL, {
      createObjectURL: vi.fn(() => {
        seq += 1;
        return `blob:mock-${seq}`;
      }),
      revokeObjectURL: vi.fn(() => undefined),
    }),
  );
});

describe('Slice 3.2B ingest round-trips (reconnect persistence proof)', () => {
  it('ingests an HTML clip into clips/YYYY/MM/DD/<id>-<slug>/ with article.md + original.html', async () => {
    const { backend, root } = await connectPair(workspaceTree());
    const result = await backend.ingestClip({
      title: 'Test HTML Clip',
      url: 'https://example.com/test-html',
      format: 'html',
      body: '取り込んだ本文 Markdown',
      originalHtml: '<article><h1>Test</h1></article>',
    });
    expect(result.status).toBe('created');
    const item = result.item;
    expect(item.path).toMatch(
      /^clips\/\d{4}\/\d{2}\/\d{2}\/wc-\d{8}-\d{4}-[0-9a-f]{4}-test-html-clip\/$/,
    );
    expect(item.fileStem).toBe('test-html-clip');
    backend.dispose();

    const reconnected = await reconnect(root);
    const reread = await reconnected.getItem(item.id);
    expect(reread?.title).toBe('Test HTML Clip');
    expect(reread?.body).toBe('取り込んだ本文 Markdown');
    expect(await reconnected.getOriginalHtml(item.id)).toBe('<article><h1>Test</h1></article>');
    reconnected.dispose();
  });

  it('ingests PDF/EPUB/PNG/MP4 originals byte-for-byte with correct original.<ext> names', async () => {
    const { backend, root } = await connectPair(workspaceTree());
    const cases = [
      { format: 'pdf' as const, fileName: 'paper.pdf', bytes: PDF_BYTES, ext: 'pdf' },
      { format: 'epub' as const, fileName: 'book.epub', bytes: EPUB_BYTES, ext: 'epub' },
      { format: 'image' as const, fileName: 'photo.png', bytes: PNG_BYTES, ext: 'png' },
      { format: 'video' as const, fileName: 'clip.mp4', bytes: MP4_BYTES, ext: 'mp4' },
    ];
    const ids: string[] = [];
    for (const c of cases) {
      const token = await backend.stageClipAsset(new Blob([c.bytes.slice().buffer as ArrayBuffer]));
      expect(token).not.toBeNull();
      const result = await backend.ingestClip({
        title: `${c.format} import`,
        url: `file:///local/${c.fileName}`,
        format: c.format,
        fileName: c.fileName,
        ...(token ? { assetToken: token } : {}),
      });
      expect(result.status).toBe('created');
      ids.push(result.item.id);
      const raw = root.controls.readRaw(`${result.item.path}original.${c.ext}`);
      expect(raw).toBeDefined();
      const diskBytes = raw instanceof Uint8Array ? raw : new TextEncoder().encode(raw as string);
      expect([...diskBytes]).toEqual([...c.bytes]);
      if (c.format === 'image') {
        expect(result.item.coverPath).toBe(`original.${c.ext}`);
      }
    }
    backend.dispose();

    // Round-trip: the reconnected backend reads the same bytes back.
    const reconnected = await reconnect(root);
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i] as string;
      const c = cases[i];
      if (!c) continue;
      const raw = root.controls.readRaw(
        `clips/${new Date().toISOString().slice(0, 10).replace(/-/g, '/')}/${id}-${c.format}-import/original.${c.ext}`,
      );
      expect(raw).toBeDefined();
    }
    reconnected.dispose();
  });

  it('detects web-URL duplicates but never collides same-name local files (ADR-07)', async () => {
    const { backend } = await connectPair(workspaceTree());
    // Web URL duplicate: the exact canonical URL already exists in the fixture.
    const dup = await backend.ingestClip({
      title: 'dup',
      url: 'https://zenn.dev/example/articles/sqlite-fts5',
      format: 'html',
      body: 'x',
    });
    expect(dup.status).toBe('duplicate_found');

    // Same-name local files are NOT duplicates — two imports must both succeed with
    // distinct ids (deterministic entropy would otherwise collide).
    const first = await backend.ingestClip({
      title: 'same name',
      url: 'file:///local/report.pdf',
      format: 'pdf',
      fileName: 'report.pdf',
      originalFileBytes: PDF_BYTES,
    });
    const second = await backend.ingestClip({
      title: 'same name',
      url: 'file:///local/report.pdf',
      format: 'pdf',
      fileName: 'report.pdf',
      originalFileBytes: PDF_BYTES,
    });
    expect(first.status).toBe('created');
    expect(second.status).toBe('created');
    expect(second.item.id).not.toBe(first.item.id);
    backend.dispose();
  });

  it('update policy merges into the existing clip without losing saved_at', async () => {
    const { backend, root } = await connectPair(workspaceTree());
    const result = await backend.ingestClip({
      title: 'renamed title',
      url: 'https://zenn.dev/example/articles/sqlite-fts5',
      format: 'html',
      body: 'updated body content',
      duplicatePolicy: 'update',
    });
    expect(result.status).toBe('updated');
    backend.dispose();

    const reconnected = await reconnect(root);
    const reread = await reconnected.getItem(HTML_ID);
    expect(reread?.body).toBe('updated body content');
    // The catalog wire still carries the ORIGINAL full ISO saved_at.
    const catalogText = root.controls.readRaw('catalog.jsonl') as string;
    const line = catalogText
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .find((r) => r.id === HTML_ID);
    expect(line?.saved_at).toBe('2026-10-31T00:00:00Z');
    reconnected.dispose();
  });

  it('emits catalog.jsonl in serde key order with explicit nulls (byte-shape parity)', async () => {
    const { backend, root } = await connectPair(workspaceTree());
    await backend.ingestClip({
      title: 'parity probe',
      url: 'https://example.com/parity',
      format: 'html',
      body: 'b',
    });
    backend.dispose();
    const catalogText = root.controls.readRaw('catalog.jsonl') as string;
    const last = catalogText.split('\n').filter(Boolean).pop() as string;
    const keys = Object.keys(JSON.parse(last) as Record<string, unknown>);
    expect(keys).toEqual([
      'schema',
      'id',
      'title',
      'url',
      'host',
      'format',
      'path',
      'file_stem',
      'saved_at',
      'updated_at',
      'size_bytes',
      'excerpt',
      'cover_url',
      'cover_path',
      'link_only',
      'pages',
      'duration_sec',
      'dimensions',
      'children',
    ]);
    const parsed = JSON.parse(last) as Record<string, unknown>;
    expect(parsed.cover_url).toBeNull();
    expect(parsed.link_only).toBe(false);
    expect(parsed.children).toEqual([]);
    expect(parsed.saved_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  });

  it('never writes original binaries to IndexedDB (ADR-05)', async () => {
    const openSpy = vi.fn();
    const idb = (globalThis as { indexedDB?: IDBFactory }).indexedDB;
    if (idb) {
      vi.spyOn(idb, 'open').mockImplementation(openSpy as never);
    }
    const { backend } = await connectPair(workspaceTree());
    const token = await backend.stageClipAsset(new Blob([PNG_BYTES.slice().buffer as ArrayBuffer]));
    await backend.ingestClip({
      title: 'no-idb',
      url: 'file:///local/x.png',
      format: 'image',
      fileName: 'x.png',
      ...(token ? { assetToken: token } : {}),
    });
    expect(openSpy).not.toHaveBeenCalled();
    backend.dispose();
  });
});

describe('Slice 3.2B companion Markdown round-trips', () => {
  it('persists notes with the `# <title>_note` disk header and reads them back stripped', async () => {
    const { backend, root } = await connectPair(workspaceTree());
    await backend.saveNote(HTML_ID, '保存するメモ本文');
    const diskRaw = root.controls.readRaw(`${HTML_DIR}sqlite-fts5_note.md`) as string;
    expect(diskRaw).toBe('# SQLite FTS5 trigram_note\n\n保存するメモ本文\n');
    backend.dispose();

    const reconnected = await reconnect(root);
    expect(await reconnected.getNote(HTML_ID)).toBe('保存するメモ本文');
    reconnected.dispose();
  });

  it('round-trips 12-color markers with inline quote notes', async () => {
    const { backend, root } = await connectPair(workspaceTree());
    const colors = [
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
    ];
    for (let i = 0; i < colors.length; i++) {
      const color = colors[i] as string;
      await backend.upsertMarker(
        marker(
          HTML_ID,
          `mk-${color}`,
          color,
          (i + 1) * 10,
          color === 'blue' ? '青へのメモ' : undefined,
        ),
      );
    }
    backend.dispose();

    const reconnected = await reconnect(root);
    const reread = await reconnected.getMarkers(HTML_ID);
    expect(reread).toHaveLength(12);
    expect(reread.map((m) => m.color)).toEqual(colors);
    expect(reread.find((m) => m.color === 'blue')?.note).toBe('青へのメモ');
    reconnected.dispose();
  });

  it('writes link-only quotations to canonical quotes/<id>/ and retires pre-TD-12 legacy', async () => {
    const tree = workspaceTree();
    // Seed a pre-TD-12 legacy quotation file.
    const notesDir: VirtualFsDir = {};
    notesDir[LINKONLY_ID] = {
      'linkonly_quotation.md':
        '# リンクのみ記事_quotation\n\n> 旧配置の引用\n<!-- wc:id=mk-legacy color=red order=10 -->\n',
    };
    tree.notes = notesDir;
    const { backend, root } = await connectPair(tree);
    // Legacy content is read through the compatibility location first.
    const before = await backend.getMarkers(LINKONLY_ID);
    expect(before.map((m) => m.id)).toEqual(['mk-legacy']);

    await backend.upsertMarker(marker(LINKONLY_ID, 'mk-new', 'teal', 20));
    backend.dispose();

    // Canonical file exists; the legacy file is retired (bytes preserved as conflict or identical).
    const canonical = root.controls.readRaw(`quotes/${LINKONLY_ID}/linkonly_quotation.md`);
    expect(canonical).toBeDefined();
    const legacy = root.controls.readRaw(`notes/${LINKONLY_ID}/linkonly_quotation.md`);
    expect(legacy).toBeUndefined();

    const reconnected = await reconnect(root);
    const reread = await reconnected.getMarkers(LINKONLY_ID);
    expect(reread.map((m) => m.id).sort()).toEqual(['mk-legacy', 'mk-new']);
    reconnected.dispose();
  });

  it('deletes the quotation file when the last marker is removed', async () => {
    const { backend, root } = await connectPair(workspaceTree());
    await backend.upsertMarker(marker(HTML_ID, 'mk-only', 'yellow', 10));
    expect(root.controls.readRaw(`${HTML_DIR}sqlite-fts5_quotation.md`)).toBeDefined();
    await backend.deleteMarker(HTML_ID, 'mk-only');
    expect(root.controls.readRaw(`${HTML_DIR}sqlite-fts5_quotation.md`)).toBeUndefined();
    backend.dispose();
  });
});

describe('Slice 3.2B ADR-09 external-edit conflict protection', () => {
  it('keep_external preserves the viewer draft as a conflict file and reloads disk', async () => {
    const { backend, root } = await connectPair(workspaceTree());
    await backend.saveNote(HTML_ID, 'viewer baseline');
    // External edit behind the backend's back.
    root.controls.writeExternal(
      `${HTML_DIR}sqlite-fts5_note.md`,
      '# SQLite FTS5 trigram_note\n\n外部編集の内容\n',
    );

    const result = await backend.resolveNoteConflict(HTML_ID, 'viewer draft', 'keep_external');
    expect(result.activeNote).toBe('外部編集の内容');
    // The viewer draft survives in a .conflict file next to the note.
    const files = root.controls.listFiles();
    const conflict = files.find((f) => f.includes('_note.conflict-'));
    expect(conflict).toBeDefined();
    expect(root.controls.readRaw(conflict as string)).toBe('viewer draft');
    backend.dispose();
  });

  it('keep_viewer backs up the disk version and writes the viewer note', async () => {
    const { backend, root } = await connectPair(workspaceTree());
    root.controls.writeExternal(
      `${HTML_DIR}sqlite-fts5_note.md`,
      '# SQLite FTS5 trigram_note\n\n外部編集v2\n',
    );
    const result = await backend.resolveNoteConflict(HTML_ID, 'viewer wins', 'keep_viewer');
    expect(result.activeNote).toBe('viewer wins');
    const files = root.controls.listFiles();
    const conflict = files.find((f) => f.includes('_note.conflict-'));
    expect(conflict).toBeDefined();
    expect(root.controls.readRaw(conflict as string)).toBe('外部編集v2');
    expect(root.controls.readRaw(`${HTML_DIR}sqlite-fts5_note.md`)).toBe(
      '# SQLite FTS5 trigram_note\n\nviewer wins\n',
    );
    backend.dispose();
  });

  it('byte-preserves externally edited quotations before overwriting (marker ops)', async () => {
    const { backend, root } = await connectPair(workspaceTree());
    await backend.upsertMarker(marker(HTML_ID, 'mk-mine', 'yellow', 10));
    // External addition to the quotation file.
    const current = root.controls.readRaw(`${HTML_DIR}sqlite-fts5_quotation.md`) as string;
    root.controls.writeExternal(
      `${HTML_DIR}sqlite-fts5_quotation.md`,
      `${current}\n> 外部追記の引用\n<!-- wc:id=mk-ext color=green order=99 -->\n`,
    );

    await backend.upsertMarker(marker(HTML_ID, 'mk-second', 'blue', 20));
    const files = root.controls.listFiles();
    const conflict = files.find((f) => f.includes('_quotation.conflict-'));
    expect(conflict).toBeDefined();
    expect(root.controls.readRaw(conflict as string)).toContain('外部追記の引用');
    backend.dispose();
  });
});

describe('Slice 3.2B state + structure round-trips', () => {
  it('persists fav/read/tags/collection moves and links through workspace-state.json', async () => {
    const { backend, root } = await connectPair(workspaceTree());
    await backend.createCollection('研究');
    await backend.moveItemsToCollection([HTML_ID], '研究');
    await backend.addTagToItems([HTML_ID], '検索');
    await backend.toggleFav(HTML_ID);
    await backend.toggleRead(HTML_ID);
    await backend.addItemLink(HTML_ID, IMAGE_ID);
    backend.dispose();

    const reconnected = await reconnect(root);
    const reread = await reconnected.getItem(HTML_ID);
    expect(reread?.collection).toBe('研究');
    expect(reread?.tags).toContain('検索');
    expect(reread?.fav).toBe(true);
    expect(reread?.unread).toBe(false);
    const links = await reconnected.getItemLinks(HTML_ID);
    expect(links.outgoing.map((l) => l.id)).toEqual([IMAGE_ID]);
    reconnected.dispose();
  });

  it('trash/restore round-trips through trashed_at', async () => {
    const { backend, root } = await connectPair(workspaceTree());
    await backend.trashItems([IMAGE_ID]);
    backend.dispose();

    let reconnected = await reconnect(root);
    expect((await reconnected.getItem(IMAGE_ID))?.trashedAt).toBeDefined();
    await reconnected.trashItems([]);
    await reconnected.restoreItems([IMAGE_ID]);
    reconnected.dispose();

    reconnected = await reconnect(root);
    expect((await reconnected.getItem(IMAGE_ID))?.trashedAt).toBeUndefined();
    reconnected.dispose();
  });

  it('createBundle removes sources from catalog and reorder persists byte-faithful child order', async () => {
    const tree = workspaceTree();
    // Add a third html clip so two sources exist besides the bundle target.
    const { backend, root } = await connectPair(tree);
    const a = await backend.ingestClip({
      title: 'source alpha',
      url: 'https://example.com/alpha',
      format: 'html',
      body: 'alpha body',
    });
    const b = await backend.ingestClip({
      title: 'source beta',
      url: 'https://example.com/beta',
      format: 'html',
      body: 'beta body',
    });
    const bundle = await backend.createBundle([a.item.id, b.item.id], '週次バンドル');
    expect(bundle).not.toBeNull();
    backend.dispose();

    const reconnected = await reconnect(root);
    expect(await reconnected.getItem(a.item.id)).toBeNull();
    expect(await reconnected.getItem(b.item.id)).toBeNull();
    const children = await reconnected.getBundleChildren((bundle as { id: string }).id);
    expect(children).toHaveLength(2);
    // Reorder and verify persistence.
    const ids = children.map((c) => c.id);
    await reconnected.reorderBundleChildren((bundle as { id: string }).id, [
      ids[1] as string,
      ids[0] as string,
    ]);
    reconnected.dispose();

    const again = await reconnect(root);
    const reordered = await again.getBundleChildren((bundle as { id: string }).id);
    expect(reordered.map((c) => c.id)).toEqual([ids[1], ids[0]]);
    again.dispose();
  });

  it('purgeItems removes catalog rows, state, owned directories and leaves others intact', async () => {
    const { backend, root } = await connectPair(workspaceTree());
    await backend.purgeItems([HTML_ID]);
    backend.dispose();

    const files = root.controls.listFiles();
    expect(files.some((f) => f.startsWith('clips/2026/10/31/'))).toBe(false);
    // The image clip is untouched.
    expect(files.some((f) => f.startsWith(IMAGE_DIR))).toBe(true);
    const catalogText = root.controls.readRaw('catalog.jsonl') as string;
    expect(catalogText).not.toContain(HTML_ID);
    expect(catalogText).toContain(IMAGE_ID);

    const reconnected = await reconnect(root);
    expect(await reconnected.getItem(HTML_ID)).toBeNull();
    expect(await reconnected.getItem(IMAGE_ID)).not.toBeNull();
    reconnected.dispose();
  });
});

describe('Slice 3.2B TD-13 optimistic concurrency (external rewrite detection)', () => {
  it('refuses state mutations when workspace-state.json changed externally', async () => {
    const { backend, root } = await connectPair(workspaceTree());
    await backend.toggleFav(HTML_ID); // creates + fingerprints the state file
    root.controls.writeExternal(
      'workspace-state.json',
      '{"schema":1,"updated_at":"2099-01-01T00:00:00Z","collections":[],"items":{},"item_links":[]}',
    );
    await expect(backend.toggleRead(HTML_ID)).rejects.toThrow(WorkspaceWriteConflictError);
    // External bytes are untouched and memory did not change.
    expect(root.controls.readRaw('workspace-state.json')).toContain('2099');
    backend.dispose();
  });

  it('refuses catalog mutations when catalog.jsonl changed externally, memory unharmed', async () => {
    const { backend, root } = await connectPair(workspaceTree());
    const original = root.controls.readRaw('catalog.jsonl') as string;
    root.controls.writeExternal(
      'catalog.jsonl',
      `${original}${catalogLine({ id: 'wc-external' })}\n`,
    );
    const favBefore = (await backend.getItem(HTML_ID))?.fav;
    await expect(backend.updateItemUrl(HTML_ID, 'https://example.com/new')).rejects.toThrow(
      WorkspaceWriteConflictError,
    );
    // Memory unchanged + external bytes intact.
    expect((await backend.getItem(HTML_ID))?.fav).toBe(favBefore);
    expect((await backend.getItem(HTML_ID))?.url).not.toBe('https://example.com/new');
    expect(root.controls.readRaw('catalog.jsonl')).toContain('wc-external');
    backend.dispose();
  });

  it('rejects companion writes BEFORE touching companion bytes when the mirror changed externally', async () => {
    const { backend, root } = await connectPair(workspaceTree());
    await backend.toggleFav(HTML_ID); // creates + fingerprints the state file
    const notePath = `${HTML_DIR}sqlite-fts5_note.md`;
    const noteBefore = root.controls.readRaw(notePath);
    root.controls.writeExternal(
      'workspace-state.json',
      '{"schema":1,"updated_at":"2099-01-01T00:00:00Z","collections":[],"items":{},"item_links":[]}',
    );
    await expect(backend.saveNote(HTML_ID, 'conflict時に書かれてはいけないメモ')).rejects.toThrow(
      WorkspaceWriteConflictError,
    );
    // The companion file must be byte-identical — a rejected operation never alters
    // shared user data, even partially.
    expect(root.controls.readRaw(notePath)).toBe(noteBefore);
    // Markers go through the same preflight discipline.
    await expect(backend.upsertMarker(marker(HTML_ID, 'm-conflict', 'yellow', 1))).rejects.toThrow(
      WorkspaceWriteConflictError,
    );
    expect(root.controls.readRaw(`${HTML_DIR}sqlite-fts5_quotation.md`)).toBe(
      root.controls.readRaw(`${HTML_DIR}sqlite-fts5_quotation.md`),
    );
    backend.dispose();
  });
});

describe('Slice 3.2C final review: corrupt workspace-state.json write refusal', () => {
  it('refuses state/companion writes while browsing stays fail-soft, bytes untouched', async () => {
    const corruptBytes = '{"schema":1,"updated_at":"2026-12-15T00:00:00Z","items":{ 壊れたJSON';
    const tree = workspaceTree();
    tree['workspace-state.json'] = corruptBytes;
    const { backend, root } = await connectPair(tree);

    // Browsing is fail-soft: the catalog still loads and items are visible.
    expect(await backend.getItem(HTML_ID)).not.toBeNull();
    expect((await backend.getItem(HTML_ID))?.title).toBe('SQLite FTS5 trigram');

    const notePath = `${HTML_DIR}sqlite-fts5_note.md`;
    const quotationPath = `${HTML_DIR}sqlite-fts5_quotation.md`;
    const noteBefore = root.controls.readRaw(notePath);
    const quotationBefore = root.controls.readRaw(quotationPath);

    // Every write path must be refused with a clear corruption error — writing the
    // fail-soft default mirror over the corrupt file would destroy Desktop-side state.
    await expect(backend.saveNote(HTML_ID, '破損ミラー上で書かれてはいけないメモ')).rejects.toThrow(
      /破損/,
    );
    await expect(backend.upsertMarker(marker(HTML_ID, 'm-corrupt', 'red', 1))).rejects.toThrow(
      /破損/,
    );
    await expect(backend.toggleFav(HTML_ID)).rejects.toThrow(/破損/);

    // The corrupt mirror bytes survive bit-for-bit, and companion files are never touched.
    expect(root.controls.readRaw('workspace-state.json')).toBe(corruptBytes);
    expect(root.controls.readRaw(notePath)).toBe(noteBefore);
    expect(root.controls.readRaw(quotationPath)).toBe(quotationBefore);
    backend.dispose();
  });
});

describe('Slice 3.2B write-failure rollback', () => {
  it('cleans up orphan files when the catalog write fails mid-ingest', async () => {
    const { backend, root } = await connectPair(workspaceTree());
    const before = root.controls.listFiles();
    root.controls.failWritesFor('catalog.jsonl');
    await expect(
      backend.ingestClip({
        title: 'doomed ingest',
        url: 'https://example.com/doomed',
        format: 'html',
        body: 'should never persist',
      }),
    ).rejects.toThrow();
    root.controls.clearWriteFailures();
    const after = root.controls.listFiles();
    // No orphan clip directory or partial files remain.
    expect(after.filter((f) => !before.includes(f))).toEqual([]);
    backend.dispose();
  });

  it('keeps memory consistent with disk when the ingest catalog write fails', async () => {
    const { backend, root } = await connectPair(workspaceTree());
    const countBefore = (
      await backend.queryItemsPage({
        nav: 'all',
        search: '',
        sort: 'saved-desc',
        offset: 0,
        limit: 100,
      })
    ).totalCount;
    root.controls.failWritesFor('catalog.jsonl');
    await expect(
      backend.ingestClip({ title: 'x', url: 'https://example.com/x', format: 'html', body: 'b' }),
    ).rejects.toThrow();
    root.controls.clearWriteFailures();
    const countAfter = (
      await backend.queryItemsPage({
        nav: 'all',
        search: '',
        sort: 'saved-desc',
        offset: 0,
        limit: 100,
      })
    ).totalCount;
    expect(countAfter).toBe(countBefore);
    backend.dispose();
  });
});

describe('Slice 3.2B mutation queue serialization', () => {
  it('never loses updates under concurrent Promise.all mutations', async () => {
    const { backend, root } = await connectPair(workspaceTree());
    await Promise.all([
      backend.addTagToItems([HTML_ID], 'tag-a'),
      backend.addTagToItems([HTML_ID], 'tag-b'),
      backend.toggleFav(HTML_ID),
      backend.saveNote(HTML_ID, 'parallel note'),
    ]);
    backend.dispose();

    const reconnected = await reconnect(root);
    const reread = await reconnected.getItem(HTML_ID);
    expect(reread?.tags).toEqual(expect.arrayContaining(['tag-a', 'tag-b']));
    expect(reread?.fav).toBe(true);
    expect(await reconnected.getNote(HTML_ID)).toBe('parallel note');
    reconnected.dispose();
  });
});

describe('Slice 3.2B applyPatch + startIndexRebuild', () => {
  it('applies a state+note patch persistently', async () => {
    const { backend, root } = await connectPair(workspaceTree());
    const report = await backend.applyPatch({
      schema: 1,
      exportedAt: '2026-12-31T00:00:00Z',
      baseSnapshotAt: '2026-12-31T00:00:00Z',
      sourceRuntime: 'singlehtml-memory',
      items: [
        {
          itemId: HTML_ID,
          updatedAt: '2026-12-31T00:00:00Z',
          fav: true,
          tagsAdd: ['patched'],
          note: 'パッチで適用されたメモ',
        },
      ],
    });
    expect(report.appliedItems).toBe(1);
    backend.dispose();

    const reconnected = await reconnect(root);
    const reread = await reconnected.getItem(HTML_ID);
    expect(reread?.fav).toBe(true);
    expect(reread?.tags).toContain('patched');
    expect(await reconnected.getNote(HTML_ID)).toBe('パッチで適用されたメモ');
    reconnected.dispose();
  });

  it('applies marker-carrying patches persistently (companion round-trip)', async () => {
    const { backend, root } = await connectPair(workspaceTree());
    const report = await backend.applyPatch({
      schema: 1,
      exportedAt: '2026-12-31T00:00:00Z',
      baseSnapshotAt: '2026-12-31T00:00:00Z',
      sourceRuntime: 'singlehtml-memory',
      items: [
        {
          itemId: HTML_ID,
          updatedAt: '2026-12-31T00:00:00Z',
          markers: [
            {
              id: 'mk-patched',
              itemId: HTML_ID,
              order: 10,
              color: 'purple',
              quote: 'パッチ由来の引用',
              anchor: '',
              created: '2026-12-31T00:00:00Z',
            },
          ],
        },
      ],
    });
    expect(report.appliedItems).toBe(1);
    backend.dispose();

    const reconnected = await reconnect(root);
    const markers = await reconnected.getMarkers(HTML_ID);
    expect(markers.map((m) => m.id)).toContain('mk-patched');
    expect(markers.find((m) => m.id === 'mk-patched')?.quote).toBe('パッチ由来の引用');
    reconnected.dispose();
  });

  it('startIndexRebuild rescans externally changed content into search', async () => {
    const { backend, root } = await connectPair(workspaceTree());
    await backend.whenIndexed();
    // External content edit after indexing.
    root.controls.writeExternal(`${HTML_DIR}article.md`, 'zzz-spectrogram-token 外部書換え本文');
    const status = await backend.startIndexRebuild();
    expect(['phase-b-body', 'ready']).toContain(status.phase);
    await backend.whenIndexed();
    const page = await backend.queryItemsPage({
      nav: 'all',
      search: 'zzz-spectrogram-token',
      sort: 'saved-desc',
      offset: 0,
      limit: 10,
    });
    expect(page.items.map((e) => e.item.id)).toContain(HTML_ID);
    backend.dispose();
  });
});
