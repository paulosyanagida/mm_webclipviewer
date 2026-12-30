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
