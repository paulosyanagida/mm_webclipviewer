import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ThemeMode } from '../core/types/clip';
import type { LeftStage } from '../state/useViewerController';
import { MoonIcon, PanelLeftIcon, SettingsIcon, SunIcon, SyncIcon, TerminalIcon } from './icons';

export interface TitleBarProps {
  readonly isPortable: boolean;
  /** REQ-DUAL-03c: connected workspace folder name (`singlehtml-fs`), null in Portable/Desktop. */
  readonly workspaceFolderName?: string | null;
  /** REQ-DUAL-03c: whether this environment may open a local folder (Chromium FS Access). */
  readonly canOpenLocalFolder?: boolean;
  readonly onOpenLocalFolder?: () => void;
  readonly onCloseLocalFolder?: () => void;
  readonly leftStage: LeftStage;
  readonly navDrawerOpen: boolean;
  readonly isCompactViewport: boolean;
  readonly theme: ThemeMode;
  readonly onToggleLeft: () => void;
  readonly onOpenPalette: () => void;
  readonly onToggleTheme: () => void;
  readonly onOpenPatchDialog: () => void;
  readonly onOpenSettings: () => void;
}

/**
 * Shared 36px application header (REQ-SHELL-03):
 * - Neutral `surface/raised` + `1px border/subtle`, zero app title text.
 * - Left: `[panel-left]` 2-stage toggle (Wide 2->1->0->2, Medium/Narrow drawer toggle).
 * - Right: `[terminal]` (⌘K), `[sync]` (差分パッチ書出／取込・同期センター入口), `[sun/moon]` (hidden <=599px), `[gear]` (⌘,).
 */
