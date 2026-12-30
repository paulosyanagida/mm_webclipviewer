import { describe, expect, it } from 'vitest';
import { MemoryBackend } from '../src/adapters/memory/memoryBackend';
import { buildPatchRescueMarkerId } from '../src/core/patch/patchMerge';

describe('REQ-DUAL-01/03: MemoryBackend (Single-HTML BackendPort contract)', () => {
  const emptyBackend = () =>
    new MemoryBackend({
      schema: 1,
      exportedAt: '2026-12-15T00:00:00Z',
      collections: [],
      items: [],
      markers: [],
      notes: {},
    });

  const ingestPatchItem = async (backend: MemoryBackend, title: string, url: string) => {
    const result = await backend.ingestClip({
      title,
      url,
      format: 'html',
      body: `${title} body`,
      duplicatePolicy: 'create_new',
    });
    return result.item;
  };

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

    const noted = await backend.queryItemsPage({ nav: 'noted', search: '', sort: 'saved-desc' });
    expect(noted.totalCount).toBe(2);
    expect(noted.items).toHaveLength(2);
    expect(noted.completeness).toBe('final');

    const yellow = await backend.queryItemsPage({
      nav: 'color-yellow',
      search: '',
      sort: 'saved-desc',
    });
    expect(yellow.totalCount).toBe(1);
    expect(yellow.items).toHaveLength(1);
    expect(yellow.items[0]?.item.id).toBe('wc-20261031-0142');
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

  it('reserves replaceMarkers IDs that legitimately appear later in the same input', async () => {
    const backend = emptyBackend();
    const itemId = (
      await ingestPatchItem(
        backend,
        'Replace Reserve Target',
        'https://example.test/replace-reserve-target',
      )
    ).id;
    const markerAt = (id: string, order: number, quote: string) => ({
      id,
      itemId,
      order,
      color: 'blue' as const,
      quote,
      anchor: quote,
      created: '2026-12-15T09:40:00Z',
      manual: true,
    });

    const replaced = await backend.replaceMarkers(itemId, [
      markerAt('x', 10, 'first x quote'),
      markerAt('x', 20, 'duplicate x quote'),
      markerAt('x-rescued-1', 30, 'original later quote'),
    ]);

    expect(replaced.map((marker) => marker.id)).toEqual(['x', 'x-rescued-2', 'x-rescued-1']);
    expect(replaced.map((marker) => marker.quote)).toEqual([
      'first x quote',
      'duplicate x quote',
      'original later quote',
    ]);
    expect(new Set(replaced.map((marker) => marker.id)).size).toBe(3);
  });

  it('reassigns replaceMarkers IDs owned by other items instead of mixing ownership', async () => {
    const backend = emptyBackend();
    const firstId = (
      await ingestPatchItem(
        backend,
        'Patch Shared First',
        'https://example.test/patch-shared-first',
      )
    ).id;
    const secondId = (
      await ingestPatchItem(
        backend,
        'Patch Shared Second',
        'https://example.test/patch-shared-second',
      )
    ).id;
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
    const backend = emptyBackend();
    const firstId = (
      await ingestPatchItem(backend, 'Patch Owner First', 'https://example.test/patch-owner-first')
    ).id;
    const secondId = (
      await ingestPatchItem(
        backend,
        'Patch Owner Second',
        'https://example.test/patch-owner-second',
      )
    ).id;
    await backend.upsertMarker({
      id: 'patch-owned-marker',
      itemId: firstId,
      order: 10,
      color: 'blue',
      quote: 'first owner quote',
      anchor: 'first owner quote',
      created: '2026-12-15T09:30:00Z',
    });
    const thirdId = (
      await ingestPatchItem(backend, 'Patch Owner Third', 'https://example.test/patch-owner-third')
    ).id;
    const preExistingCollisionId = buildPatchRescueMarkerId(
      secondId,
      'patch-owned-marker',
      '2026-12-15T09:40:00Z',
      0,
    );
    await backend.upsertMarker({
      id: preExistingCollisionId,
      itemId: thirdId,
      order: 15,
      color: 'blue',
      quote: 'pre-existing local quote',
      anchor: 'pre-existing local quote',
      created: '2026-12-15T09:35:00Z',
    });

    const patch = {
      schema: 1 as const,
      exportedAt: '2026-12-15T10:00:00Z',
      baseSnapshotAt: '2026-12-15T09:00:00Z',
      sourceRuntime: 'singlehtml-memory' as const,
      items: [
        {
          itemId: secondId,
          updatedAt: '2026-12-15T10:00:00Z',
          markers: [
            {
              id: 'patch-owned-marker',
              itemId: secondId,
              order: 20,
              color: 'teal' as const,
              quote: 'incoming patch quote',
              anchor: 'incoming patch quote',
              created: '2026-12-15T09:40:00Z',
              manual: true,
            },
          ],
        },
      ],
    };
    await backend.applyPatch(patch);
    const afterFirstApply = await backend.getMarkers(secondId);
    const firstRescuedIncoming = afterFirstApply.find(
      (marker) => marker.quote === 'incoming patch quote',
    );
    expect(firstRescuedIncoming).toBeDefined();
    if (!firstRescuedIncoming) throw new Error('first rescued incoming marker missing');
    await backend.upsertMarker({
      ...firstRescuedIncoming,
      quote: 'locally edited rescued quote',
      anchor: 'locally edited rescued quote',
    });
    await backend.applyPatch(patch);

    const firstMarkers = await backend.getMarkers(firstId);
    expect(
      firstMarkers.some(
        (marker) => marker.id === 'patch-owned-marker' && marker.quote === 'first owner quote',
      ),
    ).toBe(true);
    const thirdMarkers = await backend.getMarkers(thirdId);
    expect(thirdMarkers).toHaveLength(1);
    expect(thirdMarkers[0]?.id).toBe(preExistingCollisionId);
    expect(thirdMarkers[0]?.quote).toBe('pre-existing local quote');
    const secondMarkers = await backend.getMarkers(secondId);
    expect(secondMarkers).toHaveLength(1);
    const incomingMarkers = secondMarkers.filter(
      (marker) => marker.quote === 'incoming patch quote',
    );
    expect(incomingMarkers).toHaveLength(1);
    expect(incomingMarkers[0]?.id).toBe(firstRescuedIncoming?.id);
    expect(incomingMarkers[0]?.id).not.toBe('patch-owned-marker');
  });

  it('builds rescue marker IDs with reversible UTF-8 hex provenance', () => {
    expect(buildPatchRescueMarkerId('item-1', 'base/二者', '2026-12-15T09:40:00Z', 0)).toBe(
      'patch-rescue-6974656d2d31-626173652fe4ba8ce88085-323032362d31322d31355430393a34303a30305a-0',
    );
  });

  it('does not overwrite an unrelated target-item marker whose ID matches a rescue candidate', async () => {
    const backend = emptyBackend();
    const firstId = (
      await ingestPatchItem(
        backend,
        'Patch Target Collision First',
        'https://example.test/patch-target-collision-first',
      )
    ).id;
    const targetId = (
      await ingestPatchItem(
        backend,
        'Patch Target Collision Target',
        'https://example.test/patch-target-collision-target',
      )
    ).id;
    await backend.upsertMarker({
      id: 'patch-target-marker',
      itemId: firstId,
      order: 10,
      color: 'blue',
      quote: 'first owner quote',
      anchor: 'first owner quote',
      created: '2026-12-15T09:30:00Z',
    });
    const unrelatedId = buildPatchRescueMarkerId(
      targetId,
      'patch-target-marker',
      '2026-12-15T09:40:00Z',
      0,
    );
    await backend.upsertMarker({
      id: unrelatedId,
      itemId: targetId,
      order: 15,
      color: 'blue',
      quote: 'unrelated target quote',
      note: 'unrelated target note',
      anchor: 'unrelated target quote',
      created: '2026-12-15T09:35:00Z',
    });

    const patch = {
      schema: 1 as const,
      exportedAt: '2026-12-15T10:00:00Z',
      baseSnapshotAt: '2026-12-15T09:00:00Z',
      sourceRuntime: 'singlehtml-memory' as const,
      items: [
        {
          itemId: targetId,
          updatedAt: '2026-12-15T10:00:00Z',
          markers: [
            {
              id: 'patch-target-marker',
              itemId: targetId,
              order: 20,
              color: 'teal' as const,
              quote: 'incoming patch quote',
              anchor: 'incoming patch quote',
              created: '2026-12-15T09:40:00Z',
              manual: true,
            },
          ],
        },
      ],
    };
    await backend.applyPatch(patch);
    const markers = await backend.getMarkers(targetId);
    expect(markers).toHaveLength(2);
    const unrelated = markers.find((marker) => marker.id === unrelatedId);
    expect(unrelated?.quote).toBe('unrelated target quote');
    expect(unrelated?.note).toBe('unrelated target note');
    const incoming = markers.find((marker) => marker.quote === 'incoming patch quote');
    expect(incoming).toBeDefined();
    expect(incoming?.id).not.toBe(unrelatedId);

    await backend.applyPatch(patch);
    const reapplied = await backend.getMarkers(targetId);
    expect(reapplied).toHaveLength(2);
    expect(reapplied.filter((marker) => marker.quote === 'incoming patch quote')).toHaveLength(1);
  });

  it('reuses the prior rescued patch marker after the original owner is deleted', async () => {
    const backend = emptyBackend();
    const ownerId = (
      await ingestPatchItem(
        backend,
        'Patch Reapply Owner',
        'https://example.test/patch-reapply-owner',
      )
    ).id;
    const targetId = (
      await ingestPatchItem(
        backend,
        'Patch Reapply Target',
        'https://example.test/patch-reapply-target',
      )
    ).id;
    await backend.upsertMarker({
      id: 'patch-reapply-marker',
      itemId: ownerId,
      order: 10,
      color: 'blue',
      quote: 'original owner quote',
      anchor: 'original owner quote',
      created: '2026-12-15T09:30:00Z',
    });
    const patch = {
      schema: 1 as const,
      exportedAt: '2026-12-15T10:00:00Z',
      baseSnapshotAt: '2026-12-15T09:00:00Z',
      sourceRuntime: 'singlehtml-memory' as const,
      items: [
        {
          itemId: targetId,
          updatedAt: '2026-12-15T10:00:00Z',
          markers: [
            {
              id: 'patch-reapply-marker',
              itemId: targetId,
              order: 20,
              color: 'teal' as const,
              quote: 'reapplied rescued quote',
              note: 'reapplied rescued note',
              anchor: 'reapplied rescued quote',
              created: '2026-12-15T09:40:00Z',
              manual: true,
            },
          ],
        },
      ],
    };

    await backend.applyPatch(patch);
    const firstApplied = await backend.getMarkers(targetId);
    expect(firstApplied).toHaveLength(1);
    const rescuedId = firstApplied[0]?.id;
    expect(rescuedId).toBeDefined();
    expect(rescuedId).not.toBe('patch-reapply-marker');
    expect(firstApplied[0]?.quote).toBe('reapplied rescued quote');
    expect(firstApplied[0]?.note).toBe('reapplied rescued note');

    await backend.deleteMarker(ownerId, 'patch-reapply-marker');
    await backend.applyPatch(patch);

    const reapplied = await backend.getMarkers(targetId);
    expect(reapplied).toHaveLength(1);
    expect(reapplied[0]?.id).toBe(rescuedId);
    expect(reapplied.filter((marker) => marker.quote === 'reapplied rescued quote')).toHaveLength(
      1,
    );
    expect(reapplied.filter((marker) => marker.note === 'reapplied rescued note')).toHaveLength(1);
    expect(await backend.getMarkers(ownerId)).toHaveLength(0);
  });

  it('reserves marker IDs that legitimately appear later in the same patch', async () => {
    const backend = emptyBackend();
    const firstId = (
      await ingestPatchItem(
        backend,
        'Patch Reserve First',
        'https://example.test/patch-reserve-first',
      )
    ).id;
    const secondId = (
      await ingestPatchItem(
        backend,
        'Patch Reserve Second',
        'https://example.test/patch-reserve-second',
      )
    ).id;
    await backend.upsertMarker({
      id: 'patch-shared-marker',
      itemId: firstId,
      order: 10,
      color: 'blue',
      quote: 'first owner quote',
      anchor: 'first owner quote',
      created: '2026-12-15T09:30:00Z',
    });
    const reservedLaterId = buildPatchRescueMarkerId(
      secondId,
      'patch-shared-marker',
      '2026-12-15T09:40:00Z',
      0,
    );

    const patch = {
      schema: 1 as const,
      exportedAt: '2026-12-15T10:00:00Z',
      baseSnapshotAt: '2026-12-15T09:00:00Z',
      sourceRuntime: 'singlehtml-memory' as const,
      items: [
        {
          itemId: secondId,
          updatedAt: '2026-12-15T10:00:00Z',
          markers: [
            {
              id: 'patch-shared-marker',
              itemId: secondId,
              order: 20,
              color: 'teal' as const,
              quote: 'collision incoming quote',
              anchor: 'collision incoming quote',
              created: '2026-12-15T09:40:00Z',
              manual: true,
            },
            {
              id: reservedLaterId,
              itemId: secondId,
              order: 30,
              color: 'purple' as const,
              quote: 'legitimate later quote',
              anchor: 'legitimate later quote',
              created: '2026-12-15T09:45:00Z',
              manual: true,
            },
          ],
        },
      ],
    };
    await backend.applyPatch(patch);

    const expectBothQuotes = (markers: readonly import('../src/core/types/clip').Marker[]) => {
      expect(markers).toHaveLength(2);
      expect(markers.some((marker) => marker.quote === 'collision incoming quote')).toBe(true);
      expect(markers.some((marker) => marker.quote === 'legitimate later quote')).toBe(true);
      expect(
        markers.some(
          (marker) => marker.id === reservedLaterId && marker.quote === 'legitimate later quote',
        ),
      ).toBe(true);
    };
    expectBothQuotes(await backend.getMarkers(secondId));
    await backend.applyPatch(patch);
    expectBothQuotes(await backend.getMarkers(secondId));

    const firstMarkers = await backend.getMarkers(firstId);
    expect(firstMarkers).toHaveLength(1);
    expect(firstMarkers[0]?.quote).toBe('first owner quote');
  });

  it('preserves duplicate incoming marker IDs in one patch instead of overwriting them', async () => {
    const backend = emptyBackend();
    const secondId = (
      await ingestPatchItem(
        backend,
        'Patch Duplicate Target',
        'https://example.test/patch-duplicate-target',
      )
    ).id;
    const duplicateMarker = (order: number, quote: string) => ({
      id: 'patch-duplicate-marker',
      itemId: secondId,
      order,
      color: 'teal' as const,
      quote,
      anchor: quote,
      created: '2026-12-15T09:40:00Z',
      manual: true,
    });
    const patch = {
      schema: 1 as const,
      exportedAt: '2026-12-15T10:00:00Z',
      baseSnapshotAt: '2026-12-15T09:00:00Z',
      sourceRuntime: 'singlehtml-memory' as const,
      items: [
        {
          itemId: secondId,
          updatedAt: '2026-12-15T10:00:00Z',
          markers: [
            duplicateMarker(20, 'first duplicate incoming quote'),
            duplicateMarker(30, 'second duplicate incoming quote'),
          ],
        },
      ],
    };
    await backend.applyPatch(patch);

    const expectBothDuplicates = (markers: readonly import('../src/core/types/clip').Marker[]) => {
      const incoming = markers.filter((marker) =>
        marker.quote.includes('duplicate incoming quote'),
      );
      expect(incoming).toHaveLength(2);
      expect(new Set(incoming.map((marker) => marker.id)).size).toBe(2);
      expect(incoming.some((marker) => marker.quote === 'first duplicate incoming quote')).toBe(
        true,
      );
      expect(incoming.some((marker) => marker.quote === 'second duplicate incoming quote')).toBe(
        true,
      );
    };
    expectBothDuplicates(await backend.getMarkers(secondId));
    await backend.applyPatch(patch);
    expectBothDuplicates(await backend.getMarkers(secondId));
  });

  it('stays Portable runtime while advertising Workspace upgradability only when the browser exposes FS Access (REQ-DUAL-03a/03c, Slice 3.2A)', () => {
    const picker = () => Promise.resolve({});
    Object.defineProperty(window, 'showDirectoryPicker', {
      configurable: true,
      value: picker,
    });
    try {
      const capabilities = new MemoryBackend().capabilities();
      expect(capabilities.runtime).toBe('singlehtml-memory');
      // Slice 3.2A: Chromium desktops can upgrade into Workspace mode, so the capability
      // advertises availability while the runtime itself remains `singlehtml-memory`.
      expect(capabilities.canOpenLocalFolder).toBe(true);
    } finally {
      delete (window as { showDirectoryPicker?: unknown }).showDirectoryPicker;
    }
    // Without the picker (Safari/Firefox/jsdom) the capability stays closed.
    expect(new MemoryBackend().capabilities().canOpenLocalFolder).toBe(false);
  });
});
