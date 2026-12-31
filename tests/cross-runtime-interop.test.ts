/**
 * Slice 3.2C — cross-runtime REAL-FILE round-trip proof (REQ-DUAL-03c / ADR-16).
 *
 * The Single-HTML Workspace mode (`FsWorkspaceBackend` over a real-disk node:fs adapter)
 * and the Rust Desktop core (`LibraryWorkspace` via the `interop_driver` example binary)
 * alternately open THE SAME isolated temporary workspace folder:
 *
 *   往路 (TS → Rust): ingest PDF/EPUB/PNG/HTML/link-only, notes, 12-color quotations with
 *     inline memos, tags, nested collections, links, a bundle, trash, and a purge — all
 *     through the production `FsWorkspaceBackend` — then the Rust side opens the folder
 *     and dumps its full projection. Original bytes (sha256), metadata, annotations, and
 *     FTS search results must match 100%.
 *   復路 (Rust → TS): the Rust side then runs its own mutation script (new ingest, tag,
 *     collection move, fav, marker with inline memo, note rewrite, link, bundle child
 *     reversal), and a freshly connected `FsWorkspaceBackend` must read every change back.
 *
 * Everything happens in a test-created temporary directory — the real `~/Webclip` is
 * never touched. The cargo build is cached across runs; the first invocation may compile
 * the example binary (hence the generous timeouts).
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { FsWorkspaceBackend } from '../src/adapters/fs/fsWorkspaceBackend';
import { createNodeFsRoot } from './helpers/nodeFs';

const CORE_DIR = join(__dirname, '..', 'src-tauri', 'crates', 'webclip-core');

interface DriverDump {
  readonly items: readonly {
    readonly id: string;
    readonly title: string;
    readonly url: string;
    readonly format: string;
    readonly collection: string;
    readonly tags: readonly string[];
    readonly unread: boolean;
    readonly fav: boolean;
    readonly trashed: boolean;
    readonly note: string;
    readonly markers: readonly {
      readonly id: string;
      readonly color: string;
      readonly quote: string;
      readonly note: string | null;
    }[];
    readonly linksOut: readonly string[];
    readonly linksIn: readonly string[];
    readonly bundleChildren: readonly { readonly id: string; readonly title: string }[];
    readonly fileHashes: Readonly<Record<string, string>>;
  }[];
  readonly collections: readonly { readonly id: string; readonly name: string }[];
  readonly searchHits: Readonly<Record<string, readonly string[]>>;
}

function runDriver(mode: 'dump' | 'mutate', dir: string): string {
  return execFileSync('cargo', ['run', '--quiet', '--example', 'interop_driver', '--', mode, dir], {
    cwd: CORE_DIR,
    encoding: 'utf-8',
    timeout: 420_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function dump(dir: string): DriverDump {
  const out = runDriver('dump', dir).trim();
  const jsonLine = out.split('\n').find((line) => line.startsWith('{'));
  if (!jsonLine) throw new Error(`driver dump produced no JSON: ${out.slice(0, 400)}`);
  return JSON.parse(jsonLine) as DriverDump;
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 10, 20, 30, 40]);
const PDF_BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 1, 2, 3]);
const EPUB_BYTES = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 5, 6, 7, 8, 9]);
const HTML_ORIGINAL = '<article><h1>往復HTML記事</h1><p>往路の原本バイト。</p></article>';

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

describe('Slice 3.2C cross-runtime real-file round-trip', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'webclip-interop-'));

  afterAll(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it('往路 TS→Rust then 復路 Rust→TS round-trips losslessly', { timeout: 480_000 }, async () => {
    // ------------------------------------------------------------------
    // 往路 Phase 1: the TS Workspace mode owns the session.
    // ------------------------------------------------------------------
    // connect() requires the workspace contract files — a fresh folder gets an empty
    // catalog exactly like a Desktop workspace before its first clip.
    writeFileSync(join(workDir, 'catalog.jsonl'), '');
    const root = createNodeFsRoot(workDir);
    const backend = await FsWorkspaceBackend.connect(root);

    const htmlResult = await backend.ingestClip({
      title: '往復HTML記事',
      url: 'https://example.test/roundtrip-html',
      format: 'html',
      body: '往復カナリアを含む本文。クロスランタイム検証。',
      originalHtml: HTML_ORIGINAL,
      tags: ['往路タグ'],
      duplicatePolicy: 'create_new',
    });
    const htmlId = htmlResult.item.id;

    const pngResult = await backend.ingestClip({
      title: '往復PNG画像',
      url: 'https://example.test/roundtrip.png',
      format: 'image',
      originalFileBytes: PNG_BYTES,
      fileName: 'roundtrip.png',
      sizeBytes: PNG_BYTES.byteLength,
      duplicatePolicy: 'create_new',
    });
    const pngId = pngResult.item.id;

    const pdfResult = await backend.ingestClip({
      title: '往復PDF文書',
      url: 'https://example.test/roundtrip.pdf',
      format: 'pdf',
      originalFileBytes: PDF_BYTES,
      fileName: 'roundtrip.pdf',
      sizeBytes: PDF_BYTES.byteLength,
      duplicatePolicy: 'create_new',
    });
    const pdfId = pdfResult.item.id;

    const epubResult = await backend.ingestClip({
      title: '往復EPUB書籍',
      url: 'https://example.test/roundtrip.epub',
      format: 'epub',
      originalFileBytes: EPUB_BYTES,
      fileName: 'roundtrip.epub',
      sizeBytes: EPUB_BYTES.byteLength,
      duplicatePolicy: 'create_new',
    });
    const epubId = epubResult.item.id;

    const linkResult = await backend.ingestClip({
      title: '往復リンクのみ',
      url: 'https://example.test/link-only-roundtrip',
      format: 'html',
      linkOnly: true,
      duplicatePolicy: 'create_new',
    });
    const linkOnlyId = linkResult.item.id;

    // 12-color quotation markers with an inline memo on blue.
    for (const [idx, color] of MARKER_COLORS_12.entries()) {
      await backend.upsertMarker({
        id: `mk-${color}`,
        itemId: htmlId,
        order: (idx + 1) * 10,
        color,
        quote: `${color} 色の往路引用`,
        ...(color === 'blue' ? { note: '青への往路インラインメモ' } : {}),
        anchor: '',
        created: '2026-12-15T08:00:00Z',
      });
    }
    // Standalone notes on the PNG and the link-only item.
    await backend.saveNote(pngId, '往路で書いた画像メモ。');
    await backend.saveNote(linkOnlyId, '往路のリンクのみメモ。');

    // Nested collections + moves + flags.
    const tree = await backend.listCollections();
    expect(tree.length).toBeGreaterThan(0);
    await backend.createCollection('往路親');
    const cols1 = await backend.listCollections();
    const parent = cols1.find((c) => c.name === '往路親');
    expect(parent).toBeDefined();
    await backend.createCollection('往路子', parent?.id);
    await backend.moveItemsToCollection([htmlId], '往路子');
    await backend.moveItemsToCollection([pngId, pdfId], '往路親');
    await backend.toggleFav(pdfId);
    await backend.toggleRead(epubId);

    // Inter-item link.
    await backend.addItemLink(htmlId, pdfId);

    // Bundle from two DEDICATED source clips (PDF/EPUB stay standalone for byte checks).
    const src1 = await backend.ingestClip({
      title: '往復EPUB書籍ではない子1',
      url: 'https://example.test/bundle-child-1',
      format: 'html',
      body: 'バンドル子1の本文。',
      originalHtml: '<article><p>子1</p></article>',
      duplicatePolicy: 'create_new',
    });
    const src2 = await backend.ingestClip({
      title: 'バンドル子2',
      url: 'https://example.test/bundle-child-2',
      format: 'html',
      body: 'バンドル子2の本文。',
      originalHtml: '<article><p>子2</p></article>',
      duplicatePolicy: 'create_new',
    });
    const bundle = await backend.createBundle([src1.item.id, src2.item.id], '往復バンドル');
    expect(bundle).not.toBeNull();
    const bundleId = bundle?.id ?? '';

    await backend.trashItems([linkOnlyId]);

    const purgeResult = await backend.ingestClip({
      title: '往復消去予定',
      url: 'https://example.test/to-be-purged',
      format: 'html',
      body: '消去されるべき本文。',
      duplicatePolicy: 'create_new',
    });
    await backend.purgeItems([purgeResult.item.id]);

    await backend.dispose();

    // ------------------------------------------------------------------
    // 往路 Phase 2: Rust opens the same folder — full projection must match.
    // ------------------------------------------------------------------
    const dump1 = dump(workDir);
    const byId = new Map(dump1.items.map((item) => [item.id, item]));
    const byTitle = new Map(dump1.items.map((item) => [item.title, item]));

    // original bytes: sha256 equality per item directory.
    const html = byId.get(htmlId);
    expect(html).toBeDefined();
    expect(html?.fileHashes['original.html']).toBe(sha256(new TextEncoder().encode(HTML_ORIGINAL)));
    const png = byId.get(pngId);
    expect(Object.values(png?.fileHashes ?? {})).toContain(sha256(PNG_BYTES));
    expect(Object.values(byId.get(pdfId)?.fileHashes ?? {})).toContain(sha256(PDF_BYTES));

    // purge ghost: gone from catalog AND state.db.
    expect(byId.get(purgeResult.item.id)).toBeUndefined();

    // the EPUB/PDF pair is now bundle children — not standalone items.
    const bundleDump = byTitle.get('往復バンドル');
    expect(bundleDump).toBeDefined();
    const childTitles = (bundleDump?.bundleChildren ?? []).map((c) => c.title);
    expect(childTitles).toEqual(['往復EPUB書籍ではない子1', 'バンドル子2']);

    // metadata projection.
    expect(html?.tags).toContain('往路タグ');
    expect(html?.collection).toBe('往路子');
    expect(png?.collection).toBe('往路親');

    // annotations: all 12 colors survive with exact quotes + the inline memo.
    const colors = new Set((html?.markers ?? []).map((m) => m.color));
    for (const color of MARKER_COLORS_12) {
      expect(colors.has(color), `marker color ${color} must survive`).toBe(true);
    }
    const blue = (html?.markers ?? []).find((m) => m.color === 'blue');
    expect(blue?.note).toBe('青への往路インラインメモ');
    expect(blue?.quote).toBe('blue 色の往路引用');

    // notes.
    expect(png?.note).toBe('往路で書いた画像メモ。');
    const linkOnly = byId.get(linkOnlyId);
    expect(linkOnly?.note).toBe('往路のリンクのみメモ。');

    // trash + links.
    expect(linkOnly?.trashed).toBe(true);
    expect(html?.linksOut).toContain(pdfId);

    // FTS: Workspace-mode-written body hits Desktop search immediately.
    expect(dump1.searchHits['往復カナリア']).toContain(htmlId);
    expect(dump1.searchHits['クロスランタイム']).toContain(htmlId);

    // ------------------------------------------------------------------
    // 復路 Phase 1: Rust mutates the same folder.
    // ------------------------------------------------------------------
    runDriver('mutate', workDir);

    // ------------------------------------------------------------------
    // 復路 Phase 2: a fresh TS connection reads every Rust-side change back.
    // ------------------------------------------------------------------
    const backend2 = await FsWorkspaceBackend.connect(createNodeFsRoot(workDir));

    // new Rust-ingested item with body/tag.
    const entries = await backend2.queryItemsPage({
      nav: 'all',
      search: '',
      sort: 'saved-desc',
      limit: 200,
      offset: 0,
    });
    const addedEntry = entries.items.find((entry) => entry.item.title === '復路追加記事');
    expect(addedEntry).toBeDefined();
    const addedId = addedEntry?.item.id ?? '';
    expect(addedEntry?.item.tags).toContain('復路タグ');
    const addedItem = await backend2.getItem(addedId);
    expect(addedItem?.body).toContain('復路カナリア');
    expect(await backend2.getOriginalHtml(addedId)).toBe(
      '<html><body>復路 HTML 原本</body></html>',
    );

    // FTS-equivalent readback: the search must hit through the TS query engine as well.
    // Content indexing runs in the background after connect — poll until it catches up.
    let searchHit = false;
    for (let attempt = 0; attempt < 200 && !searchHit; attempt += 1) {
      const searchEntries = await backend2.queryItemsPage({
        nav: 'all',
        search: '復路カナリア',
        sort: 'saved-desc',
        limit: 50,
        offset: 0,
      });
      searchHit = searchEntries.items.some((entry) => entry.item.id === addedId);
      if (!searchHit) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(searchHit, 'Rust-ingested body must become searchable through the TS engine').toBe(true);

    // tag/collection/fav mutations on the forward-leg HTML item.
    const html2 = await backend2.getItem(htmlId);
    expect(html2?.tags).toContain('rust-added-tag');
    expect(html2?.tags).toContain('往路タグ');
    expect(html2?.collection).toBe('Rust作成コレクション');
    expect(html2?.fav).toBe(true);

    // the teal return-leg marker with its inline memo — alongside all 12 originals.
    const markers = await backend2.getMarkers(htmlId);
    const teal = markers.find((m) => m.color === 'teal' && m.quote === '復路マーカー引用');
    expect(teal).toBeDefined();
    expect(teal?.note).toBe('復路の引用内メモ');
    for (const color of MARKER_COLORS_12) {
      expect(
        markers.some((m) => m.color === color && m.quote === `${color} 色の往路引用`),
        `original ${color} marker must still be present`,
      ).toBe(true);
    }

    // rewritten note.
    expect(await backend2.getNote(pngId)).toBe('復路で書き換えた画像メモ。');

    // the Rust-created link.
    const links = await backend2.getItemLinks(addedId);
    expect(links.outgoing.map((l) => l.id)).toContain(htmlId);

    // bundle children reversed.
    const children2 = await backend2.getBundleChildren(bundleId);
    expect(children2.map((c) => c.title)).toEqual(['バンドル子2', '往復EPUB書籍ではない子1']);

    await backend2.dispose();
  });
});
