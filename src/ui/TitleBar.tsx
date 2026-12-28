import { memo } from 'react';
import type { ThemeMode } from '../core/types/clip';
import type { LeftStage } from '../state/useViewerController';
import { MoonIcon, PanelLeftIcon, SettingsIcon, SunIcon, SyncIcon, TerminalIcon } from './icons';

export interface TitleBarProps {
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
