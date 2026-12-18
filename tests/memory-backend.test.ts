import { describe, expect, it } from 'vitest';
import { MemoryBackend } from '../src/adapters/memory/memoryBackend';

describe('REQ-DUAL-01/03: MemoryBackend (Single-HTML BackendPort contract)', () => {
  it('computes accurate nav counts across 12 colors and marks unsorted as system (ADR-01/08)', async () => {
    const backend = new MemoryBackend();
    const collections = await backend.listCollections();
    expect(collections[0]?.id).toBe('unsorted');
    expect(collections[0]?.isSystem).toBe(true);

    const counts = await backend.getNavCounts();
    expect(counts.all).toBe(6);
    expect(counts.noted).toBe(2);
    expect(counts.colors.yellow).toBe(1);
    expect(counts.colors.blue).toBe(1);
    expect(counts.colors.orange).toBe(0);

    const noted = await backend.queryItems({ nav: 'noted', search: '', sort: 'saved-desc' });
    expect(noted).toHaveLength(2);

    const yellow = await backend.queryItems({
      nav: 'color-yellow',
      search: '',
      sort: 'saved-desc',
    });
    expect(yellow).toHaveLength(1);
    expect(yellow[0]?.item.id).toBe('wc-20261031-0142');
  });

  it('persists note edits and updates noted count dynamically (REQ-INSP-04)', async () => {
    const backend = new MemoryBackend();
    await backend.saveNote('wc-20261030-0911', '## 新規メモ\n- テスト');
    const countsAfterAdd = await backend.getNavCounts();
    expect(countsAfterAdd.noted).toBe(3);

    await backend.saveNote('wc-20261030-0911', '   ');
    const countsAfterClear = await backend.getNavCounts();
    expect(countsAfterClear.noted).toBe(2);
  });

  it('does not overwrite another item marker when undo restores a reused ID', async () => {
    const backend = new MemoryBackend();
    const firstId = 'wc-20261031-0142';
    const secondId = 'wc-20261030-0911';
    const original = {
      id: 'shared-marker',
      itemId: firstId,
      order: 10,
      color: 'blue' as const,
      quote: 'deleted original quote',
      anchor: 'deleted original quote',
      created: '2026-12-15T09:30:00Z',
    };
    await backend.upsertMarker(original);
    await backend.deleteMarker(firstId, 'shared-marker');
    await backend.upsertMarker({
      ...original,
      itemId: secondId,
      quote: 'rescued other-item quote',
      anchor: 'rescued other-item quote',
    });
    await backend.upsertMarker({
      ...original,
      id: 'shared-marker-restored-1',
      quote: 'existing restored slot',
      anchor: 'existing restored slot',
    });

    const restored = await backend.upsertMarker(original);

    expect(restored.id).toBe('shared-marker-restored-2');
    const secondMarkers = await backend.getMarkers(secondId);
    expect(secondMarkers).toHaveLength(1);
    expect(secondMarkers[0]?.id).toBe('shared-marker');
    expect(secondMarkers[0]?.quote).toBe('rescued other-item quote');
    const firstMarkers = await backend.getMarkers(firstId);
    expect(
      firstMarkers.some(
        (marker) =>
          marker.id === 'shared-marker-restored-1' && marker.quote === 'existing restored slot',
      ),
    ).toBe(true);
    expect(
      firstMarkers.some(
        (marker) => marker.id === restored.id && marker.quote === 'deleted original quote',
      ),
    ).toBe(true);
  });

  it('reassigns replaceMarkers IDs owned by other items instead of mixing ownership', async () => {
    const backend = new MemoryBackend();
    const firstId = 'wc-20261031-0142';
    const secondId = 'wc-20261030-0911';
    await backend.upsertMarker({
      id: 'patch-shared-marker',
      itemId: firstId,
      order: 10,
      color: 'blue',
      quote: 'first owner quote',
      anchor: 'first owner quote',
      created: '2026-12-15T09:30:00Z',
    });

    const replaced = await backend.replaceMarkers(secondId, [
      {
        id: 'patch-shared-marker',
        itemId: secondId,
        order: 20,
        color: 'teal',
        quote: 'incoming patch quote',
        anchor: 'incoming patch quote',
        created: '2026-12-15T09:40:00Z',
        manual: true,
      },
    ]);

    expect(replaced).toHaveLength(1);
    expect(replaced[0]?.id).not.toBe('patch-shared-marker');
    expect(replaced[0]?.quote).toBe('incoming patch quote');
    const firstMarkers = await backend.getMarkers(firstId);
    expect(
      firstMarkers.some(
        (marker) => marker.id === 'patch-shared-marker' && marker.quote === 'first owner quote',
      ),
    ).toBe(true);
  });

  it('does not duplicate another item marker ID when applying a patch', async () => {
    const backend = new MemoryBackend();
    const firstId = 'wc-20261031-0142';
    const secondId = 'wc-20261030-0911';
    await backend.upsertMarker({
      id: 'patch-owned-marker',
      itemId: firstId,
      order: 10,
      color: 'blue',
      quote: 'first owner quote',
      anchor: 'first owner quote',
      created: '2026-12-15T09:30:00Z',
    });

    await backend.applyPatch({
      schema: 1,
      exportedAt: '2026-12-15T10:00:00Z',
      baseSnapshotAt: '2026-12-15T09:00:00Z',
      sourceRuntime: 'singlehtml-memory',
      items: [
        {
          itemId: secondId,
          updatedAt: '2026-12-15T10:00:00Z',
          markers: [
            {
              id: 'patch-owned-marker',
              itemId: secondId,
              order: 20,
              color: 'teal',
              quote: 'incoming patch quote',
              anchor: 'incoming patch quote',
              created: '2026-12-15T09:40:00Z',
              manual: true,
            },
          ],
        },
      ],
    });

    const firstMarkers = await backend.getMarkers(firstId);
    expect(
      firstMarkers.some(
        (marker) => marker.id === 'patch-owned-marker' && marker.quote === 'first owner quote',
      ),
    ).toBe(true);
    const secondMarkers = await backend.getMarkers(secondId);
    expect(secondMarkers).toHaveLength(1);
    expect(secondMarkers[0]?.id).not.toBe('patch-owned-marker');
    expect(secondMarkers[0]?.quote).toBe('incoming patch quote');
  });

  it('reports Portable mode until Workspace mode is implemented, even when the browser exposes FS Access (REQ-DUAL-03a/03c)', () => {
    const picker = () => Promise.resolve({});
    Object.defineProperty(window, 'showDirectoryPicker', {
      configurable: true,
      value: picker,
    });
    try {
      const capabilities = new MemoryBackend().capabilities();
      expect(capabilities.runtime).toBe('singlehtml-memory');
      expect(capabilities.canOpenLocalFolder).toBe(false);
    } finally {
      delete (window as { showDirectoryPicker?: unknown }).showDirectoryPicker;
    }
  });
});