function TitleBarImpl({
  isPortable,
  workspaceFolderName = null,
  canOpenLocalFolder = false,
  onOpenLocalFolder,
  onCloseLocalFolder,
  leftStage,
  navDrawerOpen,
  isCompactViewport,
  theme,
  onToggleLeft,
  onOpenPalette,
  onToggleTheme,
  onOpenPatchDialog,
  onOpenSettings,
}: TitleBarProps) {
  const leftToggleLabel = isCompactViewport
    ? navDrawerOpen
      ? 'ナビゲーションを閉じる'
      : 'ナビゲーションを開く'
    : leftStage === 2
      ? '左ナビを隠す'
      : leftStage === 1
        ? '全画面で表示'
        : '3ペインに戻す';

  const leftPressed = isCompactViewport ? navDrawerOpen : leftStage > 0;
  const themeLabel = theme === 'Dark' ? 'Light モードへ切替' : 'Dark モードへ切替';

  // ADR-12: the Portable chip replaces the old persistent banner — the popover
  // explains the persistence boundary on demand instead of consuming a permanent row.
  const [chipOpen, setChipOpen] = useState(false);
  const [popShift, setPopShift] = useState(0);
  const chipAnchorRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!chipOpen) {
      setPopShift(0);
      return;
    }
    const pop = chipAnchorRef.current?.querySelector<HTMLElement>('.vw-portable-pop');
    if (!pop) return;
    const r = pop.getBoundingClientRect();
    const vw = window.innerWidth;
    if (r.right > vw - 8) {
      setPopShift(vw - 8 - r.right);
    } else if (r.left < 8) {
      setPopShift(8 - r.left);
    }
  }, [chipOpen]);

  useEffect(() => {
    if (!chipOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (chipAnchorRef.current && !chipAnchorRef.current.contains(e.target as Node)) {
        setChipOpen(false);
      }
    };
    // Capture-phase Escape: the popover consumes the key before the app-wide bubble
    // handler can see it, so closing the persistence popover never clears bulk selection.
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      setChipOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [chipOpen]);

  return (
    <header className="vw-titlebar">
      <button
        type="button"
        className="vw-ib"
        aria-pressed={leftPressed}
        aria-label={leftToggleLabel}
        title={leftToggleLabel}
        onClick={onToggleLeft}
      >
        <PanelLeftIcon />
      </button>

      {(isPortable || workspaceFolderName !== null) && (
        <div className="vw-menu-anchor" ref={chipAnchorRef}>
          <button
            type="button"
            className="vw-portable-chip"
            aria-haspopup="dialog"
            aria-expanded={chipOpen}
            aria-label={
              workspaceFolderName !== null
                ? `接続中のフォルダー ${workspaceFolderName}`
                : 'Portable mode の保存範囲'
            }
            title={
              workspaceFolderName !== null
                ? `接続中のフォルダー ${workspaceFolderName}`
                : 'Portable mode の保存範囲'
            }
            onClick={() => setChipOpen((v) => !v)}
          >
            <span className="vw-control-label">{workspaceFolderName ?? 'Portable'}</span>
          </button>
          {chipOpen && workspaceFolderName === null && (
            <div
              className="vw-portable-pop"
              role="dialog"
              aria-label="Portable mode の保存範囲"
              style={popShift !== 0 ? { transform: `translateX(${popShift}px)` } : undefined}
            >
              <p>
                閲覧・検索と仮注記（タグ・お気に入り・既読・12
                色マーカー・引用内メモ・独立メモ）が利用できます。差分パッチ（.webclip-patch.json）に含まれるのは、既存アイテムへの注記と状態変更（コレクション移動・ゴミ箱移動など）だけです。このセッションで取り込んだアイテムと、そのアイテムへの注記は含まれません。
              </p>
              <p>
                新規取り込み・URL/本文編集・構造変更（コレクション作成・バンドル作成・子ページ並べ替え・リンク変更・完全削除）はこのセッション限定で永続化されません。
              </p>
              {canOpenLocalFolder && onOpenLocalFolder && (
                <div className="vw-portable-pop-actions">
                  <button
                    type="button"
                    className="vw-btn"
                    onClick={() => {
                      setChipOpen(false);
                      onOpenLocalFolder();
                    }}
                  >
                    <span className="vw-control-label">ローカルフォルダを開く…</span>
                  </button>
                </div>
              )}
            </div>
          )}
          {chipOpen && workspaceFolderName !== null && (
            <div
              className="vw-portable-pop"
              role="dialog"
              aria-label="接続中のワークスペースフォルダー"
              style={popShift !== 0 ? { transform: `translateX(${popShift}px)` } : undefined}
            >
              <p>読取専用（書込み・取込は 3.2B で有効化）</p>
              <div className="vw-portable-pop-actions">
                {onOpenLocalFolder && (
                  <button
                    type="button"
                    className="vw-btn"
                    onClick={() => {
                      setChipOpen(false);
                      onOpenLocalFolder();
                    }}
                  >
                    <span className="vw-control-label">別フォルダを開く…</span>
                  </button>
                )}
                {onCloseLocalFolder && (
                  <button
                    type="button"
                    className="vw-btn"
                    onClick={() => {
                      setChipOpen(false);
                      onCloseLocalFolder();
                    }}
                  >
                    <span className="vw-control-label">フォルダを閉じて Portable に戻る</span>
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      <span className="vw-spacer" />

      <button
        type="button"
        className="vw-ib"
        aria-label="コマンドパレットを開く"
        title="コマンドパレット（⌘K / ?）"
        onClick={onOpenPalette}
      >
        <TerminalIcon />
      </button>

      <button
        type="button"
        className="vw-ib"
        aria-label="差分パッチ書き出し・取り込み"
        title="差分パッチ（.webclip-patch.json 書き出し・取り込み）"
        onClick={onOpenPatchDialog}
      >
        <SyncIcon />
      </button>

      <button
        type="button"
        className="vw-ib vw-hide-compact"
        aria-label={themeLabel}
        title={themeLabel}
        onClick={onToggleTheme}
      >
        {theme === 'Dark' ? <SunIcon /> : <MoonIcon />}
      </button>

      <button
        type="button"
        className="vw-ib"
        aria-label="設定"
        title="設定（⌘,）"
        onClick={onOpenSettings}
      >
        <SettingsIcon />
      </button>
    </header>
  );
}

export const TitleBar = memo(TitleBarImpl);
