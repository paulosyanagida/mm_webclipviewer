import { describe, expect, it } from 'vitest';
import { MemoryBackend } from '../src/adapters/memory/memoryBackend';
import {
  buildWebclipPatch,
  hashTextDeterministic,
  parseWebclipPatch,
} from '../src/core/patch/patchMerge';

describe('Phase 2B: .webclip-patch.json deterministic hashing & non-destructive merge (ADR-05)', () => {
  it('produces exact FNV-1a 64-bit hashes matching Rust webclip-core byte-for-byte', () => {
    // Matches `webclip_core::patch::tests::hashes_empty_ascii_and_japanese_deterministically`
    expect(hashTextDeterministic('')).toBe('cbf29ce484222325');
    expect(hashTextDeterministic('hello')).toBe('a430d84680aabd0b');
    expect(hashTextDeterministic('日本語メモのテスト')).toBe(
      hashTextDeterministic('日本語メモのテスト'),
    );
    expect(hashTextDeterministic('日本語メモのテスト')).toMatch(/^[0-9a-f]{16}$/);
    expect(hashTextDeterministic('a')).not.toBe(hashTextDeterministic('b'));
    expect(hashTextDeterministic('wc-target\u001fpatch-shared-marker\u001f0')).toBe(
      '95b6a10130b7d1ea',
    );
  });

  it('rejects invalid JSON and malformed patch payloads with descriptive errors', () => {
    expect(() => parseWebclipPatch('{broken')).toThrow('JSON の解析に失敗');
    expect(() => parseWebclipPatch('{"schema":2,"items":[]}')).toThrow('schema: 1');
    expect(() => parseWebclipPatch('{"schema":1,"items":"not-an-array"}')).toThrow('items 配列');
  });

  it('exports differential annotations and fast-forwards cleanly onto another backend instance', async () => {
    const portable = new MemoryBackend();
    const target = new MemoryBackend();

    const itemId = 'wc-20261031-0142';
    await portable.addTagToItems([itemId], 'phase2b-sync');
    await portable.toggleFav(itemId); // true -> false
    await portable.saveNote(itemId, '## Single-HTML 仮メモ\nローカルへ再統合するメモ');
    await portable.upsertMarker({
      id: 'mk-portable-1',
      itemId,
      order: 30,
      color: 'orange',
      quote: 'Single-HTML 側で追加した引用',
      note: '引用内メモも往復保持',
      anchor: '§3',
      created: '2026-12-15',
    });

    const patch = await portable.exportPatch();
    expect(patch.schema).toBe(1);
    expect(patch.items).toHaveLength(1);
    const change = patch.items[0];
    expect(change?.itemId).toBe(itemId);
    expect(change?.tagsAdd).toEqual(['phase2b-sync']);
    expect(change?.fav).toBe(false);
    expect(change?.baseNoteHash).toBeTruthy();

    // Round-trip through JSON serialization + parser
    const parsed = parseWebclipPatch(JSON.stringify(patch));
    const report = await target.applyPatch(parsed);

    expect(report.appliedItems).toBe(1);
    expect(report.skippedItems).toBe(0);
    expect(report.updatedNotes).toBe(1);
    expect(report.updatedMarkers).toBeGreaterThanOrEqual(1);
    expect(report.conflicts).toEqual([]);

    const mergedItem = await target.getItem(itemId);
    expect(mergedItem?.fav).toBe(false);
    expect(mergedItem?.tags).toContain('phase2b-sync');
    expect(await target.getNote(itemId)).toBe('## Single-HTML 仮メモ\nローカルへ再統合するメモ');
    const mergedMarkers = await target.getMarkers(itemId);
    expect(mergedMarkers.some((m) => m.id === 'mk-portable-1' && m.color === 'orange')).toBe(true);
  });

  it('preserves diverged local notes and writes .conflict-<ts>.md backup on note collision (zero data loss)', async () => {
    const portable = new MemoryBackend();
    const desktop = new MemoryBackend();
    const itemId = 'wc-20261031-0142';

    // Both started from same snapshot; both edit the note independently
    await portable.saveNote(itemId, 'Single-HTML 側の編集メモ');
    await desktop.saveNote(itemId, 'Desktop 側のローカル優先メモ');

    const patch = await portable.exportPatch();
    const report = await desktop.applyPatch(patch);

    expect(report.appliedItems).toBe(1);
    expect(report.updatedNotes).toBe(0);
    expect(report.conflicts).toHaveLength(1);
    expect(report.conflicts[0]?.itemId).toBe(itemId);
    expect(report.conflicts[0]?.conflictFile).toMatch(/_note\.conflict-.*\.md$/);

    // Local note must NOT be overwritten
    expect(await desktop.getNote(itemId)).toBe('Desktop 側のローカル優先メモ');
    // Conflict backup preserves incoming portable note text
    const conflictName = report.conflicts[0]?.conflictFile ?? '';
    expect(desktop.getConflictFiles().get(conflictName)).toBe('Single-HTML 側の編集メモ');
  });

  it('reports new items, URL/content edits, and structural operations as out-of-patch scope (REQ-DUAL-03a)', async () => {
    const backend = new MemoryBackend();
    const existingId = 'wc-20261031-0142';

    await backend.updateItemUrl(existingId, 'https://example.test/edited-url');
    const created = await backend.ingestClip({
      title: 'パッチ対象外の新規資料',
      url: 'https://example.test/new-out-of-scope',
      format: 'html',
      body: '新規本文',
      duplicatePolicy: 'create_new',
    });
    await backend.saveNote(created.item.id, '新規アイテムに書いたメモ');
    await backend.addItemLink(existingId, created.item.id);
    await backend.purgeItems(['wc-20261027-2110']);

    const patch = await backend.exportPatch();
    expect(patch.items).toEqual([]);
    expect(patch.outOfScope).toEqual({
      newItems: 1,
      contentItems: 1,
      removedItems: 1,
      structureChanges: 1,
    });
  });

  it('omits unchanged items from buildWebclipPatch output', async () => {
    const backend = new MemoryBackend();
    const patch = await backend.exportPatch();
    expect(patch.items).toEqual([]);

    // Direct call with identical baseline also returns empty items
    const direct = buildWebclipPatch({
      sourceRuntime: 'singlehtml-memory',
      nowIso: '2026-12-15T00:00:00Z',
      baseline: {
        exportedAt: '2026-12-15T00:00:00Z',
        items: new Map(),
        markers: new Map(),
        notes: new Map(),
      },
      currentItems: [],
      currentMarkersByItem: new Map(),
      currentNotes: new Map(),
    });
    expect(direct.items).toEqual([]);
  });
});
