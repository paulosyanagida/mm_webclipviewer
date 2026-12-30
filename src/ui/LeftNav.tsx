import { Fragment, memo, useEffect, useRef, useState } from 'react';
import {
  type CollectionNode,
  MARKER_COLORS,
  type MarkerColor,
  type NavCounts,
  type NavFilter,
} from '../core/types/clip';
import {
  ChevronDownIcon,
  ChevronRightIcon,
  EyeIcon,
  FolderIcon,
  FolderOpenIcon,
  LayersIcon,
  NoteIcon,
  PlusIcon,
  StarIcon,
  TagIcon,
  TrashIcon,
} from './icons';
import { PortableNote } from './PortableNote';

export const COLOR_LABELS: Readonly<Record<MarkerColor, string>> = {
  yellow: '黄',
  orange: '橙',
  red: '赤',
  pink: '桃',
  purple: '紫',
  indigo: '藍',
  blue: '青',
  cyan: '水',
  teal: '青緑',
  green: '緑',
  brown: '茶',
  gray: '灰',
};

const PRIMARY_COLORS = new Set<MarkerColor>(['yellow', 'teal', 'purple', 'blue']);

export interface LeftNavProps {
  readonly nav: NavFilter;
  readonly collections: readonly CollectionNode[];
  readonly knownTags: readonly string[];
  readonly navCounts: NavCounts | null;
  readonly onSelectNav: (nav: NavFilter) => void;
  readonly onCreateCollection?: (name: string) => Promise<boolean>;
  readonly isDrawer?: boolean;
  readonly isPortable?: boolean;
}

/**
 * Left Navigation Sidebar (REQ-NAV-01..05, DS-6):
 * - 28px row height (`--size-row-nav`), no redundant top "表示" heading.
 * - Basic 4 filters -> collapsible Collections tree (independent folder chevron + 0.5px .indent-guides + inline `+`)
 *   -> collapsible Tags -> collapsible 12-color Raindrop section -> footer-pinned Trash.
 */
