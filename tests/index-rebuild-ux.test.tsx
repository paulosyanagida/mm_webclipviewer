import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryBackend } from '../src/adapters/memory/memoryBackend';
import type { BackendPort } from '../src/core/ports/backend';
import type { IndexRebuildStatus, ListQuery } from '../src/core/types/clip';
import { App } from '../src/ui/App';

function backendWithOverrides(base: MemoryBackend, overrides: Partial<BackendPort>): BackendPort {
  return new Proxy(base, {
    get(target, prop, receiver) {
      if (Reflect.has(overrides, prop)) {
        return Reflect.get(overrides, prop);
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as BackendPort;
}

describe('Slice 2D (TD-10): Non-blocking Two-Phase index.db rebuild UX, provisional-to-final auto-requery, failure & retry', () => {
  beforeEach(() => {
    window.localStorage.clear();
    document.documentElement.dataset.theme = 'Dark';
  });

  it('shows Phase A -> Phase B -> Ready progress without blocking UI browsing and auto-requeries provisional search to final', async () => {
    const base = new MemoryBackend();
    let status: IndexRebuildStatus = {
      phase: 'phase-a-meta',
      generation: 1,
      totalItems: 30000,
      metaIndexed: 12000,
      bodyIndexed: 0,
      degradedItems: 0,
      canRetry: true,
    };

    const queryItemsPage = vi.fn(async (query: ListQuery) => {
      const page = await base.queryItemsPage(query);
      if (!query.search.trim()) {
        return page;
      }
      if (status.phase === 'phase-a-meta') {
        return {
          ...page,
          items: [],
          totalCount: 0,
          hasMore: false,
          completeness: 'provisional' as const,
          provisionalReason: 'index-rebuilding' as const,
        };
      }
      if (status.phase === 'phase-b-body') {
        return {
          ...page,
          completeness: 'provisional' as const,
          provisionalReason: 'body-index-pending' as const,
        };
      }
      return { ...page, completeness: 'final' as const };
    });

    const backend = backendWithOverrides(base, {
      capabilities: () => ({ ...base.capabilities(), runtime: 'tauri' }),
      getIndexRebuildStatus: async () => status,
      queryItemsPage,
    });

    render(<App backend={backend} />);

    // 1. Phase A banner displays exact progress bar and counts while list browsing stays interactive.
    const progressBar = await screen.findByRole('progressbar', { name: '検索索引の再構築進捗' });
    expect(progressBar).toHaveAttribute('aria-valuenow', '12000');
    expect(progressBar).toHaveAttribute('aria-valuemax', '30000');
    expect(
      screen.getByText('検索索引を再構築中（1/2 メタデータ）: 12,000 / 30,000 件'),
    ).toBeInTheDocument();

    // User can freely browse and click articles while rebuild runs (UI is never blocked).
    const secondOption = await screen.findByRole('option', {
      name: /Tauri 2 のIPCを薄く保つ設計メモ/,
    });
    fireEvent.click(secondOption);
    expect(await screen.findByRole('heading', { level: 1 })).toHaveTextContent(
      'Tauri 2 のIPCを薄く保つ設計メモ',
    );

    // Commit a free-text search during Phase A -> shows provisional badge, never definitive "該当なし".
    const searchInput = screen.getByRole('searchbox', { name: '検索' });
    fireEvent.change(searchInput, { target: { value: 'trigram' } });
    fireEvent.keyDown(searchInput, { key: 'Enter' });

    expect(
      await screen.findByText('検索索引を再構築しているため暫定結果を表示しています'),
    ).toBeInTheDocument();
    expect(screen.queryByText('該当なし')).not.toBeInTheDocument();

    // 2. Advance backend to Phase B -> polling picks it up, auto-requeries, shows Phase B progress + provisional badge.
    status = {
      phase: 'phase-b-body',
      generation: 1,
      totalItems: 30000,
      metaIndexed: 30000,
      bodyIndexed: 9500,
      degradedItems: 0,
      canRetry: true,
    };

    expect(
      await screen.findByText(
        '本文索引を構築中（2/2 本文・タイトル検索可）: 9,500 / 30,000 件',
        {},
        { timeout: 2500 },
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: '検索索引の再構築進捗' })).toHaveAttribute(
      'aria-valuenow',
      '9500',
    );
    expect(
      await screen.findByRole('option', { name: /SQLite FTS5 trigram/ }, { timeout: 2500 }),
    ).toBeInTheDocument();
    expect(screen.getByText('暫定')).toBeInTheDocument();

    // 3. Advance backend to Ready -> auto-requeries to Final, provisional badge and rebuild banner clear.
    status = {
      phase: 'ready',
      generation: 1,
      totalItems: 30000,
      metaIndexed: 30000,
      bodyIndexed: 30000,
      degradedItems: 0,
      canRetry: true,
    };

    await waitFor(
      () => {
        expect(screen.queryByRole('progressbar', { name: '検索索引の再構築進捗' })).toBeNull();
        expect(screen.queryByText('暫定')).toBeNull();
      },
      { timeout: 2500 },
    );
    expect(screen.getByRole('option', { name: /SQLite FTS5 trigram/ })).toBeInTheDocument();
  });

  it('surfaces rebuild failure with error detail and recovers via explicit Retry button', async () => {
    const base = new MemoryBackend();
    let status: IndexRebuildStatus = {
      phase: 'failed',
      generation: 1,
      totalItems: 30000,
      metaIndexed: 500,
      bodyIndexed: 0,
      degradedItems: 0,
      error: 'SQLite error: database is locked',
      canRetry: true,
    };

    const startIndexRebuild = vi.fn(async () => {
      status = {
        phase: 'phase-a-meta',
        generation: 2,
        totalItems: 30000,
        metaIndexed: 15000,
        bodyIndexed: 0,
        degradedItems: 0,
        canRetry: true,
      };
      return status;
    });

    const backend = backendWithOverrides(base, {
      capabilities: () => ({ ...base.capabilities(), runtime: 'tauri' }),
      getIndexRebuildStatus: async () => status,
      startIndexRebuild,
      queryItemsPage: async (query) => {
        const page = await base.queryItemsPage(query);
        if (!query.search.trim()) return page;
        if (status.phase !== 'ready') {
          return {
            ...page,
            items: [],
            totalCount: 0,
            hasMore: false,
            completeness: 'provisional',
            provisionalReason: status.phase === 'failed' ? 'index-degraded' : 'index-rebuilding',
          };
        }
        return { ...page, completeness: 'final' };
      },
    });

    render(<App backend={backend} />);

    // Failure alert banner displays error message and Retry button
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('検索索引の再構築に失敗しました');
    expect(alert).toHaveTextContent('SQLite error: database is locked');

    // Search during failure must not show definitive "該当なし"
    const searchInput = screen.getByRole('searchbox', { name: '検索' });
    fireEvent.change(searchInput, { target: { value: 'trigram' } });
    fireEvent.keyDown(searchInput, { key: 'Enter' });
    expect(
      await screen.findByText('一部の索引が未反映のため暫定結果を表示しています'),
    ).toBeInTheDocument();

    // Click Retry -> starts generation 2
    fireEvent.click(screen.getByRole('button', { name: '検索索引の再構築を再試行' }));
    expect(startIndexRebuild).toHaveBeenCalledTimes(1);
    expect(
      await screen.findByText('検索索引を再構築中（1/2 メタデータ）: 15,000 / 30,000 件'),
    ).toBeInTheDocument();

    // Complete generation 2 -> search auto-requeries to Final hit and clears banner
    status = {
      phase: 'ready',
      generation: 2,
      totalItems: 30000,
      metaIndexed: 30000,
      bodyIndexed: 30000,
      degradedItems: 0,
      canRetry: true,
    };

    expect(
      await screen.findByRole('option', { name: /SQLite FTS5 trigram/ }, { timeout: 2500 }),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.queryByText('暫定')).toBeNull();
    });
  });

  it('shows partial-degradation warning with Retry and allows manual rebuild from Settings Data tab', async () => {
    const base = new MemoryBackend();
    let status: IndexRebuildStatus = {
      phase: 'ready',
      generation: 1,
      totalItems: 100,
      metaIndexed: 100,
      bodyIndexed: 100,
      degradedItems: 2,
      canRetry: true,
    };
    const startIndexRebuild = vi.fn(async () => {
      status = {
        phase: 'ready',
        generation: 2,
        totalItems: 100,
        metaIndexed: 100,
        bodyIndexed: 100,
        degradedItems: 0,
        canRetry: true,
      };
      return status;
    });
    const backend = backendWithOverrides(base, {
      capabilities: () => ({ ...base.capabilities(), runtime: 'tauri' }),
      getIndexRebuildStatus: async () => status,
      startIndexRebuild,
    });

    render(<App backend={backend} />);

    // Partial degradation warning is visible with Retry button
    expect(
      await screen.findByText('一部のファイル（2 件）を索引化できませんでした'),
    ).toBeInTheDocument();

    // Open Settings -> Data tab and trigger manual rebuild
    fireEvent.click(screen.getByRole('button', { name: '設定' }));
    const dialog = await screen.findByRole('dialog', { name: '設定' });
    fireEvent.click(screen.getByRole('tab', { name: 'データ' }));
    expect(dialog).toHaveTextContent('一部未反映（2 件）');

    fireEvent.click(screen.getByRole('button', { name: '検索索引を再構築' }));
    expect(startIndexRebuild).toHaveBeenCalledTimes(1);

    await waitFor(() => {
      expect(screen.queryByText('一部のファイル（2 件）を索引化できませんでした')).toBeNull();
    });
    expect(dialog).toHaveTextContent('同期済み（100 件）');
  });
});
