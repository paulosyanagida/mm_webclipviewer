import { describe, expect, it } from 'vitest';
import type { IpcInvokeFn } from '../src/adapters/tauri/bindings';
import { TauriBackend } from '../src/adapters/tauri/tauriBackend';
import type { ListQuery } from '../src/core/types/clip';

describe('Phase 1A: TauriBackend Read-Only IPC contract & boundary validation', () => {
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
    const markers = await backend.getMarkers('wc-1');
    expect(markers[0]?.color).toBe('yellow');
    expect(markers[0]?.note).toBe('inline quote note');

    const note = await backend.getNote('wc-1');
    expect(note).toBe('## ノート本文');

    expect(calls).toEqual([
      { cmd: 'list_collections' },
      { cmd: 'list_known_tags' },
      { cmd: 'get_nav_counts' },
      { cmd: 'query_items', args: { query } },
      { cmd: 'get_item', args: { id: 'wc-1' } },
      { cmd: 'get_markers', args: { itemId: 'wc-1' } },
      { cmd: 'get_note', args: { itemId: 'wc-1' } },
    ]);
  });

  it('rejects malformed IPC responses in strictIpc mode instead of silently corrupting state', async () => {
    const brokenInvoke: IpcInvokeFn = async <T>(): Promise<T> => ({ broken: true }) as unknown as T;
    const backend = new TauriBackend({ invoker: brokenInvoke, strictIpc: true });

    await expect(backend.listCollections()).rejects.toThrow('[IPC-CONTRACT]');
    await expect(backend.getNavCounts()).rejects.toThrow('[IPC-CONTRACT]');
    await expect(backend.getNote('wc-1')).rejects.toThrow('[IPC-CONTRACT]');
  });
});
