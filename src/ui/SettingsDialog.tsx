import { type KeyboardEvent, useEffect, useRef, useState } from 'react';
import { formatSizeLabel } from '../core/ingest/ingestLogic';
import { clampAutoMarkReadDelaySec } from '../core/reading/autoRead';
import type {
  AppSettings,
  BackupResult,
  IndexRebuildStatus,
  ReadingFontFamily,
  ReadingFontSize,
  RuntimeCapabilities,
  ThemeMode,
} from '../core/types/clip';
import { sanitizeReadingFontCustom } from '../core/types/clip';
import { isReadingFontInstalled } from '../state/readingFont';
import { CloseIcon, DownloadIcon } from './icons';

export type SettingsCategory = 'content' | 'raindrop' | 'sync_watch' | 'appearance' | 'data';

const SETTINGS_CATEGORIES: readonly { readonly id: SettingsCategory; readonly label: string }[] = [
  { id: 'content', label: 'コンテンツ' },
  { id: 'raindrop', label: 'Raindrop' },
  { id: 'sync_watch', label: '自動更新' },
  { id: 'appearance', label: '表示' },
  { id: 'data', label: 'データ' },
];

const READING_SIZES: readonly ReadingFontSize[] = [16, 17, 18];

const isEditorEndNavigationKey = (e: KeyboardEvent<HTMLInputElement>) => {
  const isEnd = e.key === 'End' && !e.ctrlKey && !e.metaKey && !e.altKey;
  const isControlE = e.code === 'KeyE' && e.ctrlKey && !e.metaKey && !e.altKey;
  const isMetaArrowRight = e.key === 'ArrowRight' && e.metaKey && !e.ctrlKey && !e.altKey;
  return isEnd || isControlE || isMetaArrowRight;
};

export interface SettingsDialogProps {
  readonly open: boolean;
  readonly settings: AppSettings;
  readonly capabilities: RuntimeCapabilities | null;
  readonly lastBackup: BackupResult | null;
  readonly indexRebuildStatus?: IndexRebuildStatus | null;
  readonly onClose: () => void;
  readonly onUpdateSettings: (patch: Partial<AppSettings>) => Promise<boolean>;
  readonly onExportBackup: () => Promise<BackupResult | null>;
  readonly onClearCache: () => Promise<void>;
  readonly onStartIndexRebuild?: () => Promise<boolean>;
  readonly onOpenImportDialog: () => void;
  /**
   * UI-4: OS font families — single source of truth owned by the viewer controller
   * (Desktop IPC / queryLocalFonts results both land here). The body font
   * application evaluates this same list, so the not-found warning can never
   * disagree with what the body actually does.
   */
  readonly systemFonts?: readonly string[] | null;
  /** UI-4: report a queryLocalFonts result back to the controller. */
  readonly onSystemFontsLoaded?: (fonts: readonly string[]) => void;
  /** REQ-DUAL-03c: connected workspace folder name (Slice 3.2A), null when Portable/Desktop. */
  readonly workspaceFolderName?: string | null;
  /** REQ-DUAL-03c: open a local workspace folder via showDirectoryPicker (Chromium only). */
  readonly onOpenLocalFolder?: () => void;
  /** REQ-DUAL-03c: disconnect the workspace folder and return to Portable mode. */
  readonly onCloseLocalFolder?: () => void;
}

/**
 * 5-Category Settings Modal (REQ-MGMT-03, REQ-NFR-02):
 * コンテンツ / Raindrop / 自動更新 / 表示（テーマ・読書サイズ 16/17/18px・書体 ゴシック/明朝）/
 * データ（キャッシュ削除・検索索引再構築・state.db VACUUM INTO / JSON スナップショットバックアップ書き出し）。
 * Explicitly omits a separate Shortcuts tab (all shortcuts live in `⌘K` Command Palette).
 */
