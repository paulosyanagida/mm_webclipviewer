import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackendPort } from '../src/core/ports/backend';
import type { RuntimeCapabilities } from '../src/core/types/clip';
import { App } from '../src/ui/App';

/**
 * UI-4 final-round regression: production wiring of `listSystemFonts` and the
 * single-source-of-truth font detection.
 *
 * Production (`main.tsx`) renders `<App />` WITHOUT a backend prop — the controller
 * creates the real backend itself via `createBackend()`. These tests mock that factory
 * exactly like production does, because passing the backend as a prop would mask the
 * wiring defect (Devin 5100492980): the font list must load even when nothing is
 * injected from outside.
 */

const h = vi.hoisted(() => ({
  listSystemFontsSpy: vi.fn<() => Promise<readonly string[]>>(),
}));

const TAURI_CAPS: RuntimeCapabilities = {
  runtime: 'tauri',
  canRevealInFileManager: true,
  canOpenExternalEditor: true,
  canWatchFilesystem: true,
  canSyncRaindrop: true,
  canExportSingleHtml: true,
  canOpenLocalFolder: false,
  canImportSnapshot: true,
};

vi.mock('../src/adapters/runtime', () => ({
  createBackend: async (): Promise<BackendPort> => {
    const { MemoryBackend } = await import('../src/adapters/memory/memoryBackend');
    const backend = new MemoryBackend();
    // Instance-level assignment shadows the prototype — the production TauriBackend
    // exposes both of these, while MemoryBackend does not.
    (backend as unknown as { capabilities: unknown }).capabilities = () => TAURI_CAPS;
    (backend as unknown as { listSystemFonts: unknown }).listSystemFonts = h.listSystemFontsSpy;
    return backend;
  },
}));

function setViewportWidth(width: number): void {
  Object.defineProperty(window, 'innerWidth', {
    writable: true,
    configurable: true,
    value: width,
  });
  window.dispatchEvent(new Event('resize'));
}

async function openSettingsAppearance() {
  await waitFor(() => {
    expect(screen.getByRole('heading', { level: 1 })).toBeInTheDocument();
  });
  fireEvent.click(screen.getByRole('button', { name: '設定' }));
  const dialog = await screen.findByRole('dialog', { name: '設定' });
  fireEvent.click(screen.getByRole('tab', { name: '表示' }));
  return dialog;
}

async function selectCustomFont() {
  fireEvent.click(screen.getByRole('button', { name: 'PC のフォント…' }));
  await waitFor(() => {
    expect(screen.getByRole('combobox', { name: 'カスタムフォント名' })).toBeInTheDocument();
  });
}

describe('UI-4 production wiring: listSystemFonts through the controller-owned backend', () => {
  beforeEach(() => {
    window.localStorage.clear();
    document.documentElement.dataset.theme = 'Dark';
    delete document.documentElement.dataset.readingFont;
    setViewportWidth(1440);
    h.listSystemFontsSpy.mockReset();
    h.listSystemFontsSpy.mockResolvedValue(['Noto Sans JP', 'Noto Serif JP']);
  });

  it('calls list_system_fonts and populates datalist candidates when PC のフォント… is selected — even without an injected backend prop', async () => {
    render(<App />);
    await openSettingsAppearance();
    expect(h.listSystemFontsSpy).not.toHaveBeenCalled();
    await selectCustomFont();

    await waitFor(() => {
      expect(h.listSystemFontsSpy).toHaveBeenCalled();
    });
    await waitFor(() => {
      const values = [...document.querySelectorAll('#vw-custom-font-list option')].map(
        (o) => (o as HTMLOptionElement).value,
      );
      expect(values).toEqual(['Noto Sans JP', 'Noto Serif JP']);
    });
  });

  it('applies a list-confirmed font to the body and suppresses the warning even when canvas/fonts-check cannot prove it (single detection source)', async () => {
    // A font that canvas width comparison cannot distinguish (script-specific metrics)
    // but the OS font list confirms. document.fonts.check reporting false must NOT
    // override the OS list — body application and the warning share one verdict.
    h.listSystemFontsSpy.mockResolvedValue(['CanvasSilentFont']);
    const fontsApi = (document as Document & { fonts?: { check?: (f: string) => boolean } }).fonts;
    const originalCheck = fontsApi?.check;
    if (fontsApi) {
      fontsApi.check = () => false;
    }
    try {
      render(<App />);
      const dialog = await openSettingsAppearance();
      await selectCustomFont();
      // Wait until the OS list has actually arrived — otherwise the verdict below
      // could race the load.
      await waitFor(() => {
        expect(h.listSystemFontsSpy).toHaveBeenCalled();
      });
      await waitFor(() => {
        expect(
          [...document.querySelectorAll('#vw-custom-font-list option')].length,
        ).toBeGreaterThan(0);
      });

      const input = screen.getByRole('combobox', { name: 'カスタムフォント名' });
      fireEvent.change(input, { target: { value: 'CanvasSilentFont' } });
      fireEvent.keyDown(input, { key: 'Enter' });

      await waitFor(() => {
        expect(document.documentElement.dataset.readingFont).toBe('custom');
      });
      expect(document.documentElement.style.getPropertyValue('--reading-font-custom')).toContain(
        'CanvasSilentFont',
      );
      // Warning and body application must agree — no "silent fallback" split verdict.
      await waitFor(() => {
        expect(within(dialog).queryByText('このPCに見つかりません')).toBeNull();
      });
    } finally {
      if (fontsApi && originalCheck) fontsApi.check = originalCheck;
    }
  });

  it('keeps the settings dialog open on Escape during IME composition, and closes it after compositionEnd', async () => {
    render(<App />);
    const dialog = await openSettingsAppearance();
    await selectCustomFont();

    const input = screen.getByRole('combobox', { name: 'カスタムフォント名' });
    input.focus();
    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: 'Escape', keyCode: 229 });
    // IME conversion cancel must not close the dialog.
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.getByRole('dialog', { name: '設定' })).toBeInTheDocument();

    fireEvent.compositionEnd(input);
    fireEvent.keyDown(input, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '設定' })).not.toBeInTheDocument();
    });
    expect(dialog).not.toBeInTheDocument();
  });
});
