import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_APP_SETTINGS } from '../src/core/types/clip';
import { SettingsDialog } from '../src/ui/SettingsDialog';

describe('SettingsDialog persistence failure surfacing (REQ-NFR-02)', () => {
  it('shows backup failure instead of reporting success or dropping the rejection', async () => {
    const onExportBackup = vi.fn().mockRejectedValue(new Error('VACUUM INTO failed'));
    render(
      <SettingsDialog
        open
        settings={DEFAULT_APP_SETTINGS}
        capabilities={{
          runtime: 'tauri',
          canRevealInFileManager: true,
          canOpenExternalEditor: true,
          canWatchFilesystem: true,
          canSyncRaindrop: true,
          canExportSingleHtml: true,
          canOpenLocalFolder: false,
          canImportSnapshot: true,
        }}
        lastBackup={null}
        onClose={() => {}}
        onUpdateSettings={async () => true}
        onExportBackup={onExportBackup}
        onClearCache={async () => {}}
        onOpenImportDialog={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole('tab', { name: 'データ' }));
    fireEvent.click(screen.getByRole('button', { name: /バックアップを書き出す/ }));

    await waitFor(() => {
      expect(screen.getByText(/バックアップに失敗しました/)).toBeTruthy();
    });
    expect(screen.queryByText(/バックアップを作成しました/)).toBeNull();
  });

  // UI-3B: native top-layer <dialog> contract — the element is a real <dialog> with the
  // open attribute, Escape (cancel) and backdrop clicks close through onClose, and inner
  // clicks never leak into a close.
  it('renders as a native <dialog> with open attribute and closes via the close button', () => {
    const onClose = vi.fn();
    const { container } = render(
      <SettingsDialog
        open
        settings={DEFAULT_APP_SETTINGS}
        capabilities={null}
        lastBackup={null}
        onClose={onClose}
        onUpdateSettings={async () => true}
        onExportBackup={async () => null}
        onClearCache={async () => {}}
        onOpenImportDialog={() => {}}
      />,
    );

    const dlg = container.querySelector('dialog.vw-settings-dialog');
    expect(dlg).not.toBeNull();
    expect(dlg?.tagName.toLowerCase()).toBe('dialog');
    expect(dlg?.hasAttribute('open')).toBe(true);
    expect(dlg?.getAttribute('aria-labelledby')).toBe('vw-settings-title');
    // No legacy scrim wrapper remains inside the settings dialog tree.
    expect(container.querySelector('.vw-scrim')).toBeNull();
    expect(container.querySelector('.vw-scrim-backdrop')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '設定を閉じる' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes on the native cancel event (Escape) and on backdrop clicks, but not on inner clicks', () => {
    const onClose = vi.fn();
    const { container } = render(
      <SettingsDialog
        open
        settings={DEFAULT_APP_SETTINGS}
        capabilities={null}
        lastBackup={null}
        onClose={onClose}
        onUpdateSettings={async () => true}
        onExportBackup={async () => null}
        onClearCache={async () => {}}
        onOpenImportDialog={() => {}}
      />,
    );

    const dlg = container.querySelector('dialog.vw-settings-dialog') as HTMLElement;
    expect(dlg).not.toBeNull();

    // cancel event (what Escape fires on a modal dialog) -> onClose, default prevented
    const cancelEvent = new Event('cancel', { cancelable: true });
    dlg.dispatchEvent(cancelEvent);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(cancelEvent.defaultPrevented).toBe(true);

    // Inner click (target is a child, not the dialog itself) -> no close
    const inner = dlg.querySelector('.vw-settings-shell') as HTMLElement;
    fireEvent.click(inner);
    expect(onClose).toHaveBeenCalledTimes(1);

    // Backdrop click — the browser retargets backdrop hits to the <dialog> element itself
    fireEvent.click(dlg);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('does not report success when settings persistence fails (REQ-NFR-02)', async () => {
    const onUpdateSettings = vi.fn().mockRejectedValue(new Error('settings write failed'));
    render(
      <SettingsDialog
        open
        settings={DEFAULT_APP_SETTINGS}
        capabilities={null}
        lastBackup={null}
        onClose={() => {}}
        onUpdateSettings={onUpdateSettings}
        onExportBackup={async () => null}
        onClearCache={async () => {}}
        onOpenImportDialog={() => {}}
      />,
    );

    const editorInput = screen.getByLabelText('外部エディターコマンド');
    fireEvent.change(editorInput, { target: { value: 'mm_editor_test' } });
    fireEvent.blur(editorInput);

    await waitFor(() => {
      expect(screen.getByText(/設定の保存に失敗しました/)).toBeTruthy();
    });
    expect(screen.queryByText(/外部エディター設定を保存しました/)).toBeNull();
  });
});

describe('SettingsDialog appearance groups (Codex P2 — accessible names)', () => {
  it('exposes テーマ / 読書文字サイズ / 本文書体 as named groups containing their segment buttons', () => {
    render(
      <SettingsDialog
        open
        settings={DEFAULT_APP_SETTINGS}
        capabilities={null}
        lastBackup={null}
        onClose={() => {}}
        onUpdateSettings={async () => true}
        onExportBackup={async () => null}
        onClearCache={async () => {}}
        onOpenImportDialog={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole('tab', { name: '表示' }));

    const themeGroup = screen.getByRole('group', { name: 'テーマ' });
    expect(within(themeGroup).getByRole('button', { name: 'Dark' })).toBeInTheDocument();
    expect(within(themeGroup).getByRole('button', { name: 'Light' })).toBeInTheDocument();

    const sizeGroup = screen.getByRole('group', { name: '読書文字サイズ' });
    expect(within(sizeGroup).getByRole('button', { name: '18px' })).toBeInTheDocument();

    const fontGroup = screen.getByRole('group', { name: '本文書体' });
    expect(within(fontGroup).getByRole('button', { name: 'ゴシック' })).toBeInTheDocument();
    expect(within(fontGroup).getByRole('button', { name: '明朝' })).toBeInTheDocument();
  });
});

describe('SettingsDialog custom reading font (UI-4)', () => {
  const baseProps = {
    open: true as const,
    lastBackup: null,
    onClose: () => {},
    onExportBackup: async () => null,
    onClearCache: async () => {},
    onOpenImportDialog: () => {},
    systemFonts: null as readonly string[] | null,
    onSystemFontsLoaded: () => {},
  };

  const tauriCaps = {
    runtime: 'tauri' as const,
    canRevealInFileManager: true,
    canOpenExternalEditor: true,
    canWatchFilesystem: true,
    canSyncRaindrop: true,
    canExportSingleHtml: true,
    canOpenLocalFolder: false,
    canImportSnapshot: true,
  };

  const browserCaps = {
    runtime: 'singlehtml-memory' as const,
    canRevealInFileManager: false,
    canOpenExternalEditor: false,
    canWatchFilesystem: false,
    canSyncRaindrop: false,
    canExportSingleHtml: false,
    canOpenLocalFolder: false,
    canImportSnapshot: true,
  };

  function openAppearance() {
    fireEvent.click(screen.getByRole('tab', { name: '表示' }));
  }

  it('offers a 3-choice 本文書体 group including PC のフォント…', () => {
    render(
      <SettingsDialog
        {...baseProps}
        settings={DEFAULT_APP_SETTINGS}
        capabilities={null}
        onUpdateSettings={async () => true}
      />,
    );
    openAppearance();
    const group = screen.getByRole('group', { name: '本文書体' });
    expect(within(group).getByRole('button', { name: 'ゴシック' })).toBeInTheDocument();
    expect(within(group).getByRole('button', { name: '明朝' })).toBeInTheDocument();
    expect(within(group).getByRole('button', { name: 'PC のフォント…' })).toBeInTheDocument();
  });

  it('selecting PC のフォント… persists custom family and reveals the name input', async () => {
    const onUpdateSettings = vi.fn().mockResolvedValue(true);
    // Mirrors the production roundtrip: the controller applies the patch optimistically
    // and the updated settings object flows back into the dialog as props.
    const props = {
      ...baseProps,
      capabilities: null,
      onUpdateSettings,
    };
    const { rerender } = render(<SettingsDialog {...props} settings={DEFAULT_APP_SETTINGS} />);
    openAppearance();
    fireEvent.click(screen.getByRole('button', { name: 'PC のフォント…' }));
    await waitFor(() => {
      expect(onUpdateSettings).toHaveBeenCalledWith({ readingFontFamily: 'custom' });
    });
    rerender(
      <SettingsDialog
        {...props}
        settings={{ ...DEFAULT_APP_SETTINGS, readingFontFamily: 'custom' }}
      />,
    );
    expect(screen.getByRole('combobox', { name: 'カスタムフォント名' })).toBeInTheDocument();
  });

  it('commits a sanitized font name on Enter', async () => {
    const onUpdateSettings = vi.fn().mockResolvedValue(true);
    render(
      <SettingsDialog
        {...baseProps}
        settings={{ ...DEFAULT_APP_SETTINGS, readingFontFamily: 'custom' }}
        capabilities={null}
        onUpdateSettings={onUpdateSettings}
      />,
    );
    openAppearance();
    const input = screen.getByRole('combobox', { name: 'カスタムフォント名' });
    fireEvent.change(input, { target: { value: '  Hiragino Mincho ProN  ' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => {
      expect(onUpdateSettings).toHaveBeenCalledWith({
        readingFontCustom: 'Hiragino Mincho ProN',
      });
    });
  });

  it('neutralizes CSS injection attempts in the committed font name', async () => {
    const onUpdateSettings = vi.fn().mockResolvedValue(true);
    render(
      <SettingsDialog
        {...baseProps}
        settings={{ ...DEFAULT_APP_SETTINGS, readingFontFamily: 'custom' }}
        capabilities={null}
        onUpdateSettings={onUpdateSettings}
      />,
    );
    openAppearance();
    const input = screen.getByRole('combobox', { name: 'カスタムフォント名' });
    fireEvent.change(input, { target: { value: 'evil"; } body { color: red' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => {
      const call = onUpdateSettings.mock.calls.find(
        (c) => typeof c[0].readingFontCustom === 'string',
      );
      expect(call).toBeTruthy();
      if (!call) throw new Error('expected a readingFontCustom commit');
      const committed = call[0].readingFontCustom as string;
      expect(committed).not.toContain(';');
      expect(committed).not.toContain('{');
      expect(committed).not.toContain('}');
      expect(committed).not.toContain('"');
    });
  });

  it('shows このPCに見つかりません for a font absent from the device', async () => {
    render(
      <SettingsDialog
        {...baseProps}
        settings={{
          ...DEFAULT_APP_SETTINGS,
          readingFontFamily: 'custom',
          readingFontCustom: 'NoSuchFontUI4Test999',
        }}
        capabilities={null}
        onUpdateSettings={async () => true}
      />,
    );
    openAppearance();
    await waitFor(() => {
      expect(screen.getByRole('status').textContent).toContain('このPCに見つかりません');
    });
  });

  it('does not warn when the font is present in the loaded system font list', async () => {
    render(
      <SettingsDialog
        {...baseProps}
        settings={{
          ...DEFAULT_APP_SETTINGS,
          readingFontFamily: 'custom',
          readingFontCustom: 'Noto Serif JP',
        }}
        capabilities={tauriCaps}
        onUpdateSettings={async () => true}
        systemFonts={['Noto Serif JP', 'Noto Sans JP']}
      />,
    );
    openAppearance();
    await waitFor(() => {
      expect(screen.queryByRole('status')).toBeNull();
    });
    const options = document.querySelectorAll('#vw-custom-font-list option');
    expect(options.length).toBe(2);
  });

  it('never shows the manual fetch button on tauri — candidates arrive via the controller-fed systemFonts prop', async () => {
    render(
      <SettingsDialog
        {...baseProps}
        settings={{ ...DEFAULT_APP_SETTINGS, readingFontFamily: 'custom' }}
        capabilities={tauriCaps}
        onUpdateSettings={async () => true}
        systemFonts={['Noto Sans JP']}
      />,
    );
    openAppearance();
    expect(screen.queryByRole('button', { name: 'PC のフォント一覧を取得' })).toBeNull();
    await waitFor(() => {
      const values = [...document.querySelectorAll('#vw-custom-font-list option')].map(
        (o) => (o as HTMLOptionElement).value,
      );
      expect(values).toEqual(['Noto Sans JP']);
    });
  });

  it('shows the fetch button only when queryLocalFonts exists, reporting deduped sorted candidates on success', async () => {
    const original = (window as unknown as { queryLocalFonts?: unknown }).queryLocalFonts;
    // Receiver-strict mock: real Chromium throws `TypeError: Illegal invocation` when
    // queryLocalFonts is called detached from `window` (Devin 5100493164).
    (window as unknown as { queryLocalFonts?: unknown }).queryLocalFonts = async function (
      this: unknown,
    ) {
      if (this !== window) throw new TypeError('Illegal invocation');
      return [{ family: 'ZzfontB' }, { family: 'ZzfontA' }, { family: 'ZzfontA' }];
    };
    const onSystemFontsLoaded = vi.fn();
    try {
      render(
        <SettingsDialog
          {...baseProps}
          settings={{ ...DEFAULT_APP_SETTINGS, readingFontFamily: 'custom' }}
          capabilities={browserCaps}
          onUpdateSettings={async () => true}
          onSystemFontsLoaded={onSystemFontsLoaded}
        />,
      );
      openAppearance();
      const fetchBtn = screen.getByRole('button', { name: 'PC のフォント一覧を取得' });
      fireEvent.click(fetchBtn);
      await waitFor(() => {
        expect(onSystemFontsLoaded).toHaveBeenCalledWith(['ZzfontA', 'ZzfontB']);
      });
    } finally {
      if (original === undefined) {
        delete (window as unknown as { queryLocalFonts?: unknown }).queryLocalFonts;
      } else {
        (window as unknown as { queryLocalFonts?: unknown }).queryLocalFonts = original;
      }
    }
  });

  it('hides the fetch button when queryLocalFonts is unsupported', () => {
    render(
      <SettingsDialog
        {...baseProps}
        settings={{ ...DEFAULT_APP_SETTINGS, readingFontFamily: 'custom' }}
        capabilities={browserCaps}
        onUpdateSettings={async () => true}
      />,
    );
    openAppearance();
    expect(screen.queryByRole('button', { name: 'PC のフォント一覧を取得' })).toBeNull();
    expect(screen.getByRole('combobox', { name: 'カスタムフォント名' })).toBeInTheDocument();
  });

  it('degrades gracefully when queryLocalFonts is denied — manual input keeps working', async () => {
    const original = (window as unknown as { queryLocalFonts?: unknown }).queryLocalFonts;
    (window as unknown as { queryLocalFonts?: unknown }).queryLocalFonts = async function (
      this: unknown,
    ) {
      if (this !== window) throw new TypeError('Illegal invocation');
      throw new DOMException('denied', 'NotAllowedError');
    };
    const onUpdateSettings = vi.fn().mockResolvedValue(true);
    try {
      render(
        <SettingsDialog
          {...baseProps}
          settings={{ ...DEFAULT_APP_SETTINGS, readingFontFamily: 'custom' }}
          capabilities={browserCaps}
          onUpdateSettings={onUpdateSettings}
        />,
      );
      openAppearance();
      fireEvent.click(screen.getByRole('button', { name: 'PC のフォント一覧を取得' }));
      await waitFor(() => {
        expect(screen.getByText(/フォント一覧を取得できません/)).toBeInTheDocument();
      });
      const input = screen.getByRole('combobox', { name: 'カスタムフォント名' });
      fireEvent.change(input, { target: { value: 'Manual Font Name' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      await waitFor(() => {
        expect(onUpdateSettings).toHaveBeenCalledWith({ readingFontCustom: 'Manual Font Name' });
      });
    } finally {
      if (original === undefined) {
        delete (window as unknown as { queryLocalFonts?: unknown }).queryLocalFonts;
      } else {
        (window as unknown as { queryLocalFonts?: unknown }).queryLocalFonts = original;
      }
    }
  });

  it('Escape on the custom font input during IME composition does not propagate or prevent the default cancel', () => {
    render(
      <SettingsDialog
        {...baseProps}
        settings={{ ...DEFAULT_APP_SETTINGS, readingFontFamily: 'custom' }}
        capabilities={browserCaps}
        onUpdateSettings={async () => true}
      />,
    );
    openAppearance();
    const input = screen.getByRole('combobox', { name: 'カスタムフォント名' });
    const windowSpy = vi.fn();
    window.addEventListener('keydown', windowSpy);
    try {
      fireEvent.compositionStart(input);
      const duringComposition = fireEvent.keyDown(input, { key: 'Escape', keyCode: 229 });
      // fireEvent returns false when preventDefault was called — the IME conversion
      // cancel default action must remain intact…
      expect(duringComposition).toBe(true);
      // …but the event must not bubble to the app-level dialog-closing handler.
      expect(windowSpy).not.toHaveBeenCalled();

      fireEvent.compositionEnd(input);
      fireEvent.keyDown(input, { key: 'Escape' });
      expect(windowSpy).toHaveBeenCalled();
    } finally {
      window.removeEventListener('keydown', windowSpy);
    }
  });

  it('dialog cancel during IME composition is consumed without closing; after compositionEnd it closes', () => {
    const onClose = vi.fn();
    render(
      <SettingsDialog
        {...baseProps}
        settings={{ ...DEFAULT_APP_SETTINGS, readingFontFamily: 'custom' }}
        capabilities={browserCaps}
        onUpdateSettings={async () => true}
        onClose={onClose}
      />,
    );
    openAppearance();
    const input = screen.getByRole('combobox', { name: 'カスタムフォント名' });
    const dialogEl = document.querySelector('dialog');
    expect(dialogEl).not.toBeNull();
    if (!dialogEl) throw new Error('dialog element missing');

    const dispatchCancel = () => {
      // React's delegated onCancel listener picks up a bubbling cancel event;
      // the composition state is what the handler branches on.
      fireEvent(dialogEl, new Event('cancel', { cancelable: true, bubbles: true }));
    };
    fireEvent.compositionStart(input);
    dispatchCancel();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.compositionEnd(input);
    dispatchCancel();
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
