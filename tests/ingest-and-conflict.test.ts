import { describe, expect, it } from 'vitest';
import { MemoryBackend } from '../src/adapters/memory/memoryBackend';
import {
  buildConflictBackupFileName,
  checkImportSizeWarning,
  detectFormatFromFileName,
  detectFormatFromUrl,
  normalizeCanonicalUrl,
  sanitizeSvgContent,
} from '../src/core/ingest/ingestLogic';
import { buildOutlineTree } from '../src/core/markdown/renderMarkdown';
import { hashTextDeterministic } from '../src/core/patch/patchMerge';

describe('Phase 3: Ingest logic, SVG sanitization, Outline tree, ADR-07 duplicate policy & ADR-09 conflict protection', () => {
  it('normalizes canonical URLs identically to Rust webclip-core (ADR-07)', () => {
    expect(normalizeCanonicalUrl('HTTPS://SQLITE.ORG:443/fts5.html/#trigram')).toBe(
      'https://sqlite.org/fts5.html',
    );
    expect(normalizeCanonicalUrl('http://Example.COM:80/docs/?q=1#top')).toBe(
      'http://example.com/docs?q=1',
    );
    expect(normalizeCanonicalUrl('https://example.com/')).toBe('https://example.com/');
    expect(normalizeCanonicalUrl('HTTPS://Example.COM?id=AbC#frag')).toBe(
      'https://example.com/?id=AbC',
    );
    expect(normalizeCanonicalUrl('https://example.com?x=A/bC')).toBe('https://example.com/?x=A/bC');
  });

  it('detects ClipFormat from file names and URLs and warns above 100 MB threshold (REQ-INGEST-01/03)', () => {
    expect(detectFormatFromFileName('paper.PDF')).toBe('pdf');
    expect(detectFormatFromFileName('book.epub')).toBe('epub');
    expect(detectFormatFromFileName('diagram.svg')).toBe('image');
    expect(detectFormatFromFileName('clip.mp4')).toBe('video');
    expect(detectFormatFromFileName('notes.md')).toBe('html');

    expect(detectFormatFromUrl('https://example.com/spec.pdf?dl=1')).toBe('pdf');
    expect(detectFormatFromUrl('https://www.youtube.com/watch?v=abc123')).toBe('video');
    expect(detectFormatFromUrl('https://example.com/blog/post')).toBe('html');

    expect(checkImportSizeWarning(50 * 1024 * 1024, 100).exceedsLimit).toBe(false);
    const over = checkImportSizeWarning(120 * 1024 * 1024, 100);
    expect(over.exceedsLimit).toBe(true);
    expect(over.warning).toContain('120.0 MB');
  });

  it('strips active SVG content while preserving safe geometry (REQ-INGEST-04)', () => {
    const hostile =
      '<svg onload="alert(1)"><script>alert(2)</script><foreignObject><div>x</div></foreignObject><a xlink:href="javascript:evil()"><rect width="10" height="10"/></a></svg>';
    const clean = sanitizeSvgContent(hostile);
    expect(clean).not.toMatch(/<script/i);
    expect(clean).not.toMatch(/<foreignObject/i);
    expect(clean).not.toMatch(/onload=/i);
    expect(clean).not.toMatch(/javascript:/i);
    expect(clean).toContain('<rect width="10" height="10"/>');
  });

  it('builds recursive OutlineTreeNode hierarchies for single HTML/MD and Bundle parents (REQ-INSP-02)', () => {
    const singleTree = buildOutlineTree(
      'ルート記事',
      '## セクション A\n本文\n### 小見出し A1\n## セクション B\n',
    );
    expect(singleTree).toHaveLength(1);
    expect(singleTree[0]?.targetId).toBe('doc-h1');
    expect(singleTree[0]?.children).toHaveLength(2);
    expect(singleTree[0]?.children[0]?.children[0]?.text).toBe('小見出し A1');
    expect(singleTree[0]?.children[0]?.children[0]?.level).toBe(3);

    const bundleTree = buildOutlineTree('バンドル', '', [
      {
        id: 'b-p1',
        bundleId: 'b',
        sortOrder: 10,
        title: 'ページ 1',
        url: 'https://example.com/1',
        host: 'example.com',
        fileRelPath: 'pages/p1.md',
        excerpt: 'p1',
        headings: [],
        saved: '2026-12-15',
        updated: '2026-12-15',
        sizeBytes: 100,
        unread: false,
        fav: false,
        body: '## 見出し 1A\n本文',
      },
      {
        id: 'b-p2',
        bundleId: 'b',
        sortOrder: 20,
        title: 'ページ 2',
        url: 'https://example.com/2',
        host: 'example.com',
        fileRelPath: 'pages/p2.md',
        excerpt: 'p2',
        headings: [],
        saved: '2026-12-15',
        updated: '2026-12-15',
        sizeBytes: 100,
        unread: false,
        fav: false,
        body: '## 見出し 2A\n本文',
      },
    ]);
    expect(bundleTree).toHaveLength(2);
    expect(bundleTree[0]?.children[0]?.targetId).toBe('sheet-b-p1-h-1');
    expect(bundleTree[1]?.children[0]?.targetId).toBe('sheet-b-p2-h-1');
  });

  it('enforces ADR-07 3-way duplicate URL policy in MemoryBackend without losing existing notes/markers', async () => {
    const backend = new MemoryBackend();
    const targetId = 'wc-20261031-0142';
    const existingMarkers = await backend.getMarkers(targetId);
    const existingNote = await backend.getNote(targetId);
    expect(existingMarkers.length).toBeGreaterThan(0);

    // 1. Detect duplicate even with uppercase scheme, default :443 port, and #fragment
    const detected = await backend.ingestClip({
      title: '重複テスト',
      url: 'HTTPS://ZENN.DEV:443/example/articles/sqlite-fts5-trigram/#section2',
      format: 'html',
      body: '更新後の新しい本文',
      duplicatePolicy: 'detect',
    });
    expect(detected.status).toBe('duplicate_found');
    expect(detected.item.id).toBe(targetId);

    // 2. Update policy replaces body while preserving markers and independent note
    const updated = await backend.ingestClip({
      title: 'SQLite FTS5 trigram 更新版',
      url: 'https://zenn.dev/example/articles/sqlite-fts5-trigram',
      format: 'html',
      body: '更新後の新しい本文',
      duplicatePolicy: 'update',
    });
    expect(updated.status).toBe('updated');
    expect(updated.item.id).toBe(targetId);
    expect(updated.item.body).toBe('更新後の新しい本文');
    expect(await backend.getMarkers(targetId)).toEqual(existingMarkers);
    expect(await backend.getNote(targetId)).toBe(existingNote);

    // 3. CreateNew policy creates a separate clip item
    const separate = await backend.ingestClip({
      title: '別保存コピー',
      url: 'https://zenn.dev/example/articles/sqlite-fts5-trigram',
      format: 'html',
      body: '別保存の本文',
      duplicatePolicy: 'create_new',
    });
    expect(separate.status).toBe('created');
    expect(separate.item.id).not.toBe(targetId);
  });

  it('promotes a MemoryBackend link-only item on duplicate update instead of keeping the link-only flag (REQ-INGEST-02/03)', async () => {
    const backend = new MemoryBackend();
    const created = await backend.ingestClip({
      title: '認証壁の記事',
      url: 'https://example.test/paywalled',
      format: 'html',
      linkOnly: true,
      failureReason: 'HTTP 403',
      duplicatePolicy: 'detect',
    });
    expect(created.item.linkOnly).toBe(true);

    const updated = await backend.ingestClip({
      title: '認証壁の記事',
      url: 'https://example.test/paywalled',
      format: 'html',
      body: '再取得できた本文',
      duplicatePolicy: 'update',
    });

    expect(updated.status).toBe('updated');
    expect(updated.item.body).toBe('再取得できた本文');
    expect(updated.item.linkOnly).not.toBe(true);
    expect((await backend.getItem(created.item.id))?.linkOnly).not.toBe(true);

    const noPayload = await backend.ingestClip({
      title: '本文未取得のまま',
      url: 'https://example.test/paywalled-2',
      format: 'html',
      linkOnly: true,
      duplicatePolicy: 'detect',
    });
    const metadataOnlyUpdate = await backend.ingestClip({
      title: '本文未取得のまま（改名）',
      url: 'https://example.test/paywalled-2',
      format: 'html',
      duplicatePolicy: 'update',
    });
    expect(metadataOnlyUpdate.item.linkOnly).toBe(true);
    expect((await backend.getItem(noPayload.item.id))?.linkOnly).toBe(true);
  });

  it('detects external note edits and resolves both conflict choices with immutable backup files (ADR-09)', async () => {
    const backend = new MemoryBackend();
    const id = 'wc-20261031-0142';
    const baseNote = await backend.getNote(id);
    const baseHash = hashTextDeterministic(baseNote);

    // Simulate external editor changing disk note
    await backend.saveNote(id, '外部エディターでの更新内容');
    const check = await backend.checkExternalNoteChange(id, baseHash);
    expect(check.changed).toBe(true);
    expect(check.diskNote).toBe('外部エディターでの更新内容');

    // Choice 1: keep_external -> preserves external disk note & writes viewer draft to conflict backup
    const keptExt = await backend.resolveNoteConflict(id, 'Viewer 側の編集案', 'keep_external');
    expect(keptExt.activeNote).toBe('外部エディターでの更新内容');
    expect(keptExt.conflictFile).toContain('_note.conflict-');
    expect(await backend.getNote(id)).toBe('外部エディターでの更新内容');

    // Choice 2: keep_viewer -> writes viewer draft as active & backs up external note
    const keptViewer = await backend.resolveNoteConflict(
      id,
      'Viewer で確定したメモ',
      'keep_viewer',
    );
    expect(keptViewer.activeNote).toBe('Viewer で確定したメモ');
    expect(keptViewer.conflictFile).toContain('_note.conflict-');
    expect(await backend.getNote(id)).toBe('Viewer で確定したメモ');

    expect(buildConflictBackupFileName('sqlite-fts5', '2026-12-15T10:00:00.000Z')).toBe(
      'sqlite-fts5_note.conflict-2026-12-15T10-00-00-000Z.md',
    );
  });

  it('manages bidirectional links, collection creation, and snapshot backup export in MemoryBackend', async () => {
    const backend = new MemoryBackend();

    const createdCol = await backend.createCollection('アーカイブ');
    expect(createdCol.name).toBe('アーカイブ');
    const cols = await backend.listCollections();
    expect(cols.some((c) => c.name === 'アーカイブ')).toBe(true);

    // Seeded link from wc-20261031-0142 -> wc-20261030-0911
    const targetLinks = await backend.getItemLinks('wc-20261030-0911');
    expect(targetLinks.backlinks.some((b) => b.id === 'wc-20261031-0142')).toBe(true);

    await backend.addItemLink('wc-20261031-0142', 'wc-20261029-2204');
    const updatedSource = await backend.getItemLinks('wc-20261031-0142');
    expect(updatedSource.outgoing.some((r) => r.id === 'wc-20261029-2204')).toBe(true);

    await backend.removeItemLink('wc-20261031-0142', 'wc-20261029-2204');
    const afterRemove = await backend.getItemLinks('wc-20261031-0142');
    expect(afterRemove.outgoing.some((r) => r.id === 'wc-20261029-2204')).toBe(false);

    const backup = await backend.exportBackup();
    expect(backup.destination).toMatch(/mm-webclipviewer-backup-\d{8}\.json$/);
    expect(backup.sizeBytes).toBeGreaterThan(100);
    expect(backup.snapshotJson).toContain('"schema": 1');
  });
});
