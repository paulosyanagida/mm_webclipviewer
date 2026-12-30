import { useEffect, useMemo, useRef } from 'react';
import type { ClipItem } from '../core/types/clip';
import { PortableNote } from './PortableNote';

export interface PermanentDeleteDialogProps {
  readonly items: readonly ClipItem[] | null;
  readonly isPortable?: boolean;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}

function parseSizeBytes(label: string): number {
  const m = label.trim().match(/^([\d.]+)\s*(B|KB|MB|GB)$/i);
  if (!m) return 0;
  const val = Number.parseFloat(m[1] ?? '0');
  if (!Number.isFinite(val)) return 0;
  const unit = (m[2] ?? 'B').toUpperCase();
  if (unit === 'GB') return val * 1024 * 1024 * 1024;
  if (unit === 'MB') return val * 1024 * 1024;
  if (unit === 'KB') return val * 1024;
  return val;
}

function formatBytes(bytes: number): string {
  if (bytes <= 0) return '計測なし';
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${Math.round(bytes)} B`;
}

/**
 * Native permanent-delete confirmation modal (REQ-MGMT-02, ADR-03):
 * - Uses native `<dialog role="alertdialog" closedby="closerequest">`.
 * - Lists target items, total size, and explicit Raindrop permanent deletion warning.
 * - Places initial focus on the safe "キャンセル" button.
 */
export function PermanentDeleteDialog({
  items,
  isPortable = false,
  onCancel,
  onConfirm,
}: PermanentDeleteDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cancelBtnRef = useRef<HTMLButtonElement>(null);

  const totalSizeLabel = useMemo(() => {
    if (!items || items.length === 0) return '計測なし';
    const sum = items.reduce((acc, it) => acc + parseSizeBytes(it.size), 0);
    return formatBytes(sum);
  }, [items]);

  useEffect(() => {
    const el = dialogRef.current;
    if (!el || !items || items.length === 0) return;

    el.setAttribute('closedby', 'closerequest');
    if (typeof el.showModal === 'function') {
      if (!el.open) el.showModal();
    } else {
      el.setAttribute('open', '');
    }
    cancelBtnRef.current?.focus();

    return () => {
      if (el.open) {
        if (typeof el.close === 'function') el.close();
        else el.removeAttribute('open');
      }
    };
  }, [items]);

  if (!items || items.length === 0) return null;

  return (
    <dialog
      ref={dialogRef}
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="vw-purge-title"
      aria-describedby="vw-purge-desc"
      className="vw-alert-dialog"
      onCancel={(e) => {
        e.preventDefault();
        onCancel();
      }}
    >
      <div className="vw-alert-body">
        <h2 id="vw-purge-title" className="vw-alert-title">
          完全に削除しますか？（{items.length} 件）
        </h2>
        <p id="vw-purge-desc" className="vw-alert-desc">
          この操作は元に戻せません（Undo
          履歴も消去されます）。ローカルの実ファイル・引用・メモが完全に消去され、
          <strong>Raindrop 連携済み項目は Raindrop 側からも完全削除されます。</strong>
        </p>

        {isPortable && (
          <PortableNote label="Portable mode の完全削除について">
            Portable mode の完全削除はセッション限定で、差分パッチには含まれません。
          </PortableNote>
        )}

        <div className="vw-alert-summary">
          <span>対象: {items.length} 件</span>
          <span>総容量: {totalSizeLabel}</span>
        </div>

        <ul className="vw-alert-list" aria-label="完全削除の対象一覧">
          {items.map((it) => (
            <li key={it.id} className="vw-alert-list-row">
              <span className="vw-alert-item-title">{it.title}</span>
              <span className="vw-alert-item-size">{it.size}</span>
            </li>
          ))}
        </ul>

        <div className="vw-alert-actions">
          <button ref={cancelBtnRef} type="button" className="vw-btn" onClick={onCancel}>
            <span className="vw-control-label">キャンセル</span>
          </button>
          <button type="button" className="vw-btn is-danger" onClick={onConfirm}>
            <span className="vw-control-label">完全削除する</span>
          </button>
        </div>
      </div>
    </dialog>
  );
}
