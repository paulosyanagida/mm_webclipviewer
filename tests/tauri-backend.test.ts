import { describe, expect, it, vi } from 'vitest';
import type { IpcInvokeFn } from '../src/adapters/tauri/bindings';
import { TauriBackend } from '../src/adapters/tauri/tauriBackend';
import type { ListQuery, Marker } from '../src/core/types/clip';

describe('Phase 1A & 2A: TauriBackend Read/Write IPC contract & boundary validation', () => {
  it('receives one selection in ordered, bounded IPC messages even after the invoke resolves', async () => {
    const query: ListQuery = { nav: 'all', search: 'body', sort: 'saved-desc', limit: 201 };
    const ids = Array.from({ length: 201 }, (_, i) => `item-${i}`);
    vi.stubGlobal('__TAURI_INTERNALS__', { transformCallback: () => 1 });
    try {
      let batches = [ids.slice(0, 200), ids.slice(200), []];
      const invoker: IpcInvokeFn = async <T>(cmd: string, args?: unknown) => {
        expect(cmd).toBe('stream_item_ids');
        const { channel } = args as { channel: { onmessage: (batch: string[]) => void } };
        setTimeout(() => {
          for (const batch of batches) channel.onmessage(batch);
        }, 0);
        return undefined as T;
      };
      const backend = new TauriBackend({ invoker, strictIpc: true });
      expect(await backend.queryItemIds(query)).toEqual(ids);
      batches = [ids, []];
      await expect(backend.queryItemIds(query)).rejects.toThrow('IPC-CONTRACT');
      batches = [['x'], ['x'], []];
      await expect(backend.queryItemIds(query)).rejects.toThrow('IPC-CONTRACT');
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('validates paged selection metadata, positions and link candidates (REQ-LIST-05, REQ-INSP-05)', async () => {
    const query: ListQuery = { nav: 'all', sort: 'title-asc', search: '', offset: 50, limit: 1 };
    const ids = ['x'];
    const item = {
      id: 'x',
      title: 'X',
      host: 'example.com',
      format: 'html',
      tags: [],
      unread: true,
      collection: 'a',
      body: '',
      size: '1 KB',
      fav: false,
      url: '',
      path: '',
      excerpt: '',
      saved: '',
      updated: '',
    };
    const calls: unknown[] = [];
    const responses: unknown[] = [
      ids,
      [50, null],
      [item],
      [item],
      [5],
      [-1],
      [{ id: 'wrong' }],
      [{}],
    ];
    const invoker: IpcInvokeFn = async <T>(cmd: string, args?: unknown) => {
      calls.push([cmd, args]);
      return responses.shift() as T;
    };
    const backend = new TauriBackend({ invoker, strictIpc: true });
    expect(await backend.queryItemIds(query)).toEqual(ids);
    expect(await backend.findItemPositionsInQuery(query, ['x', 'y'])).toEqual([50, null]);
    expect(await backend.getItemsByIds(ids)).toEqual([item]);
    expect(await backend.searchLinkCandidates('src', 'X')).toEqual([item]);
    expect(calls).toEqual([
      ['query_item_ids', { query }],
      ['find_item_positions_in_query', { query, ids: ['x', 'y'] }],
      ['get_items_by_ids', { ids }],
      ['search_link_candidates', { sourceId: 'src', text: 'X' }],
    ]);
    await expect(backend.queryItemIds(query)).rejects.toThrow('IPC-CONTRACT');
    await expect(backend.findItemPositionsInQuery(query, ids)).rejects.toThrow('IPC-CONTRACT');
    await expect(backend.getItemsByIds(ids)).rejects.toThrow('IPC-CONTRACT');
    await expect(backend.searchLinkCandidates('src', 'X')).rejects.toThrow('IPC-CONTRACT');
  });
  it('invokes exact Rust command names with camelCase wire payloads and normalizes legacy colors', async () => {
    const calls: { cmd: string; args?: unknown }[] = [];

    const mockInvoke: IpcInvokeFn = async <T>(cmd: string, args?: unknown): Promise<T> => {
      calls.push(args ? { cmd, args } : { cmd });
      const recordArgs =
        args &&
        typeof args === 'object' &&
        !ArrayBuffer.isView(args) &&
        !(args instanceof ArrayBuffer)
          ? (args as Record<string, unknown>)
          : {};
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
        case 'query_items_page':
          return {
            items: [],
            totalCount: 0,
            offset: 0,
            limit: 50,
            hasMore: false,
            completeness: 'final',
          } as T;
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
          return (recordArgs.marker ?? null) as T;
        case 'replace_markers':
          return (recordArgs.markers ?? []) as T;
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
        case 'create_collection':
          return {
            id: 'col-new',
            name: String(recordArgs.name ?? '新規'),
            children: [],
          } as T;
        case 'get_item_links':
        case 'add_item_link':
        case 'remove_item_link':
          return {
            outgoing: [{ id: 'wc-2', title: '関連', host: 'example.test', format: 'html' }],
            backlinks: [],
          } as T;
        case 'update_item_url':
          return null as T;
        case 'ingest_clip':
          return {
            status: 'created',
            canonicalUrl: 'https://example.test/post',
            item: {
              id: 'wc-new-1',
              title: '新規記事',
              host: 'example.test',
              url: 'https://example.test/post',
              format: 'html',
              saved: '2026-12-15',
              updated: '2026-12-15',
              collection: '未分類',
              tags: [],
              unread: true,
              fav: false,
              path: 'clips/2026/12/15/wc-new-1/',
              excerpt: '抜粋',
              size: '1 KB',
              body: '本文',
            },
          } as T;
        case 'check_external_note_change':
          return {
            itemId: 'wc-1',
            diskNote: '外部メモ',
            diskHash: '0123456789abcdef',
            changed: true,
          } as T;
        case 'resolve_note_conflict':
          return {
            activeNote: '外部メモ',
            activeHash: '0123456789abcdef',
            conflictFile: 'wc-1_note.conflict-2026.md',
          } as T;
        case 'get_app_settings':
        case 'save_app_settings':
          return {
            theme: 'Dark',
            readingFontSize: 18,
            readingFontFamily: 'serif',
            readingFontCustom: '',
            externalEditorCommand: 'mm_editor',
            watchDebounceMs: 300,
            maxImportSizeMb: 100,
          } as T;
        case 'export_backup':
          return {
            destination: '/tmp/backups/state-2026.sqlite',
            sizeBytes: 4096,
            createdAt: '2026-12-15T00:00:00Z',
          } as T;
        case 'clear_cache':
          return undefined as T;
        case 'open_in_external_editor':
          return '/tmp/notes/wc-1_note.md' as T;
        case 'reveal_in_file_manager':
          return '/tmp/clips/wc-1' as T;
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
    const page = await backend.queryItemsPage(query);
    expect(page.completeness).toBe('final');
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

    // Phase 3 IPC round-trip
    const createdCol = await backend.createCollection('研究ノート');
    expect(createdCol.name).toBe('研究ノート');
    expect((await backend.getItemLinks('wc-1')).outgoing).toHaveLength(1);
    await backend.addItemLink('wc-1', 'wc-2');
    await backend.removeItemLink('wc-1', 'wc-2');
    await backend.updateItemUrl('wc-1', 'https://example.test/updated');
    const ingested = await backend.ingestClip({
      title: '新規記事',
      url: 'https://example.test/post',
      format: 'html',
    });
    expect(ingested.status).toBe('created');
    expect((await backend.checkExternalNoteChange('wc-1', '0000')).changed).toBe(true);
    expect(
      (await backend.resolveNoteConflict('wc-1', 'draft', 'keep_external')).conflictFile,
    ).toContain('.conflict-');
    expect((await backend.getAppSettings()).readingFontSize).toBe(18);
    expect(
      (
        await backend.saveAppSettings({
          theme: 'Dark',
          readingFontSize: 18,
          readingFontFamily: 'serif',
          readingFontCustom: '',
          externalEditorCommand: 'mm_editor',
          watchDebounceMs: 300,
          maxImportSizeMb: 100,
          autoMarkRead: false,
          autoMarkReadDelaySec: 3,
          autoMarkReadOnScrollEnd: true,
        })
      ).readingFontFamily,
    ).toBe('serif');
    expect((await backend.exportBackup()).sizeBytes).toBe(4096);
    await backend.clearCache();
    expect(await backend.openInExternalEditor('wc-1', 'note')).toContain('_note.md');
    expect(await backend.revealInFileManager('wc-1')).toContain('wc-1');

    expect(calls.map((c) => c.cmd)).toEqual([
      'list_collections',
      'list_known_tags',
      'get_nav_counts',
      'query_items_page',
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
      'create_collection',
      'get_item_links',
      'add_item_link',
      'remove_item_link',
      'update_item_url',
      'ingest_clip',
      'check_external_note_change',
      'resolve_note_conflict',
      'get_app_settings',
      'save_app_settings',
      'export_backup',
      'clear_cache',
      'open_in_external_editor',
      'reveal_in_file_manager',
    ]);
  });

  it('never falls back to MemoryBackend after IPC failure by default (REQ-DUAL-01, REQ-NFR-02)', async () => {
    const failingInvoke: IpcInvokeFn = async <T>(): Promise<T> => {
      throw new Error('sqlite write failed');
    };
    const backend = new TauriBackend({ invoker: failingInvoke });

    await expect(backend.exportBackup()).rejects.toThrow('sqlite write failed');
    await expect(backend.saveNote('wc-1', 'draft')).rejects.toThrow('sqlite write failed');
    await expect(
      backend.queryItemsPage({ nav: 'all', search: '', sort: 'saved-desc' }),
    ).rejects.toThrow('sqlite write failed');
  });

  it('stages original binary bytes through chunked raw IPC and sends only an asset token to ingest_clip (REQ-DATA-01/03)', async () => {
    const calls: { cmd: string; args?: unknown }[] = [];
    const mockInvoke: IpcInvokeFn = async <T>(cmd: string, args?: unknown): Promise<T> => {
      calls.push({ cmd, args });
      if (cmd === 'begin_ingest_asset') return 'asset-token-1' as T;
      if (cmd === 'append_ingest_asset_chunk') return undefined as T;
      if (cmd === 'ingest_clip') {
        return {
          status: 'created',
          canonicalUrl: 'file:///local/paper.pdf',
          item: {
            id: 'wc-pdf-1',
            title: 'paper',
            host: 'local',
            url: 'file:///local/paper.pdf',
            format: 'pdf',
            saved: '2026-12-16',
            updated: '2026-12-16',
            collection: '未分類',
            tags: [],
            unread: true,
            fav: false,
            path: 'clips/2026/12/16/wc-pdf-1/',
            excerpt: 'PDF',
            size: '3 B',
            body: 'PDF の抽出本文',
          },
        } as T;
      }
      throw new Error(`Unexpected command: ${cmd}`);
    };
    const backend = new TauriBackend({ invoker: mockInvoke });

    await backend.ingestClip({
      title: 'paper',
      url: 'file:///local/paper.pdf',
      format: 'pdf',
      fileName: 'paper.pdf',
      body: 'PDF の抽出本文',
      originalFileBytes: new Uint8Array([1, 2, 3]),
      sizeBytes: 3,
    });

    expect(calls.map((c) => c.cmd)).toEqual([
      'begin_ingest_asset',
      'append_ingest_asset_chunk',
      'ingest_clip',
    ]);
    expect(calls[0]?.args).toEqual({ sizeBytes: 3 });
    expect(calls[1]?.args).toBeInstanceOf(Uint8Array);
    const ingestArgs = calls[2]?.args as { input?: Record<string, unknown> } | undefined;
    expect(ingestArgs?.input?.assetToken).toBe('asset-token-1');
    expect(ingestArgs?.input).not.toHaveProperty('originalFileBytes');
  });

  it('streams large assets in bounded chunks through begin/append frames and never as one blob (REQ-INGEST-03, Slice 1B)', async () => {
    const calls: { cmd: string; args?: unknown }[] = [];
    const mockInvoke: IpcInvokeFn = async <T>(cmd: string, args?: unknown): Promise<T> => {
      calls.push({ cmd, args });
      if (cmd === 'begin_ingest_asset') return 'asset-token-x' as T;
      if (cmd === 'append_ingest_asset_chunk') return undefined as T;
      throw new Error(`Unexpected command: ${cmd}`);
    };
    const backend = new TauriBackend({ invoker: mockInvoke });

    const size = 4 * 1024 * 1024 + 100; // one full chunk + remainder
    const blob = new Blob([new Uint8Array(size)]);
    const token = await backend.stageClipAsset(blob);

    expect(token).toBe('asset-token-x');
    expect(calls[0]?.cmd).toBe('begin_ingest_asset');
    expect((calls[0]?.args as { sizeBytes?: number })?.sizeBytes).toBe(size);
    const appends = calls.filter((c) => c.cmd === 'append_ingest_asset_chunk');
    expect(appends.length).toBe(2);
    for (const append of appends) {
      const frame = append.args as Uint8Array;
      expect(frame).toBeInstanceOf(Uint8Array);
      const tokenLen = frame[0] ?? 0;
      const tokenText = new TextDecoder().decode(frame.slice(1, 1 + tokenLen));
      expect(tokenText).toBe('asset-token-x');
      // frame carries exactly one bounded chunk, never the whole payload
      expect(frame.length).toBeLessThanOrEqual(4 * 1024 * 1024 + 1 + tokenLen);
    }
    const firstLen = (appends[0]?.args as Uint8Array | undefined)?.length ?? 0;
    const secondLen = (appends[1]?.args as Uint8Array | undefined)?.length ?? 0;
    const tokenOverhead = 1 + 'asset-token-x'.length;
    expect(firstLen - tokenOverhead).toBe(4 * 1024 * 1024);
    expect(secondLen - tokenOverhead).toBe(100);
    // no single full-size frame was ever sent
    expect(firstLen + secondLen - 2 * tokenOverhead).toBe(size);
  });

  it('discards partial staging when a chunk append fails (Slice 1B)', async () => {
    const calls: string[] = [];
    const mockInvoke: IpcInvokeFn = async <T>(cmd: string): Promise<T> => {
      calls.push(cmd);
      if (cmd === 'begin_ingest_asset') return 'tok' as T;
      if (cmd === 'append_ingest_asset_chunk') throw new Error('ipc write failed');
      if (cmd === 'discard_ingest_asset') return undefined as T;
      throw new Error(`Unexpected command: ${cmd}`);
    };
    const backend = new TauriBackend({ invoker: mockInvoke });
    await expect(backend.stageClipAsset(new Blob([new Uint8Array(10)]))).rejects.toThrow(
      'ipc write failed',
    );
    expect(calls).toEqual([
      'begin_ingest_asset',
      'append_ingest_asset_chunk',
      'discard_ingest_asset',
    ]);
  });

  it('delegates discardClipAsset to discard_ingest_asset IPC (Slice 1B)', async () => {
    const calls: { cmd: string; args?: unknown }[] = [];
    const mockInvoke: IpcInvokeFn = async <T>(cmd: string, args?: unknown): Promise<T> => {
      calls.push({ cmd, args });
      return undefined as T;
    };
    const backend = new TauriBackend({ invoker: mockInvoke });
    await backend.discardClipAsset('tok-1');
    expect(calls).toEqual([{ cmd: 'discard_ingest_asset', args: { token: 'tok-1' } }]);
  });

  it('checks duplicates through metadata-only check_clip_duplicate IPC (ADR-07, Slice 1B)', async () => {
    const calls: { cmd: string; args?: unknown }[] = [];
    const existing = {
      id: 'wc-dup-1',
      title: 'existing',
      host: 'example.com',
      url: 'https://example.com/a',
      format: 'html',
      saved: '2026-12-16',
      updated: '2026-12-16',
      collection: '未分類',
      tags: [],
      unread: true,
      fav: false,
      path: 'clips/x/',
      excerpt: 'e',
      size: '1 KB',
      body: 'b',
    };
    const mockInvoke: IpcInvokeFn = async <T>(cmd: string, args?: unknown): Promise<T> => {
      calls.push({ cmd, args });
      if (cmd === 'check_clip_duplicate') return existing as T;
      throw new Error(`Unexpected command: ${cmd}`);
    };
    const backend = new TauriBackend({ invoker: mockInvoke });
    const hit = await backend.checkDuplicateClip('https://example.com/a');
    expect(calls).toEqual([
      { cmd: 'check_clip_duplicate', args: { url: 'https://example.com/a' } },
    ]);
    expect(hit?.id).toBe('wc-dup-1');
  });

  it('exports Desktop patch through real export_patch IPC instead of empty memory fallback (REQ-DUAL-03a/03b)', async () => {
    const calls: string[] = [];
    const patch = {
      schema: 1,
      exportedAt: '2026-12-16T00:00:00Z',
      baseSnapshotAt: '2026-12-15T00:00:00Z',
      sourceRuntime: 'tauri',
      items: [
        {
          itemId: 'wc-real-1',
          updatedAt: '2026-12-16T00:00:00Z',
          fav: true,
        },
      ],
      outOfScope: {
        newItems: 1,
        contentItems: 2,
        removedItems: 0,
        structureChanges: 3,
      },
    } as const;
    const mockInvoke: IpcInvokeFn = async <T>(cmd: string): Promise<T> => {
      calls.push(cmd);
      if (cmd === 'export_patch') return patch as T;
      throw new Error(`Unexpected command: ${cmd}`);
    };
    const backend = new TauriBackend({ invoker: mockInvoke, strictIpc: true });

    const exported = await backend.exportPatch();

    expect(calls).toEqual(['export_patch']);
    expect(exported.items).toHaveLength(1);
    expect(exported.items[0]?.itemId).toBe('wc-real-1');
    expect(exported.outOfScope).toEqual({
      newItems: 1,
      contentItems: 2,
      removedItems: 0,
      structureChanges: 3,
    });
  });

  it('rejects malformed IPC responses in strictIpc mode instead of silently corrupting state', async () => {
    const brokenInvoke: IpcInvokeFn = async <T>(): Promise<T> => ({ broken: true }) as unknown as T;
    const backend = new TauriBackend({ invoker: brokenInvoke, strictIpc: true });

    await expect(backend.listCollections()).rejects.toThrow('[IPC-CONTRACT]');
    await expect(backend.getNavCounts()).rejects.toThrow('[IPC-CONTRACT]');
    await expect(
      backend.queryItemsPage({ nav: 'all', search: '', sort: 'saved-desc' }),
    ).rejects.toThrow('[IPC-CONTRACT]');
    await expect(backend.getNote('wc-1')).rejects.toThrow('[IPC-CONTRACT]');
    await expect(backend.getOriginalHtml('wc-1')).rejects.toThrow('[IPC-CONTRACT]');
    await expect(backend.getBundleChildren('wc-b')).rejects.toThrow('[IPC-CONTRACT]');
    await expect(backend.getItemLinks('wc-1')).rejects.toThrow('[IPC-CONTRACT]');
    await expect(backend.getAppSettings()).rejects.toThrow('[IPC-CONTRACT]');
    await expect(backend.exportBackup()).rejects.toThrow('[IPC-CONTRACT]');
    await expect(backend.getIndexRebuildStatus()).rejects.toThrow('[IPC-CONTRACT]');
    await expect(backend.startIndexRebuild()).rejects.toThrow('[IPC-CONTRACT]');
    await expect(backend.openInExternalEditor('wc-1', 'note')).rejects.toThrow('[IPC-CONTRACT]');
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

  it('invokes get_index_rebuild_status and start_index_rebuild with strict boundary validation (Slice 2D / TD-10)', async () => {
    const calls: string[] = [];
    const mockInvoke: IpcInvokeFn = async <T>(cmd: string): Promise<T> => {
      calls.push(cmd);
      if (cmd === 'get_index_rebuild_status') {
        return {
          phase: 'phase-b-body',
          generation: 1,
          totalItems: 30000,
          metaIndexed: 30000,
          bodyIndexed: 12400,
          degradedItems: 0,
          canRetry: true,
        } as T;
      }
      if (cmd === 'start_index_rebuild') {
        return {
          phase: 'queued',
          generation: 2,
          totalItems: 30000,
          metaIndexed: 0,
          bodyIndexed: 0,
          degradedItems: 0,
          canRetry: true,
        } as T;
      }
      throw new Error(`Unexpected command: ${cmd}`);
    };
    const backend = new TauriBackend({ invoker: mockInvoke, strictIpc: true });

    const status = await backend.getIndexRebuildStatus();
    expect(status).toEqual({
      phase: 'phase-b-body',
      generation: 1,
      totalItems: 30000,
      metaIndexed: 30000,
      bodyIndexed: 12400,
      degradedItems: 0,
      canRetry: true,
    });

    const started = await backend.startIndexRebuild();
    expect(started.phase).toBe('queued');
    expect(started.generation).toBe(2);
    expect(calls).toEqual(['get_index_rebuild_status', 'start_index_rebuild']);

    // Malformed phase or negative progress counter must be rejected at IPC boundary.
    const badPhaseBackend = new TauriBackend({
      invoker: async <T>() =>
        ({
          phase: 'unknown-phase',
          generation: 1,
          totalItems: 10,
          metaIndexed: 0,
          bodyIndexed: 0,
          degradedItems: 0,
          canRetry: true,
        }) as unknown as T,
      strictIpc: true,
    });
    await expect(badPhaseBackend.getIndexRebuildStatus()).rejects.toThrow('[IPC-CONTRACT]');

    const negativeCountBackend = new TauriBackend({
      invoker: async <T>() =>
        ({
          phase: 'phase-a-meta',
          generation: 1,
          totalItems: 10,
          metaIndexed: -1,
          bodyIndexed: 0,
          degradedItems: 0,
          canRetry: true,
        }) as unknown as T,
      strictIpc: true,
    });
    await expect(negativeCountBackend.startIndexRebuild()).rejects.toThrow('[IPC-CONTRACT]');
  });
});

describe('Phase 5A: Raindrop sync foundation IPC boundary (REQ-SYNC-04, ADR-04)', () => {
  const STATUS_PAYLOAD = {
    configured: true,
    pendingOutbox: 3,
    unresolvedConflicts: 1,
    syncCursor: 'cursor-abc',
    lastReconcileAt: '2026-02-15T10:00:00Z',
    history: [{ status: 'ok', summary: 'push 3 entries', createdAt: '2026-02-15T10:00:00Z' }],
  };

  it('invokes exact Rust command names with camelCase payloads and validates the status shape', async () => {
    const calls: { cmd: string; args?: unknown }[] = [];
    const responses: Record<string, unknown> = {
      get_raindrop_sync_status: STATUS_PAYLOAD,
      set_raindrop_token: { configured: true, connection: null },
      clear_raindrop_token: { ...STATUS_PAYLOAD, configured: false },
    };
    const invoker: IpcInvokeFn = async <T>(cmd: string, args?: unknown): Promise<T> => {
      calls.push(args ? { cmd, args } : { cmd });
      return responses[cmd] as T;
    };
    const backend = new TauriBackend({ invoker, strictIpc: true });

    const status = await backend.getRaindropSyncStatus();
    expect(status.configured).toBe(true);
    expect(status.pendingOutbox).toBe(3);
    expect(status.history).toHaveLength(1);

    const outcome = await backend.setRaindropToken('  secret-value  ', true);
    expect(outcome.configured).toBe(true);

    const cleared = await backend.clearRaindropToken();
    expect(cleared.configured).toBe(false);

    expect(calls).toEqual([
      { cmd: 'get_raindrop_sync_status' },
      { cmd: 'set_raindrop_token', args: { token: '  secret-value  ', verify: true } },
      { cmd: 'clear_raindrop_token' },
    ]);
  });

  it('validates the connection-test payload including error-kind enum membership', async () => {
    const invoker: IpcInvokeFn = async <T>(): Promise<T> =>
      ({
        ok: false,
        userDisplayName: null,
        errorKind: 'auth',
        errorMessage: 'raindrop authentication failed (status 401): unauthorized',
      }) as T;
    const backend = new TauriBackend({ invoker, strictIpc: true });
    const result = await backend.testRaindropConnection();
    expect(result.ok).toBe(false);
    expect(result.errorKind).toBe('auth');

    const success: IpcInvokeFn = async <T>(): Promise<T> =>
      ({ ok: true, userDisplayName: 'Sync Tester', errorKind: null, errorMessage: null }) as T;
    const okBackend = new TauriBackend({ invoker: success, strictIpc: true });
    expect((await okBackend.testRaindropConnection()).userDisplayName).toBe('Sync Tester');
  });

  it('rejects malformed payloads with IPC-CONTRACT errors', async () => {
    const malformed = [
      { configured: 'yes' }, // wrong type
      { ...STATUS_PAYLOAD, pendingOutbox: -1 }, // negative count
      { ...STATUS_PAYLOAD, history: [{ status: 'ok' }] }, // incomplete history row
    ];
    for (const payload of malformed) {
      const invoker: IpcInvokeFn = async <T>(): Promise<T> => payload as T;
      const backend = new TauriBackend({ invoker, strictIpc: true });
      await expect(backend.getRaindropSyncStatus()).rejects.toThrow('IPC-CONTRACT');
    }
    const badKind: IpcInvokeFn = async <T>(): Promise<T> =>
      ({ ok: false, userDisplayName: null, errorKind: 'bogus', errorMessage: null }) as T;
    const backend = new TauriBackend({ invoker: badKind, strictIpc: true });
    await expect(backend.testRaindropConnection()).rejects.toThrow('IPC-CONTRACT');
  });

  it('structurally rejects any payload carrying token-shaped fields (ADR-04)', async () => {
    // The IPC surface must never carry credential material. If the Rust side ever grows
    // a field named token/secret/password — by accident or malicious patch — the
    // boundary validator must refuse the payload rather than forward it to the UI.
    const poisoned: IpcInvokeFn = async <T>(): Promise<T> =>
      ({ ...STATUS_PAYLOAD, token: 'leaked-secret' }) as T;
    const backend = new TauriBackend({ invoker: poisoned, strictIpc: true });
    await expect(backend.getRaindropSyncStatus()).rejects.toThrow('IPC-CONTRACT');

    const poisonedConnection: IpcInvokeFn = async <T>(): Promise<T> =>
      ({ ok: true, userDisplayName: 'X', errorKind: null, errorMessage: null, secret: 'x' }) as T;
    const connBackend = new TauriBackend({ invoker: poisonedConnection, strictIpc: true });
    await expect(connBackend.testRaindropConnection()).rejects.toThrow('IPC-CONTRACT');
  });

  it('memory and fs backends keep the explicit canSyncRaindrop=false contract', async () => {
    const { MemoryBackend } = await import('../src/adapters/memory/memoryBackend');
    const memory: import('../src/core/ports/backend').BackendPort = new MemoryBackend();
    expect(memory.capabilities().canSyncRaindrop).toBe(false);
    expect(memory.getRaindropSyncStatus).toBeUndefined();
    expect(memory.setRaindropToken).toBeUndefined();
    expect(memory.testRaindropConnection).toBeUndefined();
  });
});

function requireSyncMethods(backend: import('../src/core/ports/backend').BackendPort) {
  if (!backend.runRaindropSync || !backend.listSyncConflicts || !backend.resolveSyncConflict) {
    throw new Error('expected sync-capable backend');
  }
  return {
    runRaindropSync: backend.runRaindropSync.bind(backend),
    listSyncConflicts: backend.listSyncConflicts.bind(backend),
    resolveSyncConflict: backend.resolveSyncConflict.bind(backend),
  };
}

describe('Phase 5B: Raindrop sync execution IPC boundary (REQ-SYNC-04)', () => {
  const RUN_RESULT_PAYLOAD = {
    status: 'ok',
    pulledCollections: 2,
    pulledItems: 5,
    pushedEntries: 3,
    newConflicts: 0,
    reconciled: true,
    summary: 'pull: collections 2・items 5 / push: 3 件 / conflicts 0 / reconcile 実施',
    statusSnapshot: {
      configured: true,
      pendingOutbox: 0,
      unresolvedConflicts: 0,
      syncCursor: '2026-02-15T10:00:00Z',
      lastReconcileAt: '2026-02-15T10:00:00Z',
      history: [],
    },
  };

  const CONFLICT_PAYLOAD = {
    id: 'fc:wc-1:title',
    itemId: 'wc-1',
    raindropId: 5001,
    kind: 'field_conflict',
    fieldName: 'title',
    localValue: 'ローカル',
    remoteValue: 'リモート',
    localUpdatedAt: null,
    remoteUpdatedAt: null,
    createdAt: '2026-02-15T10:00:00Z',
  };

  it('invokes exact Rust command names with correct argument wire shape', async () => {
    const calls: { cmd: string; args?: unknown }[] = [];
    const responses: Record<string, unknown> = {
      run_raindrop_sync: RUN_RESULT_PAYLOAD,
      list_sync_conflicts: [CONFLICT_PAYLOAD],
      resolve_sync_conflict: RUN_RESULT_PAYLOAD.statusSnapshot,
    };
    const invoker: IpcInvokeFn = async <T>(cmd: string, args?: unknown): Promise<T> => {
      calls.push(args ? { cmd, args } : { cmd });
      return responses[cmd] as T;
    };
    const backend = new TauriBackend({ invoker, strictIpc: true });

    const sync = requireSyncMethods(backend);
    const outcome = await sync.runRaindropSync(true);
    expect(outcome.status).toBe('ok');
    expect(outcome.pushedEntries).toBe(3);
    expect(outcome.statusSnapshot.configured).toBe(true);

    const conflicts = await sync.listSyncConflicts();
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.itemId).toBe('wc-1');
    expect(conflicts[0]?.raindropId).toBe(5001);

    const status = await sync.resolveSyncConflict('fc:wc-1:title', 'keep_local');
    expect(status.configured).toBe(true);

    expect(calls).toEqual([
      { cmd: 'run_raindrop_sync', args: { fullReconcile: true } },
      { cmd: 'list_sync_conflicts' },
      {
        cmd: 'resolve_sync_conflict',
        args: { conflictId: 'fc:wc-1:title', resolution: 'keep_local' },
      },
    ]);
  });

  it('rejects malformed run-result and conflict payloads with IPC-CONTRACT errors', async () => {
    const malformedRuns = [
      { ...RUN_RESULT_PAYLOAD, status: 'bogus' }, // unknown tri-state
      { ...RUN_RESULT_PAYLOAD, pushedEntries: -1 }, // negative counter
      { ...RUN_RESULT_PAYLOAD, pushedEntries: 1.5 }, // non-integer counter
      { ...RUN_RESULT_PAYLOAD, statusSnapshot: null }, // missing snapshot
      { ...RUN_RESULT_PAYLOAD, summary: 42 }, // wrong type
    ];
    for (const payload of malformedRuns) {
      const invoker: IpcInvokeFn = async <T>(): Promise<T> => payload as T;
      const backend = new TauriBackend({ invoker, strictIpc: true });
      await expect(requireSyncMethods(backend).runRaindropSync()).rejects.toThrow('IPC-CONTRACT');
    }

    const malformedConflicts = [
      { ...CONFLICT_PAYLOAD, id: '' }, // empty id
      { ...CONFLICT_PAYLOAD, kind: '' }, // empty kind
      { ...CONFLICT_PAYLOAD, itemId: 42 }, // wrong nullable type
      { ...CONFLICT_PAYLOAD, raindropId: '5001' }, // stringified number
      { ...CONFLICT_PAYLOAD, createdAt: null }, // required string
    ];
    for (const payload of malformedConflicts) {
      const invoker: IpcInvokeFn = async <T>(): Promise<T> => [payload] as T;
      const backend = new TauriBackend({ invoker, strictIpc: true });
      await expect(requireSyncMethods(backend).listSyncConflicts()).rejects.toThrow('IPC-CONTRACT');
    }
  });

  it('rejects credential-shaped fields at ANY nesting depth (ADR-04 tripwire)', async () => {
    // nested inside statusSnapshot.history — the flat scan of Phase 5A would miss this
    const nestedPoison = {
      ...RUN_RESULT_PAYLOAD,
      statusSnapshot: {
        ...RUN_RESULT_PAYLOAD.statusSnapshot,
        history: [{ status: 'ok', summary: 'x', createdAt: 'y', token: 'leaked' }],
      },
    };
    const invoker: IpcInvokeFn = async <T>(): Promise<T> => nestedPoison as T;
    const backend = new TauriBackend({ invoker, strictIpc: true });
    await expect(requireSyncMethods(backend).runRaindropSync()).rejects.toThrow('IPC-CONTRACT');

    // nested inside a conflict row array
    const conflictPoison = [{ ...CONFLICT_PAYLOAD, authorization: 'Bearer x' }];
    const invoker2: IpcInvokeFn = async <T>(): Promise<T> => conflictPoison as T;
    const backend2 = new TauriBackend({ invoker: invoker2, strictIpc: true });
    await expect(requireSyncMethods(backend2).listSyncConflicts()).rejects.toThrow('IPC-CONTRACT');

    // nested inside the resolution response
    const resolutionPoison = { ...RUN_RESULT_PAYLOAD.statusSnapshot, secret: 'x' };
    const invoker3: IpcInvokeFn = async <T>(): Promise<T> => resolutionPoison as T;
    const backend3 = new TauriBackend({ invoker: invoker3, strictIpc: true });
    await expect(
      requireSyncMethods(backend3).resolveSyncConflict('id', 'keep_local'),
    ).rejects.toThrow('IPC-CONTRACT');
  });

  it('memory and fs backends stay non-sync-capable for the Phase 5B methods too', async () => {
    const { MemoryBackend } = await import('../src/adapters/memory/memoryBackend');
    const memory: import('../src/core/ports/backend').BackendPort = new MemoryBackend();
    expect(memory.runRaindropSync).toBeUndefined();
    expect(memory.listSyncConflicts).toBeUndefined();
    expect(memory.resolveSyncConflict).toBeUndefined();
  });
});
