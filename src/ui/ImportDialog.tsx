import {
  type ChangeEvent,
  type DragEvent,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import {
  buildExcerpt,
  checkImportSizeWarning,
  detectFormatFromFileName,
  detectFormatFromUrl,
  formatSizeLabel,
  sanitizeSvgContent,
} from '../core/ingest/ingestLogic';
import type {
  ClipFormat,
  CollectionNode,
  DuplicatePolicy,
  IngestClipInput,
  IngestClipResult,
  RuntimeCapabilities,
} from '../core/types/clip';
import { CloseIcon, UploadIcon } from './icons';

export interface ImportDialogProps {
  readonly open: boolean;
  readonly runtime?: RuntimeCapabilities['runtime'];
  readonly collections: readonly CollectionNode[];
  readonly maxImportSizeMb: number;
  readonly initialFile: File | null;
  readonly onClose: () => void;
  readonly onIngestClip: (input: IngestClipInput) => Promise<IngestClipResult | null>;
  readonly onOpenExistingItem: (itemId: string) => void;
}

function collectCollectionNames(nodes: readonly CollectionNode[]): string[] {
  const out: string[] = [];
  for (const n of nodes) {
    out.push(n.name);
    if (n.children.length > 0) {
      out.push(...collectCollectionNames(n.children));
    }
  }
  return out;
}

/**
 * Manual URL & Local File D&D Ingest Modal (REQ-INGEST-01..04, ADR-07):
 * - Manual URL add with ADR-07 3-way duplicate resolution (`既存を開く / 本文再取得・更新 / 別アイテム新規保存`).
 * - Local file D&D / picker with >100 MB warning -> link-only fallback, failure-safe link-only capture,
 *   and SVG active-content stripping.
 */
export function ImportDialog({
  open,
  runtime,
  collections,
  maxImportSizeMb,
  initialFile,
  onClose,
  onIngestClip,
  onOpenExistingItem,
}: ImportDialogProps) {
  const [mode, setMode] = useState<'url' | 'file'>('url');
  const [url, setUrl] = useState('');
  const [title, setTitle] = useState('');
  const [collection, setCollection] = useState('未分類');
  const [tagsRaw, setTagsRaw] = useState('');
  const [body, setBody] = useState('');
  const [originalHtml, setOriginalHtml] = useState<string | undefined>(undefined);
  const [format, setFormat] = useState<ClipFormat>('html');
  const [fileName, setFileName] = useState('');
  const [fileSizeBytes, setFileSizeBytes] = useState<number>(0);
  const [sourceFile, setSourceFile] = useState<File | null>(null);
  const [linkOnly, setLinkOnly] = useState(false);
  const [failureReason, setFailureReason] = useState('');
  const [sizeWarning, setSizeWarning] = useState<string | null>(null);
  const [duplicateHit, setDuplicateHit] = useState<IngestClipResult | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const urlInputRef = useRef<HTMLInputElement>(null);

  const collectionNames = collectCollectionNames(collections);

  const resetForm = useCallback(() => {
    setUrl('');
    setTitle('');
    setCollection('未分類');
    setTagsRaw('');
    setBody('');
    setOriginalHtml(undefined);
    setFormat('html');
    setFileName('');
    setFileSizeBytes(0);
    setSourceFile(null);
    setLinkOnly(false);
    setFailureReason('');
    setSizeWarning(null);
    setDuplicateHit(null);
    setErrorMsg(null);
  }, []);

  const loadLocalFile = useCallback(
    async (file: File) => {
      setErrorMsg(null);
      setDuplicateHit(null);
      setMode('file');
      setFileName(file.name);
      setFileSizeBytes(file.size);
      setSourceFile(file);
      const detected = detectFormatFromFileName(file.name, file.type);
      setFormat(detected);
      const stem = file.name.replace(/\.[^.]+$/, '');
      setTitle(stem || file.name);
      setUrl(`file:///local/${encodeURIComponent(file.name)}`);

      const sizeCheck = checkImportSizeWarning(file.size, maxImportSizeMb);
      setSizeWarning(sizeCheck.warning);
      if (sizeCheck.exceedsLimit) {
        setLinkOnly(true);
        setFailureReason(`上限超過（${formatSizeLabel(file.size)} > ${maxImportSizeMb} MB）`);
        setBody(`上限サイズを超過したためリンクのみ保存されました: ${file.name}`);
        setOriginalHtml(undefined);
        return;
      }

      setLinkOnly(false);
      setFailureReason('');
      const lower = file.name.toLowerCase();
      try {
        if (lower.endsWith('.svg')) {
          const raw = await file.text();
          const cleaned = sanitizeSvgContent(raw);
          setBody(`SVG 画像ファイル: ${file.name}`);
          setOriginalHtml(cleaned);
        } else if (lower.endsWith('.html') || lower.endsWith('.htm')) {
          const raw = await file.text();
          setOriginalHtml(raw);
          setBody(buildExcerpt(raw, 2000));
        } else if (lower.endsWith('.md') || lower.endsWith('.txt')) {
          const raw = await file.text();
          setBody(raw);
          setOriginalHtml(undefined);
        } else {
          setBody(`ローカルファイル: ${file.name}（${formatSizeLabel(file.size)}）`);
          setOriginalHtml(undefined);
        }
      } catch (err) {
        setLinkOnly(true);
        setFailureReason(err instanceof Error ? err.message : 'ファイル読み込みに失敗しました');
        setBody(`読み込み失敗のためリンクのみ保存されました: ${file.name}`);
      }
    },
    [maxImportSizeMb],
  );

  useEffect(() => {
    if (!open) return;
    if (initialFile) {
      void loadLocalFile(initialFile);
    } else {
      resetForm();
      setMode('url');
      window.setTimeout(() => urlInputRef.current?.focus(), 0);
    }
  }, [initialFile, loadLocalFile, open, resetForm]);

  if (!open) return null;

  const parseTags = (): string[] =>
    tagsRaw
      .split(/[\s,、]+/)
      .map((t) => t.trim().replace(/^#/, ''))
      .filter(Boolean);

  const exceedsImportSizeLimit =
    mode === 'file' && checkImportSizeWarning(fileSizeBytes, maxImportSizeMb).exceedsLimit;
  const effectiveLinkOnly = linkOnly || exceedsImportSizeLimit;

  const buildInput = (
    duplicatePolicy: DuplicatePolicy,
    originalFileBytes?: Uint8Array,
  ): IngestClipInput => {
    const trimmedUrl = url.trim();
    const resolvedFormat = mode === 'url' ? detectFormatFromUrl(trimmedUrl) : format;
    const resolvedTitle = title.trim() || fileName || trimmedUrl || '無題のクリップ';
    return {
      title: resolvedTitle,
      url: trimmedUrl,
      format: resolvedFormat,
      collection,
      tags: parseTags(),
      body: body.trim(),
      ...(originalHtml && !effectiveLinkOnly ? { originalHtml } : {}),
      ...(originalFileBytes ? { originalFileBytes } : {}),
      excerpt: buildExcerpt(body.trim() || resolvedTitle),
      ...(fileSizeBytes > 0 ? { sizeBytes: fileSizeBytes } : {}),
      ...(fileName ? { fileName } : {}),
      linkOnly: effectiveLinkOnly,
      ...(effectiveLinkOnly && failureReason.trim() ? { failureReason: failureReason.trim() } : {}),
      duplicatePolicy,
    };
  };

  const submitIngest = async (policy: DuplicatePolicy) => {
    if (mode === 'url' && !url.trim()) {
      setErrorMsg('取り込む URL を入力してください');
      return;
    }
    if (mode === 'file' && !fileName && !title.trim()) {
      setErrorMsg('取り込むファイルを選択するかドロップしてください');
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    try {
      const originalFileBytes =
        mode === 'file' && sourceFile && !effectiveLinkOnly && runtime !== 'singlehtml-memory'
          ? new Uint8Array(await sourceFile.arrayBuffer())
          : undefined;
      const result = await onIngestClip(buildInput(policy, originalFileBytes));
      if (!result) return;
      if (result.status === 'duplicate_found') {
        setDuplicateHit(result);
        return;
      }
      setDuplicateHit(null);
      onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleFileInput = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) void loadLocalFile(file);
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragOver(false);
    const file = e.dataTransfer.files?.[0];
    if (file) void loadLocalFile(file);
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
        aria-label="取り込みダイアログを閉じる"
        tabIndex={-1}
        onClick={onClose}
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-label="クリップを取り込む"
        className="vw-patch-dialog"
        onKeyDown={onDialogKeyDown}
      >
        <div className="vw-patch-head">
          <h2 className="vw-patch-title">クリップを取り込む</h2>
          <button
            type="button"
            className="vw-ib"
            aria-label="取り込みダイアログを閉じる"
            onClick={onClose}
          >
            <CloseIcon size={12} />
          </button>
        </div>

        <div className="vw-patch-body">
          {runtime === 'singlehtml-memory' && (
            <div className="vw-patch-scope" role="note">
              <div>
                Portable mode の取り込みはセッション限定の下書きです。Single-HTML
                ファイルや差分パッチへ自動保存されません。
              </div>
              <div>
                原本バイナリは差分パッチに含まれません。永続化する場合は Desktop 版、または将来の
                Workspace mode 接続を使用してください。
              </div>
            </div>
          )}
          <div className="vw-seg-group" role="tablist" aria-label="取り込み方法">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'url'}
              className="vw-seg-btn"
              onClick={() => {
                setMode('url');
                setDuplicateHit(null);
                setErrorMsg(null);
              }}
            >
              <span className="vw-control-label">URL を追加</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'file'}
              className="vw-seg-btn"
              onClick={() => {
                setMode('file');
                setDuplicateHit(null);
                setErrorMsg(null);
              }}
            >
              <span className="vw-control-label">ローカルファイル</span>
            </button>
          </div>

          {mode === 'file' && (
            <section
              aria-label="ファイルドロップ領域"
              className={`vw-dropzone${dragOver ? ' is-drag-over' : ''}`}
              onDragOver={(e) => {
                e.preventDefault();
                setDragOver(true);
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={handleDrop}
            >
              <label className="vw-patch-file-label">
                <UploadIcon size={12} />
                <span>ファイルを選択（またはここへドロップ）</span>
                <input
                  type="file"
                  accept=".html,.htm,.md,.txt,.pdf,.epub,.png,.jpg,.jpeg,.webp,.svg"
                  aria-label="取り込むローカルファイルを選択"
                  className="vw-sr-only"
                  onChange={handleFileInput}
                />
              </label>
              {fileName && (
                <div className="vw-mono-muted">
                  選択中: {fileName}（{formatSizeLabel(fileSizeBytes)} / {format.toUpperCase()}）
                </div>
              )}
            </section>
          )}

          {sizeWarning && (
            <div className="vw-conflict-banner" role="alert">
              <div className="vw-conflict-title">サイズ上限警告（REQ-INGEST-03）</div>
              <p className="vw-conflict-desc">{sizeWarning}</p>
            </div>
          )}

          <div className="vw-form-grid">
            {mode === 'url' && (
              <div className="vw-form-field">
                <label className="vw-info-field-label" htmlFor="vw-import-url">
                  URL
                </label>
                <input
                  ref={urlInputRef}
                  id="vw-import-url"
                  type="url"
                  className="vw-inline-input"
                  placeholder="https://example.com/article"
                  value={url}
                  onChange={(e) => {
                    setUrl(e.target.value);
                    setDuplicateHit(null);
                  }}
                />
              </div>
            )}

            <div className="vw-form-field">
              <label className="vw-info-field-label" htmlFor="vw-import-title">
                タイトル
              </label>
              <input
                id="vw-import-title"
                type="text"
                className="vw-inline-input"
                placeholder="記事タイトル（省略時は URL / ファイル名）"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
              />
            </div>

            <div className="vw-form-row-2">
              <div className="vw-form-field">
                <label className="vw-info-field-label" htmlFor="vw-import-col">
                  コレクション
                </label>
                <select
                  id="vw-import-col"
                  className="vw-select"
                  value={collection}
                  onChange={(e) => setCollection(e.target.value)}
                >
                  {!collectionNames.includes('未分類') && <option value="未分類">未分類</option>}
                  {collectionNames.map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="vw-form-field">
                <label className="vw-info-field-label" htmlFor="vw-import-tags">
                  タグ（カンマ／空白区切り）
                </label>
                <input
                  id="vw-import-tags"
                  type="text"
                  className="vw-inline-input"
                  placeholder="例: SQLite, 設計"
                  value={tagsRaw}
                  onChange={(e) => setTagsRaw(e.target.value)}
                />
              </div>
            </div>

            <div className="vw-form-field">
              <label className="vw-info-field-label" htmlFor="vw-import-body">
                本文 Markdown / 抜粋
              </label>
              <textarea
                id="vw-import-body"
                className="vw-patch-textarea"
                rows={4}
                placeholder="取り込む本文テキストまたは抜粋…"
                value={body}
                onChange={(e) => setBody(e.target.value)}
              />
            </div>

            <label className="vw-check-row">
              <input
                type="checkbox"
                checked={effectiveLinkOnly}
                disabled={exceedsImportSizeLimit}
                onChange={(e) => setLinkOnly(e.target.checked)}
              />
              <span>リンクのみ保存（認証壁・403・サイズ超過時の安全退避）</span>
            </label>

            {effectiveLinkOnly && (
              <div className="vw-form-field">
                <label className="vw-info-field-label" htmlFor="vw-import-reason">
                  退避理由（任意）
                </label>
                <input
                  id="vw-import-reason"
                  type="text"
                  className="vw-inline-input"
                  placeholder="例: HTTP 403 / Paywall"
                  value={failureReason}
                  onChange={(e) => setFailureReason(e.target.value)}
                />
              </div>
            )}
          </div>

          {errorMsg && (
            <div className="vw-patch-error" role="alert">
              {errorMsg}
            </div>
          )}

          {/* ADR-07: 3-Way Duplicate URL Resolution Panel */}
          {duplicateHit && (
            <div className="vw-conflict-banner" role="alert">
              <div className="vw-conflict-title">同じ URL のクリップが既に存在します（ADR-07）</div>
              <p className="vw-conflict-desc">
                既存アイテム: <strong>{duplicateHit.item.title}</strong>（
                <code>{duplicateHit.canonicalUrl}</code>）
              </p>
              <div className="vw-conflict-actions">
                <button
                  type="button"
                  className="vw-btn"
                  onClick={() => {
                    const targetId = duplicateHit.item.id;
                    setDuplicateHit(null);
                    onClose();
                    onOpenExistingItem(targetId);
                  }}
                >
                  <span className="vw-control-label">既存を開く</span>
                </button>
                <button
                  type="button"
                  className="vw-btn"
                  disabled={busy}
                  onClick={() => void submitIngest('update')}
                >
                  <span className="vw-control-label">本文を再取得・更新（引用・メモ保持）</span>
                </button>
                <button
                  type="button"
                  className="vw-btn"
                  disabled={busy}
                  onClick={() => void submitIngest('create_new')}
                >
                  <span className="vw-control-label">別アイテムとして新規保存</span>
                </button>
              </div>
            </div>
          )}

          <div className="vw-alert-actions">
            <button type="button" className="vw-btn" onClick={onClose}>
              <span className="vw-control-label">キャンセル</span>
            </button>
            <button
              type="button"
              className="vw-btn"
              disabled={busy}
              onClick={() => void submitIngest('detect')}
            >
              <span className="vw-control-label">取り込む</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