export function SettingsDialog({
  open,
  settings,
  capabilities,
  lastBackup,
  indexRebuildStatus = null,
  onClose,
  onUpdateSettings,
  onExportBackup,
  onClearCache,
  onStartIndexRebuild,
  onOpenImportDialog,
  workspaceFolderName = null,
  onOpenLocalFolder,
  onCloseLocalFolder,
  systemFonts = null,
  onSystemFontsLoaded = () => {},
}: SettingsDialogProps) {
  const [category, setCategory] = useState<SettingsCategory>('content');
  const [editorCmd, setEditorCmd] = useState(settings.externalEditorCommand);
  const [debounceMs, setDebounceMs] = useState(String(settings.watchDebounceMs));
  const [maxSizeMb, setMaxSizeMb] = useState(String(settings.maxImportSizeMb));
  // ADR-06 auto-read drafting: the delay input is a controlled draft (IME-safe),
  // while the two toggles persist immediately on change.
  const [autoReadDelayDraft, setAutoReadDelayDraft] = useState(
    String(settings.autoMarkReadDelaySec),
  );
  const autoReadDelayCompositionRef = useRef(false);
  // Synchronous mirror of the delay draft — controlled-input state flushes one
  // macrotask behind fast scripted input (fill → Enter in the same tick), and the
  // commit path must never clamp a stale draft back over what the user typed.
  const autoReadDelayDraftRef = useRef(String(settings.autoMarkReadDelaySec));
  const [busyAction, setBusyAction] = useState<'backup' | 'cache' | 'rebuild' | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const editorCompositionRef = useRef(false);
  const editorInputVersionRef = useRef(0);
  // UI-4 custom reading font state.
  const [customFontDraft, setCustomFontDraft] = useState(settings.readingFontCustom);
  const [fontListError, setFontListError] = useState(false);
  const customFontCompositionRef = useRef(false);

  // Latest-callback ref so the native listeners below never capture a stale onClose.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // UI-3B: native top-layer <dialog> — same safety pattern as PermanentDeleteDialog:
  // showModal() where available, plain `open` attribute as the jsdom fallback.
  // Backdrop dismissal is an imperative hit-test (clicks on the backdrop target the
  // <dialog> element itself; inner clicks bubble from their real targets), so it is
  // a native listener rather than a JSX onClick control. Keyboard users close via
  // the native cancel event (Escape) handled in JSX below.
  useEffect(() => {
    // `open` is a genuine dependency: the component returns null while closed, so the
    // first mount has no element at all — the effect must re-run when it appears.
    if (!open) return;
    const el = dialogRef.current;
    if (!el) return;
    if (typeof el.showModal === 'function') {
      if (!el.open) el.showModal();
    } else {
      el.setAttribute('open', '');
    }
    const onBackdropClick = (e: MouseEvent) => {
      if (e.target === el) onCloseRef.current();
    };
    el.addEventListener('click', onBackdropClick);
    return () => {
      el.removeEventListener('click', onBackdropClick);
      if (el.open) {
        if (typeof el.close === 'function') el.close();
        else el.removeAttribute('open');
      }
    };
  }, [open]);

  useEffect(() => {
    setEditorCmd(settings.externalEditorCommand);
    setDebounceMs(String(settings.watchDebounceMs));
    setMaxSizeMb(String(settings.maxImportSizeMb));
    setCustomFontDraft(settings.readingFontCustom);
    const autoDelay = String(settings.autoMarkReadDelaySec);
    autoReadDelayDraftRef.current = autoDelay;
    setAutoReadDelayDraft(autoDelay);
  }, [settings]);

  useEffect(() => {
    if (!open) return;
    setFeedback(null);
    window.setTimeout(() => closeBtnRef.current?.focus(), 0);
  }, [open]);

  // UI-4: the OS font list is loaded by the viewer controller through the real
  // backend (production never passes a backend prop to App, so any dialog-side
  // loading through props was dead code). Browser runtimes still need transient
  // user activation for queryLocalFonts — that stays behind the fetch button below.
  const customFontActive = settings.readingFontFamily === 'custom';

  if (!open) return null;

  const finishSettingsSave = async (save: () => Promise<boolean>, successMessage: string) => {
    try {
      const saved = await save();
      setFeedback(saved ? successMessage : '設定の保存に失敗しました');
    } catch {
      setFeedback('設定の保存に失敗しました');
    }
  };

  // Instant-apply controls (theme / font segmented buttons) stay silent on success —
  // the pressed state already reflects the change — but must still surface exactly one
  // failure notification instead of failing silently (Slice 1D audit).
  const applyInstantSettings = (patch: Partial<AppSettings>) => {
    void onUpdateSettings(patch)
      .then((saved) => {
        if (!saved) setFeedback('設定の保存に失敗しました');
      })
      .catch(() => {
        setFeedback('設定の保存に失敗しました');
      });
  };

  const queryLocalFontsAvailable =
    typeof window !== 'undefined' &&
    typeof (window as unknown as { queryLocalFonts?: unknown }).queryLocalFonts === 'function';
  const showFontFetchButton =
    customFontActive && capabilities?.runtime !== 'tauri' && queryLocalFontsAvailable;

  const handleFetchSystemFonts = async () => {
    const queryLocalFonts = (
      window as unknown as {
        queryLocalFonts?: () => Promise<readonly { family: string }[]>;
      }
    ).queryLocalFonts;
    if (!queryLocalFonts) return;
    try {
      // `window` must stay the receiver — detached invocation throws
      // `TypeError: Illegal invocation` in real Chromium (Devin 5100493164).
      const fonts = await queryLocalFonts.call(window);
      const families = [...new Set(fonts.map((f) => f.family).filter(Boolean))].sort((a, b) =>
        a.toLowerCase().localeCompare(b.toLowerCase()),
      );
      onSystemFontsLoaded(families);
      setFontListError(false);
    } catch {
      // NotAllowedError / SecurityError — degrade to manual input with inline guidance.
      setFontListError(true);
    }
  };

  const commitCustomFont = () => {
    if (customFontCompositionRef.current) return;
    const sanitized = sanitizeReadingFontCustom(customFontDraft);
    setCustomFontDraft(sanitized);
    if (sanitized !== settings.readingFontCustom) {
      applyInstantSettings({ readingFontCustom: sanitized });
    }
  };

  const handleCustomFontKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    // IME conversion-in-progress: Escape belongs to the IME's conversion cancel.
    // Stop it from reaching the app-level dialog-closing handler, but never
    // preventDefault — the native conversion cancel must still happen (Devin 5100493623).
    if (e.key === 'Escape' && (e.nativeEvent.isComposing || customFontCompositionRef.current)) {
      e.stopPropagation();
      return;
    }
    if (e.key === 'Enter' && !e.nativeEvent.isComposing && !customFontCompositionRef.current) {
      e.preventDefault();
      commitCustomFont();
    }
  };

  // The not-found warning only evaluates the COMMITTED name, and prefers the loaded
  // OS font list (ground truth) before the canvas measurement fallback.
  const committedCustom = settings.readingFontCustom.trim();
  const customFontMissing =
    customFontActive &&
    committedCustom.length > 0 &&
    !isReadingFontInstalled(committedCustom, { systemFonts });

  const handleSaveEditorCmd = async () => {
    const trimmed = editorCmd.trim();
    if (trimmed === settings.externalEditorCommand) return;
    await finishSettingsSave(
      () => onUpdateSettings({ externalEditorCommand: trimmed }),
      '外部エディター設定を保存しました',
    );
  };

  const handleEditorCmdKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape' && (e.nativeEvent.isComposing || editorCompositionRef.current)) {
      e.stopPropagation();
      return;
    }
    if (
      !isEditorEndNavigationKey(e) ||
      e.shiftKey ||
      e.nativeEvent.isComposing ||
      e.nativeEvent.defaultPrevented ||
      editorCompositionRef.current
    ) {
      return;
    }

    const input = e.currentTarget;
    const nativeEvent = e.nativeEvent;
    const valueAtOperation = input.value;
    const inputVersionAtOperation = editorInputVersionRef.current;
    window.requestAnimationFrame(() => {
      if (nativeEvent.defaultPrevented) return;
      if (!input.isConnected) return;
      if (document.activeElement !== input) return;
      if (editorCompositionRef.current) return;
      if (input.value !== valueAtOperation) return;
      if (editorInputVersionRef.current !== inputVersionAtOperation) return;
      if (
        input.selectionStart !== input.value.length ||
        input.selectionEnd !== input.value.length
      ) {
        return;
      }
      if (input.scrollWidth <= input.clientWidth) return;

      const maxScrollLeft = input.scrollWidth - input.clientWidth;
      if (input.scrollLeft !== maxScrollLeft) input.scrollLeft = maxScrollLeft;
    });
  };

  // ADR-06 — the master switch and scroll-end toggle persist immediately; the
  // delay input follows the same IME-respecting blur/Enter-commit contract as the
  // external editor command field, clamped to integer `1..=60` on save.
  const handleToggleAutoMarkRead = async (enabled: boolean) => {
    await finishSettingsSave(
      () => onUpdateSettings({ autoMarkRead: enabled }),
      enabled ? '自動既読を有効にしました' : '自動既読を無効にしました',
    );
  };

  const handleToggleAutoReadScrollEnd = async (enabled: boolean) => {
    await finishSettingsSave(
      () => onUpdateSettings({ autoMarkReadOnScrollEnd: enabled }),
      enabled
        ? '末尾スクロールでの自動既読を有効にしました'
        : '末尾スクロールでの自動既読を無効にしました',
    );
  };

  const handleSaveAutoReadDelay = async () => {
    if (autoReadDelayCompositionRef.current) return;
    const parsed = Number.parseInt(autoReadDelayDraftRef.current, 10);
    const clamped = clampAutoMarkReadDelaySec(parsed);
    autoReadDelayDraftRef.current = String(clamped);
    setAutoReadDelayDraft(String(clamped));
    if (clamped !== settings.autoMarkReadDelaySec) {
      await finishSettingsSave(
        () => onUpdateSettings({ autoMarkReadDelaySec: clamped }),
        `自動既読までの滞在時間を ${clamped} 秒に保存しました`,
      );
    }
  };

  const handleSaveMaxSize = async () => {
    const parsed = Number.parseInt(maxSizeMb, 10);
    const clamped = Number.isFinite(parsed) ? Math.max(1, Math.min(2048, parsed)) : 100;
    setMaxSizeMb(String(clamped));
    if (clamped !== settings.maxImportSizeMb) {
      await finishSettingsSave(
        () => onUpdateSettings({ maxImportSizeMb: clamped }),
        `取り込みサイズ警告上限を ${clamped} MB に保存しました`,
      );
    }
  };

  const handleSaveDebounce = async () => {
    const parsed = Number.parseInt(debounceMs, 10);
    const clamped = Number.isFinite(parsed) ? Math.max(100, Math.min(5000, parsed)) : 300;
    setDebounceMs(String(clamped));
    if (clamped !== settings.watchDebounceMs) {
      await finishSettingsSave(
        () => onUpdateSettings({ watchDebounceMs: clamped }),
        `ファイル監視デバウンスを ${clamped} ms に保存しました`,
      );
    }
  };

  const handleBackup = async () => {
    setBusyAction('backup');
    setFeedback(null);
    try {
      const result = await onExportBackup();
      if (!result) return;
      if (result.snapshotJson) {
        const blob = new Blob([result.snapshotJson], {
          type: 'application/json;charset=utf-8',
        });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = result.destination;
        a.click();
        URL.revokeObjectURL(url);
      }
      setFeedback(
        `バックアップを作成しました: ${result.destination}（${formatSizeLabel(result.sizeBytes)}）`,
      );
    } catch (err) {
      setFeedback(
        `バックアップに失敗しました: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleClearCache = async () => {
    setBusyAction('cache');
    setFeedback(null);
    try {
      await onClearCache();
      setFeedback('キャッシュを削除しました（索引・正本データは保持されます）');
    } catch (err) {
      setFeedback(
        `キャッシュ削除に失敗しました: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setBusyAction(null);
    }
  };

  const runtimeLabel =
    capabilities?.runtime === 'tauri'
      ? 'Desktop（Tauri 2 + SQLite WAL）'
      : capabilities?.runtime === 'singlehtml-fs'
        ? 'Single-HTML（ローカルフォルダ接続）'
        : 'Single-HTML（スタンドアロン・スナップショット）';

  return (
    <dialog
      ref={dialogRef}
      className="vw-settings-dialog"
      aria-labelledby="vw-settings-title"
      onCancel={(e) => {
        // The app-level Escape ordering (dialogs first, selection last) stays intact —
        // prevent the native close so React state remains the single source of truth.
        e.preventDefault();
        // An Escape that merely cancels an in-progress IME conversion must not close
        // the dialog (Devin 5100493623).
        if (
          customFontCompositionRef.current ||
          editorCompositionRef.current ||
          autoReadDelayCompositionRef.current
        )
          return;
        onClose();
      }}
    >
      <div className="vw-settings-shell">
        <div className="vw-patch-head">
          <h2 className="vw-patch-title" id="vw-settings-title">
            設定
          </h2>
          <button
            ref={closeBtnRef}
            type="button"
            className="vw-ib"
            aria-label="設定を閉じる"
            onClick={onClose}
          >
            <CloseIcon size={12} />
          </button>
        </div>

        <div className="vw-settings-layout">
          <div className="vw-settings-nav" role="tablist" aria-label="設定カテゴリー">
            {SETTINGS_CATEGORIES.map((cat) => (
              <button
                key={cat.id}
                type="button"
                role="tab"
                id={`settings-tab-${cat.id}`}
                aria-selected={category === cat.id}
                aria-controls={`settings-panel-${cat.id}`}
                className="vw-settings-tab"
                onClick={() => setCategory(cat.id)}
              >
                <span className="vw-control-label">{cat.label}</span>
              </button>
            ))}
          </div>

          <div
            className="vw-settings-body"
            role="tabpanel"
            id={`settings-panel-${category}`}
            aria-labelledby={`settings-tab-${category}`}
          >
            {category === 'content' && (
              <div className="vw-settings-sec">
                <div className="vw-settings-row">
                  <div className="vw-settings-meta">
                    <span className="vw-settings-label">実行ランタイム</span>
                    <span className="vw-settings-desc">{runtimeLabel}</span>
                  </div>
                </div>

                <div className="vw-settings-row">
                  <label className="vw-settings-label" htmlFor="vw-set-editor-cmd">
                    外部エディターコマンド
                  </label>
                  <p className="vw-settings-desc">
                    空欄のときは OS の既定 Markdown アプリで <code>_note.md</code> /{' '}
                    <code>_quotation.md</code> を開きます。
                  </p>
                  <div className="vw-settings-inline">
                    <div className="vw-text-input-frame">
                      <input
                        id="vw-set-editor-cmd"
                        type="text"
                        className="vw-inline-input"
                        placeholder="OS 既定アプリ（例: mm_editor）"
                        value={editorCmd}
                        onChange={(e) => {
                          editorInputVersionRef.current += 1;
                          setEditorCmd(e.target.value);
                        }}
                        onKeyDown={handleEditorCmdKeyDown}
                        onCompositionStart={() => {
                          editorCompositionRef.current = true;
                        }}
                        onCompositionEnd={() => {
                          editorCompositionRef.current = false;
                        }}
                        onBlur={() => {
                          editorInputVersionRef.current += 1;
                          editorCompositionRef.current = false;
                          void handleSaveEditorCmd();
                        }}
                      />
                    </div>
                    <button
                      type="button"
                      className="vw-btn"
                      onClick={() => void handleSaveEditorCmd()}
                    >
                      <span className="vw-control-label">保存</span>
                    </button>
                  </div>
                </div>

                <div className="vw-settings-row">
                  <span className="vw-settings-label" id="vw-set-autoread-label">
                    自動既読
                  </span>
                  <label className="vw-settings-check" htmlFor="vw-set-autoread">
                    <input
                      id="vw-set-autoread"
                      type="checkbox"
                      checked={settings.autoMarkRead}
                      onChange={(e) => void handleToggleAutoMarkRead(e.target.checked)}
                      aria-labelledby="vw-set-autoread-label vw-set-autoread-text"
                    />
                    <span id="vw-set-autoread-text">自動で既読にする</span>
                  </label>
                  <div className="vw-settings-inline">
                    <label className="vw-settings-label" htmlFor="vw-set-autoread-delay">
                      滞在時間（秒）
                    </label>
                    <input
                      id="vw-set-autoread-delay"
                      type="number"
                      min={1}
                      max={60}
                      className="vw-inline-input vw-input-num"
                      value={autoReadDelayDraft}
                      disabled={!settings.autoMarkRead}
                      onChange={(e) => {
                        autoReadDelayDraftRef.current = e.target.value;
                        setAutoReadDelayDraft(e.target.value);
                      }}
                      onKeyDown={(e) => {
                        if (
                          e.nativeEvent.isComposing ||
                          e.nativeEvent.keyCode === 229 ||
                          autoReadDelayCompositionRef.current
                        )
                          return;
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          void handleSaveAutoReadDelay();
                        }
                      }}
                      onCompositionStart={() => {
                        autoReadDelayCompositionRef.current = true;
                      }}
                      onCompositionEnd={() => {
                        autoReadDelayCompositionRef.current = false;
                      }}
                      onBlur={() => {
                        autoReadDelayCompositionRef.current = false;
                        void handleSaveAutoReadDelay();
                      }}
                    />
                    <button
                      type="button"
                      className="vw-btn"
                      disabled={!settings.autoMarkRead}
                      onClick={() => void handleSaveAutoReadDelay()}
                    >
                      <span className="vw-control-label">保存</span>
                    </button>
                  </div>
                  <label className="vw-settings-check" htmlFor="vw-set-autoread-scrollend">
                    <input
                      id="vw-set-autoread-scrollend"
                      type="checkbox"
                      checked={settings.autoMarkReadOnScrollEnd}
                      disabled={!settings.autoMarkRead}
                      onChange={(e) => void handleToggleAutoReadScrollEnd(e.target.checked)}
                    />
                    <span id="vw-set-autoread-scrollend-text">
                      末尾までスクロールしたら既読にする
                    </span>
                  </label>
                </div>

                <div className="vw-settings-row">
                  <label className="vw-settings-label" htmlFor="vw-set-max-mb">
                    取り込みファイルサイズ警告上限（MB）
                  </label>
                  <p className="vw-settings-desc">
                    上限を超えたファイルはクラッシュを防ぎ、リンクのみ保存へ退避できます（既定 100
                    MB）。
                  </p>
                  <div className="vw-settings-inline">
                    <input
                      id="vw-set-max-mb"
                      type="number"
                      min={1}
                      max={2048}
                      className="vw-inline-input vw-input-num"
                      value={maxSizeMb}
                      onChange={(e) => setMaxSizeMb(e.target.value)}
                      onBlur={() => void handleSaveMaxSize()}
                    />
                    <button
                      type="button"
                      className="vw-btn"
                      onClick={() => void handleSaveMaxSize()}
                    >
                      <span className="vw-control-label">保存</span>
                    </button>
                  </div>
                </div>

                <div className="vw-settings-row">
                  <span className="vw-settings-label">手動取り込み</span>
                  <div className="vw-settings-inline">
                    <button
                      type="button"
                      className="vw-btn"
                      onClick={() => {
                        onClose();
                        onOpenImportDialog();
                      }}
                    >
                      <span className="vw-control-label">URL・ファイルを取り込む…</span>
                    </button>
                  </div>
                </div>
              </div>
            )}

            {category === 'raindrop' && (
              <div className="vw-settings-sec">
                <div className="vw-settings-row">
                  <span className="vw-settings-label">Raindrop.io 双方向同期</span>
                  <p className="vw-settings-desc">
                    {capabilities?.canSyncRaindrop
                      ? 'Test Token は OS Keychain に安全保管され、12 色ハイライト・引用メモ・独立メモの双方向同期に対応します（Phase 5 で認証接続）。'
                      : 'Single-HTML ランタイムでは Raindrop 直接同期は無効です。差分パッチ（.webclip-patch.json）で Desktop 版へ統合してください。'}
                  </p>
                </div>
                <div className="vw-settings-row">
                  <span className="vw-settings-label">削除保護ポリシー（ADR-03）</span>
                  <p className="vw-settings-desc">
                    Raindrop
                    側で完全削除された項目を検知しても、ローカル正本は無断削除せず「要確認」に隔離します。
                  </p>
                </div>
              </div>
            )}

            {category === 'sync_watch' && (
              <div className="vw-settings-sec">
                <div className="vw-settings-row">
                  <label className="vw-settings-label" htmlFor="vw-set-debounce">
                    外部変更検知デバウンス（ms）
                  </label>
                  <p className="vw-settings-desc">
                    外部エディターでの保存を検知するまでの待機時間です（既定 300ms）。
                  </p>
                  <div className="vw-settings-inline">
                    <input
                      id="vw-set-debounce"
                      type="number"
                      min={100}
                      max={5000}
                      step={50}
                      className="vw-inline-input vw-input-num"
                      value={debounceMs}
                      onChange={(e) => setDebounceMs(e.target.value)}
                      onBlur={() => void handleSaveDebounce()}
                    />
                    <button
                      type="button"
                      className="vw-btn"
                      onClick={() => void handleSaveDebounce()}
                    >
                      <span className="vw-control-label">保存</span>
                    </button>
                  </div>
                </div>

                <div className="vw-settings-row">
                  <span className="vw-settings-label">外部編集競合保護（ADR-09）</span>
                  <p className="vw-settings-desc">
                    未編集時は自動再読込し、Viewer 編集中に外部変更を検知した場合は警告バナーから 2
                    択で解決します。敗者側は <code>_note.conflict-&lt;timestamp&gt;.md</code>{' '}
                    へ必ず保存されます。
                  </p>
                </div>
              </div>
            )}

            {category === 'appearance' && (
              <div className="vw-settings-sec">
                <div className="vw-settings-row">
                  <span className="vw-settings-label" id="vw-set-theme-label">
                    テーマ
                  </span>
                  <div className="vw-settings-inline">
                    {/* biome-ignore lint/a11y/useSemanticElements: role=group on the existing div preserves the row layout structure (fieldset/legend would alter the grid contract) */}
                    <div className="vw-seg-group" role="group" aria-labelledby="vw-set-theme-label">
                      {(['Dark', 'Light'] as readonly ThemeMode[]).map((mode) => (
                        <button
                          key={mode}
                          type="button"
                          className="vw-seg-btn"
                          aria-pressed={settings.theme === mode}
                          onClick={() => applyInstantSettings({ theme: mode })}
                        >
                          <span className="vw-control-label">
                            {mode === 'Dark' ? 'Dark' : 'Light'}
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                <div className="vw-settings-row">
                  <span className="vw-settings-label" id="vw-set-reading-size-label">
                    読書文字サイズ
                  </span>
                  <div className="vw-settings-inline">
                    {/* biome-ignore lint/a11y/useSemanticElements: role=group on the existing div preserves the row layout structure (fieldset/legend would alter the grid contract) */}
                    <div
                      className="vw-seg-group"
                      role="group"
                      aria-labelledby="vw-set-reading-size-label"
                    >
                      {READING_SIZES.map((size) => (
                        <button
                          key={size}
                          type="button"
                          className="vw-seg-btn"
                          aria-pressed={settings.readingFontSize === size}
                          onClick={() => applyInstantSettings({ readingFontSize: size })}
                        >
                          <span className="vw-control-label">{size}px</span>
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                <div className="vw-settings-row">
                  <span className="vw-settings-label" id="vw-set-reading-font-label">
                    本文書体
                  </span>
                  <div className="vw-settings-inline">
                    {/* biome-ignore lint/a11y/useSemanticElements: role=group on the existing div preserves the row layout structure (fieldset/legend would alter the grid contract) */}
                    <div
                      className="vw-seg-group"
                      role="group"
                      aria-labelledby="vw-set-reading-font-label"
                    >
                      {(
                        [
                          ['sans', 'ゴシック'],
                          ['serif', '明朝'],
                          ['custom', 'PC のフォント…'],
                        ] as readonly (readonly [ReadingFontFamily, string])[]
                      ).map(([family, label]) => (
                        <button
                          key={family}
                          type="button"
                          className="vw-seg-btn"
                          aria-pressed={settings.readingFontFamily === family}
                          onClick={() => applyInstantSettings({ readingFontFamily: family })}
                        >
                          <span className="vw-control-label">{label}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                {customFontActive && (
                  <div className="vw-settings-row">
                    <span className="vw-settings-label" id="vw-set-custom-font-label">
                      カスタムフォント
                    </span>
                    <div className="vw-settings-inline">
                      <div className="vw-text-input-frame">
                        <input
                          type="text"
                          className="vw-inline-input"
                          aria-label="カスタムフォント名"
                          title="この PC にインストール済みのフォント名を指定します。本文だけに適用され、UI の書体は変わりません。"
                          list="vw-custom-font-list"
                          placeholder="フォント名（例: Noto Serif JP）— 本文のみに適用"
                          value={customFontDraft}
                          onChange={(e) => setCustomFontDraft(e.target.value)}
                          onKeyDown={handleCustomFontKeyDown}
                          onCompositionStart={() => {
                            customFontCompositionRef.current = true;
                          }}
                          onCompositionEnd={() => {
                            customFontCompositionRef.current = false;
                          }}
                          onBlur={() => {
                            customFontCompositionRef.current = false;
                            commitCustomFont();
                          }}
                        />
                      </div>
                      {showFontFetchButton && (
                        <button
                          type="button"
                          className="vw-btn"
                          onClick={() => void handleFetchSystemFonts()}
                        >
                          <span className="vw-control-label">PC のフォント一覧を取得</span>
                        </button>
                      )}
                      <datalist id="vw-custom-font-list">
                        {(systemFonts ?? []).map((family) => (
                          <option key={family} value={family} />
                        ))}
                      </datalist>
                    </div>
                    {fontListError && (
                      <p className="vw-settings-desc">
                        フォント一覧を取得できませんでした。フォント名を直接入力できます。
                      </p>
                    )}
                    {customFontMissing && (
                      <p className="vw-settings-font-warning" role="status">
                        このPCに見つかりません
                      </p>
                    )}
                  </div>
                )}
              </div>
            )}

            {category === 'data' && (
              <div className="vw-settings-sec">
                {capabilities?.canOpenLocalFolder === true && (
                  <>
                    <div className="vw-settings-row">
                      <span className="vw-settings-label">ローカルワークスペース</span>
                      <div className="vw-settings-inline">
                        {workspaceFolderName === null ? (
                          onOpenLocalFolder && (
                            <button
                              type="button"
                              className="vw-btn"
                              disabled={busyAction !== null}
                              onClick={() => onOpenLocalFolder()}
                            >
                              <span className="vw-control-label">ローカルフォルダを開く…</span>
                            </button>
                          )
                        ) : (
                          <>
                            <span
                              className="vw-settings-workspace-name"
                              title={workspaceFolderName}
                            >
                              {workspaceFolderName}
                            </span>
                            {onOpenLocalFolder && (
                              <button
                                type="button"
                                className="vw-btn"
                                disabled={busyAction !== null}
                                onClick={() => onOpenLocalFolder()}
                              >
                                <span className="vw-control-label">切替…</span>
                              </button>
                            )}
                            {onCloseLocalFolder && (
                              <button
                                type="button"
                                className="vw-btn"
                                disabled={busyAction !== null}
                                onClick={() => onCloseLocalFolder()}
                              >
                                <span className="vw-control-label">閉じる</span>
                              </button>
                            )}
                          </>
                        )}
                      </div>
                      {workspaceFolderName !== null && (
                        <p className="vw-settings-workspace-state" role="status">
                          ローカルフォルダーへ直接保存
                        </p>
                      )}
                    </div>

                    <hr className="vw-menu-sep" />
                  </>
                )}
                <div className="vw-settings-row">
                  <span className="vw-settings-label">キャッシュ削除</span>
                  <p className="vw-settings-desc">
                    再生成可能な一時キャッシュを削除します。正本データ（クリップ・引用・メモ）は削除されません。
                  </p>
                  <div className="vw-settings-inline">
                    <button
                      type="button"
                      className="vw-btn"
                      disabled={busyAction !== null}
                      onClick={() => void handleClearCache()}
                    >
                      <span className="vw-control-label">キャッシュを削除</span>
                    </button>
                  </div>
                </div>

                <hr className="vw-menu-sep" />

                {capabilities?.runtime === 'tauri' && onStartIndexRebuild && (
                  <>
                    <div className="vw-settings-row">
                      <span className="vw-settings-label">検索索引の再構築（index.db）</span>
                      <p className="vw-settings-desc">
                        派生検索索引（<code>index.db</code>
                        ）をバックグラウンドの 2 段階（メタデータ →
                        本文）で再構築します。処理中も一覧閲覧や編集を続けられます。
                      </p>
                      {indexRebuildStatus && (
                        <div className="vw-patch-report" role="status" aria-live="polite">
                          {indexRebuildStatus.phase === 'queued'
                            ? `検索索引の再構築を準備中…（0 / ${indexRebuildStatus.totalItems.toLocaleString('ja-JP')} 件）`
                            : indexRebuildStatus.phase === 'phase-a-meta'
                              ? `再構築中（1/2 メタデータ）: ${indexRebuildStatus.metaIndexed.toLocaleString('ja-JP')} / ${indexRebuildStatus.totalItems.toLocaleString('ja-JP')} 件`
                              : indexRebuildStatus.phase === 'phase-b-body'
                                ? `再構築中（2/2 本文索引）: ${indexRebuildStatus.bodyIndexed.toLocaleString('ja-JP')} / ${indexRebuildStatus.totalItems.toLocaleString('ja-JP')} 件`
                                : indexRebuildStatus.phase === 'failed'
                                  ? `再構築失敗: ${indexRebuildStatus.error ?? '不明なエラー'}`
                                  : indexRebuildStatus.degradedItems > 0
                                    ? `一部未反映（${indexRebuildStatus.degradedItems.toLocaleString('ja-JP')} 件）`
                                    : `同期済み（${indexRebuildStatus.totalItems.toLocaleString('ja-JP')} 件）`}
                        </div>
                      )}
                      <div className="vw-settings-inline">
                        <button
                          type="button"
                          className="vw-btn"
                          disabled={
                            busyAction !== null ||
                            indexRebuildStatus?.phase === 'queued' ||
                            indexRebuildStatus?.phase === 'phase-a-meta' ||
                            indexRebuildStatus?.phase === 'phase-b-body'
                          }
                          onClick={() => {
                            setBusyAction('rebuild');
                            setFeedback(null);
                            void onStartIndexRebuild()
                              .then((ok) => {
                                if (ok) {
                                  setFeedback('検索索引の再構築を開始しました');
                                }
                              })
                              .finally(() => setBusyAction(null));
                          }}
                        >
                          <span className="vw-control-label">
                            {indexRebuildStatus?.phase === 'failed'
                              ? '検索索引を再試行'
                              : indexRebuildStatus?.phase === 'queued' ||
                                  indexRebuildStatus?.phase === 'phase-a-meta' ||
                                  indexRebuildStatus?.phase === 'phase-b-body'
                                ? '再構築中…'
                                : '検索索引を再構築'}
                          </span>
                        </button>
                      </div>
                    </div>

                    <hr className="vw-menu-sep" />
                  </>
                )}

                <div className="vw-settings-row">
                  <span className="vw-settings-label">バックアップ書き出し（REQ-NFR-02）</span>
                  <p className="vw-settings-desc">
                    {capabilities?.runtime === 'tauri'
                      ? 'SQLite VACUUM INTO で整合性のある state.db の時点複製をワークスペースの backups/ に作成します。これは DB 単体のスナップショットであり完全バックアップではありません。完全復元には catalog.jsonl・clips/・notes/・quotes/ を併せて保存してください。'
                      : '現在の全クリップ・引用・メモ・リンクを含む JSON スナップショットを書き出します。'}
                  </p>
                  <div className="vw-settings-inline">
                    <button
                      type="button"
                      className="vw-btn vw-btn-icon"
                      disabled={busyAction !== null}
                      onClick={() => void handleBackup()}
                    >
                      <DownloadIcon size={12} />
                      <span className="vw-control-label">バックアップを書き出す</span>
                    </button>
                  </div>
                  {lastBackup && (
                    <div className="vw-patch-report" role="status" aria-live="polite">
                      最新バックアップ: <code>{lastBackup.destination}</code>（
                      {formatSizeLabel(lastBackup.sizeBytes)}）
                    </div>
                  )}
                </div>
              </div>
            )}

            {feedback && (
              <output className="vw-settings-feedback" aria-live="polite">
                {feedback}
              </output>
            )}
          </div>
        </div>
      </div>
    </dialog>
  );
}
