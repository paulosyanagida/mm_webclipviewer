import { describe, expect, it } from 'vitest';
import type { IpcInvokeFn } from '../src/adapters/tauri/bindings';
import { TauriBackend } from '../src/adapters/tauri/tauriBackend';
import type { ListQuery, Marker } from '../src/core/types/clip';

describe('Phase 1A & 2A: TauriBackend Read/Write IPC contract & boundary validation', () => {
  it('invokes exact Rust command names with camelCase wire payloads and normalizes legacy colors', async () => {
    const calls: { cmd: string; args?: Record<string, unknown> }[] = [];

    const mockInvoke: IpcInvokeFn = async <T>(
      cmd: string,
      args?: Record<string, unknown>,
    ): Promise<T> => {
      calls.push(args ? { cmd, args } : { cmd });
      switch (cmd) {
        case 'list_collections':
          return [{ id: 'unsorted', name: '未分類', isSystem: true, children: [] }] as T;
        case 'list_known_tags':
          return ['rust', 'sqlite'] as T;
        case 'get_nav_counts':
          return {
            all: 1,
            unread: 1,
            fav: 0,
            noted: 1,
            trash: 0,
            collections: { unsorted: 1 },
            tags: { rust: 1 },
            colors: {
              yellow: 1,
              orange: 0,
              red: 0,
              pink: 0,
              purple: 0,
              indigo: 0,
              blue: 0,
              cyan: 0,
              teal: 0,
              green: 0,
              brown: 0,
              gray: 0,
            },
          } as T;
        case 'query_items':
          return [] as T;
        case 'get_item':
          return null as T;
        case 'get_original_html':
          return '<article><p>Original</p></article>' as T;
        case 'get_markers':
          return [
            {
              id: 'mk-1',
              itemId: 'wc-1',
              order: 10,
              color: 'amber', // legacy alias normalized at boundary
              quote: 'quoted text',
              note: 'inline quote note',
              anchor: '§1',
              created: '2026-12-15',
            },
          ] as T;
        case 'get_note':
          return '## ノート本文' as T;
        case 'toggle_fav':
        case 'toggle_read':
          return null as T;
        case 'save_note':
        case 'delete_marker':
          return undefined as T;
        case 'upsert_marker':
          return (args?.marker ?? null) as T;
        case 'replace_markers':
          return (args?.markers ?? []) as T;
        case 'get_bundle_children':
        case 'reorder_bundle_children':
          return [
            {
              id: 'wc-b-p1',
              bundleId: 'wc-b',
              sortOrder: 10,
              title: 'ページ 1',
              url: 'https://example.test/p1',
              host: 'example.test',
              fileRelPath: 'pages/p1.md',
              excerpt: '要約',
              headings: ['H1'],
              saved: '2026-12-15',
              updated: '2026-12-15',
              sizeBytes: 1200,
              unread: true,
              fav: false,
            },
          ] as T;
        case 'create_bundle':
          return null as T;
        case 'set_items_read':
        case 'add_tag_to_items':
        case 'remove_tag_from_items':
        case 'move_items_to_collection':
        case 'trash_items':
        case 'restore_items':
        case 'purge_items':
          return undefined as T;
        case 'apply_patch':
          return {
            appliedItems: 1,
            skippedItems: 0,
            updatedMarkers: 2,
            updatedNotes: 1,
            conflicts: [],
          } as T;
        default:
          throw new Error(`Unexpected command: ${cmd}`);
      }
    };

    const backend = new TauriBackend({ invoker: mockInvoke, strictIpc: true });
    expect(backend.capabilities().runtime).toBe('tauri');

    const cols = await backend.listCollections();
    expect(cols[0]?.id).toBe('unsorted');
    expect(cols[0]?.isSystem).toBe(true);

    const tags = await backend.listKnownTags();
    expect(tags).toEqual(['rust', 'sqlite']);

    const counts = await backend.getNavCounts();
    expect(counts.all).toBe(1);
    expect(counts.colors.yellow).toBe(1);

    const query: ListQuery = {
      nav: 'all',
      search: 'type:html 索引',
      sort: 'saved-desc',
      limit: 50,
      offset: 0,
    };
    await backend.queryItems(query);
    await backend.getItem('wc-1');
    expect(await backend.getOriginalHtml('wc-1')).toBe('<article><p>Original</p></article>');

    const markers = await backend.getMarkers('wc-1');
    expect(markers[0]?.color).toBe('yellow');
    expect(markers[0]?.note).toBe('inline quote note');

    const note = await backend.getNote('wc-1');
    expect(note).toBe('## ノート本文');

    // Phase 2A write IPC round-trip
    await backend.toggleFav('wc-1');
    await backend.toggleRead('wc-1');
    await backend.saveNote('wc-1', '## 更新済み');
    const newMarker: Marker = {
      id: 'mk-2',
      itemId: 'wc-1',
      order: 20,
      color: 'orange',
      quote: 'orange highlight',
      note: 'quote note',
      anchor: '§2',
      created: '2026-12-15',
    };
    const upserted = await backend.upsertMarker(newMarker);
    expect(upserted.color).toBe('orange');
    await backend.deleteMarker('wc-1', 'mk-2');
    const replaced = await backend.replaceMarkers('wc-1', [newMarker]);
    expect(replaced).toHaveLength(1);

    // Phase 2B bundle, bulk, trash/purge, and patch IPC round-trip
    const children = await backend.getBundleChildren('wc-b');
    expect(children[0]?.id).toBe('wc-b-p1');
    await backend.reorderBundleChildren('wc-b', ['wc-b-p1']);
    await backend.createBundle(['wc-1', 'wc-2'], 'Bundle');
    await backend.setItemsRead(['wc-1'], false);
    await backend.addTagToItems(['wc-1'], 'rust');
    await backend.removeTagFromItems(['wc-1'], 'rust');
    await backend.moveItemsToCollection(['wc-1'], '開発');
    await backend.trashItems(['wc-1']);
    await backend.restoreItems(['wc-1']);
    await backend.purgeItems(['wc-1']);
    const report = await backend.applyPatch({
      schema: 1,
      exportedAt: '2026-12-15T00:00:00Z',
      baseSnapshotAt: '2026-12-15T00:00:00Z',
      sourceRuntime: 'singlehtml-memory',
      items: [],
    });
    expect(report.appliedItems).toBe(1);
    expect(report.updatedMarkers).toBe(2);

    expect(calls.map((c) => c.cmd)).toEqual([
      'list_collections',
      'list_known_tags',
      'get_nav_counts',
      'query_items',
      'get_item',
      'get_original_html',
      'get_markers',
      'get_note',
      'toggle_fav',
      'toggle_read',
      'save_note',
      'upsert_marker',
      'delete_marker',
      'replace_markers',
      'get_bundle_children',
      'reorder_bundle_children',
      'create_bundle',
      'set_items_read',
      'add_tag_to_items',
      'remove_tag_from_items',
      'move_items_to_collection',
      'trash_items',
      'restore_items',
      'purge_items',
      'apply_patch',
    ]);
  });

  it('rejects malformed IPC responses in strictIpc mode instead of silently corrupting state', async () => {
    const brokenInvoke: IpcInvokeFn = async <T>(): Promise<T> => ({ broken: true }) as unknown as T;
    const backend = new TauriBackend({ invoker: brokenInvoke, strictIpc: true });

    await expect(backend.listCollections()).rejects.toThrow('[IPC-CONTRACT]');
    await expect(backend.getNavCounts()).rejects.toThrow('[IPC-CONTRACT]');
    await expect(backend.getNote('wc-1')).rejects.toThrow('[IPC-CONTRACT]');
    await expect(backend.getOriginalHtml('wc-1')).rejects.toThrow('[IPC-CONTRACT]');
    await expect(backend.getBundleChildren('wc-b')).rejects.toThrow('[IPC-CONTRACT]');
    await expect(
      backend.applyPatch({
        schema: 1,
        exportedAt: '2026-12-15T00:00:00Z',
        baseSnapshotAt: '2026-12-15T00:00:00Z',
        sourceRuntime: 'singlehtml-memory',
        items: [],
      }),
    ).rejects.toThrow('[IPC-CONTRACT]');
  });
});
