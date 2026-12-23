import { type ChangeEvent, type KeyboardEvent, useEffect, useState } from 'react';
import type { PatchApplyReport, WebclipPatch } from '../core/types/clip';
import { CloseIcon, DownloadIcon, UploadIcon } from './icons';

export interface PatchDialogProps {
  readonly open: boolean;
  readonly lastReport: PatchApplyReport | null;
  readonly onClose: () => void;
  readonly onExportPatch: () => Promise<WebclipPatch | null>;
  readonly onImportPatchJson: (rawJson: string) => Promise<PatchApplyReport>;
  readonly onCopyText: (text: string, label: string) => void;
}

/**
 * `.webclip-patch.json` Export / Non-destructive Merge Dialog (REQ-DUAL-03a/03b, ADR-05):
 * - Exports differential annotations (tags, fav, unread, collection, trash, 12-color markers, notes)
 *   with deterministic base note hashes from Single-HTML or Desktop.
 * - Imports `.webclip-patch.json` via file picker or JSON paste and reports applied changes
 *   plus any `.conflict-<ts>.md` backup files created on divergent notes.
 */
export function PatchDialog({
  open,
  lastReport,
  onClose,
  onExportPatch,
  onImportPatchJson,
  onCopyText,
}: PatchDialogProps) {
  const [exportedPatch, setExportedPatch] = useState<WebclipPatch | null>(null);
  const [exportedJson, setExportedJson] = useState('');
  const [importText, setImportText] = useState('');
  const [importError, setImportError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    let active = true;
    setImportError(null);
    void onExportPatch().then((patch) => {
      if (!active || !patch) return;
      setExportedPatch(patch);
      setExportedJson(JSON.stringify(patch, null, 2));
    });
    return () => {
      active = false;
    };
  }, [onExportPatch, open]);

  if (!open) return null;

  const handleDownload = () => {
    if (!exportedJson) return;
    const blob = new Blob([exportedJson], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const a = document.createElement('a');
    a.href = url;
    a.download = `mm-webclip-${stamp}.webclip-patch.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setImportError(null);
    void file.text().then((text) => {
      setImportText(text);
    });
  };

  const handleApply = async () => {
    if (!importText.trim()) {
      setImportError('取り込む .webclip-patch.json の内容を入力してください');
      return;
    }
    setBusy(true);
    setImportError(null);
    try {
      await onImportPatchJson(importText);
    } catch (err) {
      setImportError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const onDialogKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    }
  };

  return (
    <div className="vw-scrim">
      <button
        type="button"
        className="vw-scrim-backdrop"
        aria-label="差分パッチダイアログを閉じる"
        tabIndex={-1}
        onClick={onClose}
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-label="差分パッチ（.webclip-patch.json）"
        className="vw-patch-dialog"
        onKeyDown={onDialogKeyDown}
      >
        <div className="vw-patch-head">
          <h2 className="vw-patch-title">差分パッチ（.webclip-patch.json）</h2>
          <button type="button" className="vw-ib" aria-label="閉じる" onClick={onClose}>
            <CloseIcon size={12} />
          </button>
        </div>

        <div className="vw-patch-body">
          <section className="vw-patch-section" aria-label="差分パッチを書き出す">
            <div className="vw-patch-sec-head">
              <h3>書き出し</h3>
              <span className="vw-mono-muted">
                変更アイテム: {exportedPatch?.items.length ?? 0} 件
              </span>
            </div>
            <div className="vw-patch-scope" role="note">
              <div>
                このパッチに含まれるのは、既存アイテムへのタグ・お気に入り・既読・コレクション・ゴミ箱・マーカー・メモ変更だけです。
              </div>
              <div>
                {exportedPatch ? (
                  <>
                    対象外（検出分）: 新規取り込み {exportedPatch.outOfScope?.newItems ?? 0} 件 /
                    URL・本文などの内容変更 {exportedPatch.outOfScope?.contentItems ?? 0} 件 /
                    完全削除 {exportedPatch.outOfScope?.removedItems ?? 0} 件 / 構造変更{' '}
                    {exportedPatch.outOfScope?.structureChanges ?? 0} 件
                  </>
                ) : (
                  '対象外変更を集計中…'
                )}
              </div>
              <div>
                完全な持ち出しには Desktop
                バックアップまたはスナップショット書き出しを使用してください。
              </div>
            </div>
            <textarea
              className="vw-patch-textarea"
              readOnly
              rows={5}
              aria-label="書き出しパッチ JSON"
              value={exportedJson}
            />
            <div className="vw-patch-actions">
              <button
                type="button"
                className="vw-btn"
                disabled={!exportedJson}
                onClick={handleDownload}
              >
                <DownloadIcon size={12} />
                <span className="vw-control-label">ダウンロード (.webclip-patch.json)</span>
              </button>
              <button
                type="button"
                className="vw-btn"
                disabled={!exportedJson}
                onClick={() => onCopyText(exportedJson, '差分パッチ JSON')}
              >
                <span className="vw-control-label">JSON をコピー</span>
              </button>
            </div>
          </section>

          <hr className="vw-menu-sep" />

          <section className="vw-patch-section" aria-label="差分パッチを取り込む">
            <div className="vw-patch-sec-head">
              <h3>非破壊マージ取り込み</h3>
              <label className="vw-patch-file-label">
                <UploadIcon size={12} />
                <span>ファイルを選択</span>
                <input
                  type="file"
                  accept=".json,.webclip-patch.json"
                  aria-label="パッチファイルを選択"
                  className="vw-sr-only"
                  onChange={handleFileChange}
                />
              </label>
            </div>
            <textarea
              className="vw-patch-textarea"
              rows={5}
              aria-label="取り込みパッチ JSON"
              placeholder="ここに .webclip-patch.json の内容を貼り付け、またはファイルを選択…"
              value={importText}
              onChange={(e) => setImportText(e.target.value)}
            />
            {importError && (
              <div className="vw-patch-error" role="alert">
                {importError}
              </div>
            )}
            <div className="vw-patch-actions">
              <button
                type="button"
                className="vw-btn"
                disabled={busy}
                onClick={() => void handleApply()}
              >
                <span className="vw-control-label">非破壊マージで取り込む</span>
              </button>
            </div>

            {lastReport && (
              <div className="vw-patch-report" role="status" aria-live="polite">
                <div>
                  適用: {lastReport.appliedItems} 件 / マーカー更新: {lastReport.updatedMarkers} 件
                  / メモ更新: {lastReport.updatedNotes} 件 / スキップ: {lastReport.skippedItems} 件
                </div>
                {lastReport.conflicts.length > 0 && (
                  <ul className="vw-patch-conflicts" aria-label="競合退避一覧">
                    {lastReport.conflicts.map((c) => (
                      <li key={`${c.itemId}-${c.conflictFile}`}>
                        <strong>{c.conflictFile}</strong>: {c.reason}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
