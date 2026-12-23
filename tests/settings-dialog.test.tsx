import { fireEvent, render, screen, waitFor } from '@testing-library/react';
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
