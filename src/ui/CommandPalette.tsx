import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from 'react';
import { normalizeSearchText } from '../core/query/search';
import type { ListEntry, ListViewMode, NavFilter, ThemeMode } from '../core/types/clip';
import { CloseIcon, SearchIcon } from './icons';

export interface PaletteCommand {
  readonly id: string;
  readonly group: '移動' | '表示' | '操作' | 'アイテム';
  readonly label: string;
  readonly shortcut?: string;
  readonly keywords?: string;
  readonly run: () => void;
}

export interface CommandPaletteProps {
  readonly open: boolean;
  readonly theme: ThemeMode;
  readonly viewMode: ListViewMode;
  readonly entries: readonly ListEntry[];
  readonly selectedId: string | null;
  readonly onClose: () => void;
  readonly onSelectNav: (nav: NavFilter) => void;
  readonly onToggleTheme: () => void;
  readonly onCycleLeftStage: () => void;
  readonly onSetViewMode: (mode: ListViewMode) => void;
  readonly onClearFilters: () => void;
  readonly onSelectItem: (id: string) => void;
  readonly onToggleFavSelected: () => void;
  readonly onToggleReadSelected: () => void;
  readonly onTrashSelected: () => void;
  readonly onOpenPatchDialog: () => void;
  readonly onOpenSettings: () => void;
  readonly onOpenImportDialog: () => void;
  readonly onOpenInfoTagFocus: () => void;
  readonly onFocusSearch: () => void;
}

/**
 * Command Palette (`⌘K` / `Ctrl+K` / `?`, REQ-MGMT-04, DS-9):
 * unified entry for navigation, view/theme toggles, shortcut discovery, and item jump.
 */