function LeftNavImpl({
  nav,
  collections,
  knownTags,
  navCounts,
  onSelectNav,
  onCreateCollection,
  isDrawer = false,
  isPortable = false,
}: LeftNavProps) {
  const [colsOpen, setColsOpen] = useState(true);
  const [tagsOpen, setTagsOpen] = useState(true);
  const [colorsOpen, setColorsOpen] = useState(true);
  const [showAllColors, setShowAllColors] = useState(false);
  const [collapsedFolders, setCollapsedFolders] = useState<Readonly<Record<string, boolean>>>({});
  const [creatingCol, setCreatingCol] = useState(false);
  const [newColName, setNewColName] = useState('');
  const newColInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (creatingCol) {
      window.setTimeout(() => newColInputRef.current?.focus(), 0);
    }
  }, [creatingCol]);

  const toggleFolder = (colId: string) => {
    setCollapsedFolders((prev) => ({ ...prev, [colId]: !prev[colId] }));
  };

  const commitCreateCollection = async () => {
    const trimmed = newColName.trim();
    if (!trimmed || !onCreateCollection) {
      setCreatingCol(false);
      setNewColName('');
      return;
    }
    // REQ-KBD-03: keep the draft name when creation fails so the input is not lost.
    const saved = await onCreateCollection(trimmed);
    if (saved) {
      setCreatingCol(false);
      setNewColName('');
    }
  };

  const visibleColors = showAllColors
    ? MARKER_COLORS
    : MARKER_COLORS.filter(
        (color) =>
          PRIMARY_COLORS.has(color) ||
          (navCounts?.colors[color] ?? 0) > 0 ||
          nav === `color-${color}`,
      );

  const renderCollectionTree = (nodes: readonly CollectionNode[], depth = 0) =>
    nodes.map((col) => {
      const hasChildren = col.children.length > 0;
      const isExpanded = !collapsedFolders[col.id];
      const count = navCounts?.collections[col.id] ?? 0;

      return (
        <Fragment key={col.id}>
          <div className={`vw-nav-tree-row${depth > 0 ? ' is-child' : ''}`}>
            {hasChildren && (
              <button
                type="button"
                className="vw-nav-chevron"
                aria-expanded={isExpanded}
                aria-label={`${col.name}を${isExpanded ? '折りたたむ' : '展開'}`}
                onClick={() => toggleFolder(col.id)}
              >
                {isExpanded ? <ChevronDownIcon size={11} /> : <ChevronRightIcon size={11} />}
              </button>
            )}
            <button
              type="button"
              className={`vw-nav-item${hasChildren ? ' has-chevron' : ''}`}
              aria-current={nav === `col-${col.id}` ? 'true' : undefined}
              onClick={() => onSelectNav(`col-${col.id}`)}
            >
              <span className="vw-nav-ico">
                {hasChildren && isExpanded ? (
                  <FolderOpenIcon size={13} />
                ) : (
                  <FolderIcon size={13} />
                )}
              </span>
              <span className="vw-nav-label vw-control-label">{col.name}</span>
              {count > 0 && <span className="vw-count">{count}</span>}
            </button>
          </div>
          {hasChildren && isExpanded && (
            <div className="vw-indent-guides">{renderCollectionTree(col.children, depth + 1)}</div>
          )}
        </Fragment>
      );
    });

  const trashCount = navCounts?.trash ?? 0;

  return (
    <nav className={`vw-pane vw-nav${isDrawer ? ' is-drawer' : ''}`} aria-label="ライブラリ">
      <div className="vw-scroll vw-nav-body">
        <div className="vw-nav-sec">
          {(
            [
              ['all', 'すべて', navCounts?.all ?? 0, <LayersIcon key="i" size={13} />],
              ['unread', '未読', navCounts?.unread ?? 0, <EyeIcon key="i" size={13} />],
              ['fav', 'お気に入り', navCounts?.fav ?? 0, <StarIcon key="i" size={13} />],
              ['noted', 'メモ付き', navCounts?.noted ?? 0, <NoteIcon key="i" size={13} />],
            ] as const
          ).map(([id, label, count, icon]) => (
            <button
              key={id}
              type="button"
              className="vw-nav-item"
              aria-current={nav === id ? 'true' : undefined}
              onClick={() => onSelectNav(id)}
            >
              <span className="vw-nav-ico">{icon}</span>
              <span className="vw-nav-label vw-control-label">{label}</span>
              {count > 0 && <span className="vw-count">{count}</span>}
            </button>
          ))}
        </div>

        <div className="vw-nav-sec">
          <div className="vw-nav-heading-row">
            <button
              type="button"
              className="vw-nav-heading"
              aria-expanded={colsOpen}
              onClick={() => setColsOpen((v) => !v)}
            >
              {colsOpen ? <ChevronDownIcon size={11} /> : <ChevronRightIcon size={11} />}
              <span className="vw-control-label">コレクション</span>
            </button>
            {onCreateCollection && (
              <button
                type="button"
                className="vw-nav-add-btn"
                aria-label="コレクションを追加"
                title="コレクションを追加"
                onClick={() => {
                  setColsOpen(true);
                  setCreatingCol((v) => !v);
                }}
              >
                <PlusIcon size={11} />
              </button>
            )}
          </div>
          {creatingCol && (
            <div className="vw-nav-create-form">
              {isPortable && (
                <PortableNote label="Portable mode のコレクション作成について">
                  Portable mode のコレクション作成はセッション限定です。
                </PortableNote>
              )}
              <input
                ref={newColInputRef}
                type="text"
                className="vw-inline-input"
                aria-label="新しいコレクション名"
                placeholder="コレクション名…"
                value={newColName}
                onChange={(e) => setNewColName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void commitCreateCollection();
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    setCreatingCol(false);
                    setNewColName('');
                  }
                }}
                onBlur={() => {
                  if (!newColName.trim()) setCreatingCol(false);
                }}
              />
            </div>
          )}
          {colsOpen && renderCollectionTree(collections)}
        </div>

        <div className="vw-nav-sec">
          <button
            type="button"
            className="vw-nav-heading"
            aria-expanded={tagsOpen}
            onClick={() => setTagsOpen((v) => !v)}
          >
            {tagsOpen ? <ChevronDownIcon size={11} /> : <ChevronRightIcon size={11} />}
            <span className="vw-control-label">タグ</span>
          </button>
          {tagsOpen &&
            knownTags.map((tag) => {
              const cnt = navCounts?.tags[tag] ?? 0;
              return (
                <button
                  key={tag}
                  type="button"
                  className="vw-nav-item"
                  aria-current={nav === `tag-${tag}` ? 'true' : undefined}
                  onClick={() => onSelectNav(`tag-${tag}`)}
                >
                  <span className="vw-nav-ico">
                    <TagIcon size={12} />
                  </span>
                  <span className="vw-nav-label vw-control-label">{tag}</span>
                  {cnt > 0 && <span className="vw-count">{cnt}</span>}
                </button>
              );
            })}
        </div>

        <div className="vw-nav-sec">
          <button
            type="button"
            className="vw-nav-heading"
            aria-expanded={colorsOpen}
            onClick={() => setColorsOpen((v) => !v)}
          >
            {colorsOpen ? <ChevronDownIcon size={11} /> : <ChevronRightIcon size={11} />}
            <span className="vw-control-label">色</span>
          </button>
          {colorsOpen && (
            <>
              {visibleColors.map((color) => {
                const cnt = navCounts?.colors[color] ?? 0;
                return (
                  <button
                    key={color}
                    type="button"
                    className="vw-nav-item"
                    aria-current={nav === `color-${color}` ? 'true' : undefined}
                    onClick={() => onSelectNav(`color-${color}`)}
                  >
                    <span className={`vw-swatch sw-${color}`} aria-hidden="true" />
                    <span className="vw-nav-label vw-control-label">{COLOR_LABELS[color]}</span>
                    {cnt > 0 && <span className="vw-count">{cnt}</span>}
                  </button>
                );
              })}
              <button
                type="button"
                className="vw-nav-more"
                onClick={() => setShowAllColors((v) => !v)}
              >
                {showAllColors ? '主要色のみ表示' : '全12色を表示'}
              </button>
            </>
          )}
        </div>
      </div>

      <div className="vw-nav-footer">
        <button
          type="button"
          className="vw-nav-item"
          aria-current={nav === 'trash' ? 'true' : undefined}
          onClick={() => onSelectNav('trash')}
        >
          <span className="vw-nav-ico">
            <TrashIcon size={13} />
          </span>
          <span className="vw-nav-label vw-control-label">ゴミ箱</span>
          {trashCount > 0 && <span className="vw-count">{trashCount}</span>}
        </button>
      </div>
    </nav>
  );
}

export const LeftNav = memo(LeftNavImpl);
