import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { MemoryBackend } from '../src/adapters/memory/memoryBackend';
import { App } from '../src/ui/App';

describe('REQ-SHELL / REQ-NAV / REQ-DS: Phase 0 Unified Workspace Shell', () => {
  it('renders 3-pane workspace, cycles left stage (2 -> 1 -> 0 -> 2), and toggles Dark/Light theme', async () => {
    const backend = new MemoryBackend();
    render(<App backend={backend} />);

    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(
        'SQLite FTS5 trigram で日本語全文検索を組む',
      );
    });

    // Clean Bottom Canvas: left nav visible initially (stage-2)
    expect(screen.getByRole('navigation', { name: 'ライブラリ' })).toBeInTheDocument();

    // 2 -> 1 hides left nav, keeps list
    fireEvent.click(screen.getByRole('button', { name: '左ナビを隠す' }));
    expect(screen.queryByRole('navigation', { name: 'ライブラリ' })).not.toBeInTheDocument();
    expect(screen.getByRole('listbox', { name: 'アイテム一覧' })).toBeInTheDocument();

    // 1 -> 0 full-screen doc
    fireEvent.click(screen.getByRole('button', { name: '全画面で表示' }));
    expect(screen.queryByRole('listbox', { name: 'アイテム一覧' })).not.toBeInTheDocument();

    // 0 -> 2 restores 3-pane
    fireEvent.click(screen.getByRole('button', { name: '3ペインに戻す' }));
    expect(screen.getByRole('navigation', { name: 'ライブラリ' })).toBeInTheDocument();

    // Dynamic Dark <-> Light theme toggle
    expect(document.documentElement.dataset.theme).toBe('Dark');
    fireEvent.click(screen.getByRole('button', { name: 'Light モードへ切替' }));
    expect(document.documentElement.dataset.theme).toBe('Light');
  });

  it('filters items via search syntax and shows unknown operator warnings', async () => {
    const backend = new MemoryBackend();
    render(<App backend={backend} />);

    const searchInput = await screen.findByRole('searchbox', { name: '検索' });
    fireEvent.change(searchInput, { target: { value: 'type:pdf unknown:op' } });

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('未対応: unknown:op');
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(
        'Designing Calm Interfaces — 2026 edition',
      );
    });
  });
});