export function CommandPalette({
  open,
  theme,
  viewMode,
  entries,
  selectedId,
  onClose,
  onSelectNav,
  onToggleTheme,
  onCycleLeftStage,
  onSetViewMode,
  onClearFilters,
  onSelectItem,
  onToggleFavSelected,
  onToggleReadSelected,
  onTrashSelected,
  onOpenPatchDialog,
  onOpenSettings,
  onOpenImportDialog,
  onOpenInfoTagFocus,
  onFocusSearch,
}: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setQuery('');
      setActiveIndex(0);
      window.setTimeout(() => inputRef.current?.focus(), 0);
    }
  }, [open]);

  const allCommands = useMemo<readonly PaletteCommand[]>(() => {
    const base: PaletteCommand[] = [
      {
        id: 'nav-all',
        group: '移動',
        label: 'すべてを表示',
        shortcut: 'g a',
        keywords: 'all ライブラリ',
        run: () => onSelectNav('all'),
      },
      {
        id: 'nav-unread',
        group: '移動',
        label: '未読へ移動',
        shortcut: 'g u',
        keywords: 'unread',
        run: () => onSelectNav('unread'),
      },
      {
        id: 'nav-fav',
        group: '移動',
        label: 'お気に入りへ移動',
        shortcut: 'g s',
        keywords: 'favorite star',
        run: () => onSelectNav('fav'),
      },
      {
        id: 'nav-noted',
        group: '移動',
        label: 'メモ付きへ移動',
        shortcut: 'g n',
        keywords: 'note memo',
        run: () => onSelectNav('noted'),
      },
      {
        id: 'nav-trash',
        group: '移動',
        label: 'ゴミ箱を開く',
        shortcut: 'g t',
        keywords: 'trash 削除',
        run: () => onSelectNav('trash'),
      },
      {
        id: 'view-theme',
        group: '表示',
        label: theme === 'Dark' ? 'Light モードへ切替' : 'Dark モードへ切替',
        keywords: 'theme dark light',
        run: onToggleTheme,
      },
      {
        id: 'view-stage',
        group: '表示',
        label: 'ペイン構成を切替（3ペイン / 2ペイン / 全画面）',
        shortcut: '⌘\\',
        keywords: 'pane fullscreen layout',
        run: onCycleLeftStage,
      },
      {
        id: 'view-mode',
        group: '表示',
        label: viewMode === 'list' ? '一覧をカード表示へ切替' : '一覧をリスト表示へ切替',
        keywords: 'list card grid',
        run: () => onSetViewMode(viewMode === 'list' ? 'card' : 'list'),
      },
      {
        id: 'act-import',
        group: '操作',
        label: 'クリップを取り込む（URL / ファイル）',
        keywords: 'import add url file drop 取り込み',
        run: onOpenImportDialog,
      },
      {
        id: 'act-settings',
        group: '操作',
        label: '設定を開く',
        shortcut: '⌘,',
        keywords: 'settings preferences config theme font backup 設定',
        run: onOpenSettings,
      },
      {
        id: 'act-search',
        group: '操作',
        label: '検索欄へフォーカス',
        shortcut: '/',
        keywords: 'search find',
        run: onFocusSearch,
      },
      {
        id: 'act-patch',
        group: '操作',
        label: '差分パッチを書き出す・取り込む (.webclip-patch.json)',
        keywords: 'patch export import merge single-html 差分',
        run: onOpenPatchDialog,
      },
      {
        id: 'act-clear',
        group: '操作',
        label: 'すべての絞り込み・検索条件を解除',
        keywords: 'clear reset filter',
        run: onClearFilters,
      },
      ...(selectedId
        ? [
            {
              id: 'act-tag',
              group: '操作' as const,
              label: '選択中の記事にタグを追加（情報タブ）',
              shortcut: 't',
              keywords: 'tag info label タグ 情報',
              run: onOpenInfoTagFocus,
            },
            {
              id: 'act-read',
              group: '操作' as const,
              label: '選択中の記事を既読／未読切替',
              shortcut: 'e',
              keywords: 'read unread check',
              run: onToggleReadSelected,
            },
            {
              id: 'act-fav',
              group: '操作' as const,
              label: '選択中の記事をお気に入り切替',
              shortcut: 'f',
              keywords: 'fav star',
              run: onToggleFavSelected,
            },
            {
              id: 'act-trash',
              group: '操作' as const,
              label: '選択中の記事をゴミ箱へ移動',
              shortcut: '#',
              keywords: 'trash delete 削除',
              run: onTrashSelected,
            },
          ]
        : []),
    ];

    const itemCmds: PaletteCommand[] = entries.slice(0, 12).map((entry) => ({
      id: `item-${entry.item.id}`,
      group: 'アイテム',
      label: entry.item.title,
      keywords: `${entry.item.host} ${entry.item.tags.join(' ')}`,
      run: () => onSelectItem(entry.item.id),
    }));

    return [...base, ...itemCmds];
  }, [
    entries,
    onClearFilters,
    onCycleLeftStage,
    onFocusSearch,
    onOpenImportDialog,
    onOpenInfoTagFocus,
    onOpenPatchDialog,
    onOpenSettings,
    onSelectItem,
    onSelectNav,
    onSetViewMode,
    onToggleFavSelected,
    onToggleReadSelected,
    onToggleTheme,
    onTrashSelected,
    selectedId,
    theme,
    viewMode,
  ]);

  const filtered = useMemo(() => {
    const norm = normalizeSearchText(query.trim());
    if (!norm) return allCommands;
    return allCommands.filter((cmd) =>
      normalizeSearchText(`${cmd.group} ${cmd.label} ${cmd.keywords ?? ''}`).includes(norm),
    );
  }, [allCommands, query]);

  if (!open) return null;

  const execute = (cmd: PaletteCommand) => {
    onClose();
    cmd.run();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((prev) => (filtered.length > 0 ? (prev + 1) % filtered.length : 0));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((prev) =>
        filtered.length > 0 ? (prev - 1 + filtered.length) % filtered.length : 0,
      );
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const target = filtered[activeIndex];
      if (target) execute(target);
    }
  };

  return (
    <div className="vw-scrim">
      <button
        type="button"
        className="vw-scrim-backdrop"
        aria-label="コマンドパレットを閉じる"
        tabIndex={-1}
        onClick={onClose}
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-label="コマンドパレット"
        className="vw-palette"
        onKeyDown={onKeyDown}
      >
        <div className="vw-palette-head">
          <SearchIcon size={14} />
          <input
            ref={inputRef}
            className="vw-palette-input"
            type="text"
            value={query}
            placeholder="コマンドや記事を検索…"
            aria-label="コマンドを検索"
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(0);
            }}
          />
          <button
            type="button"
            className="vw-ib"
            aria-label="コマンドパレットを閉じる"
            onClick={onClose}
          >
            <CloseIcon size={12} />
          </button>
        </div>

        <div className="vw-palette-list" role="listbox" aria-label="コマンド候補">
          {filtered.length === 0 ? (
            <div className="vw-palette-empty">一致するコマンドがありません</div>
          ) : (
            filtered.map((cmd, idx) => (
              <button
                key={cmd.id}
                type="button"
                role="option"
                aria-selected={idx === activeIndex}
                className="vw-palette-item"
                onMouseEnter={() => setActiveIndex(idx)}
                onClick={() => execute(cmd)}
              >
                <span className="vw-palette-group">{cmd.group}</span>
                <span className="vw-palette-label">{cmd.label}</span>
                {cmd.shortcut && <kbd className="vw-kbd">{cmd.shortcut}</kbd>}
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
