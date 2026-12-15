import { useVirtualizer } from '@tanstack/react-virtual';
import { type KeyboardEvent, type RefObject, useEffect, useMemo, useRef, useState } from 'react';
import {
  type ClipFormat,
  type ListEntry,
  type ListViewMode,
  MARKER_COLORS,
  type MarkerColor,
  type NavFilter,
  type ParsedSearchQuery,
  type SortOption,
} from '../core/types/clip';
import {
  CheckIcon,
  CloseIcon,
  FilterIcon,
  GridIcon,
  ListIcon,
  NoteIcon,
  PaletteIcon,
  SearchIcon,
  SortIcon,
  TagIcon,
} from './icons';
import { COLOR_LABELS } from './LeftNav';

export const FORMAT_LABELS: Readonly<Record<ClipFormat, string>> = {
  html: 'HTML',
  pdf: 'PDF',
  image: '画像',
  video: '動画',
  epub: 'EPUB',
  bundle: 'バンドル',
};

const ALL_FORMATS: readonly ClipFormat[] = ['html', 'pdf', 'image', 'video', 'epub', 'bundle'];

const SORT_OPTIONS: readonly (readonly [SortOption, string])[] = [
  ['saved-desc', '保存日（新しい順）'],
  ['saved-asc', '保存日（古い順）'],
  ['title-asc', 'タイトル A→Z'],
  ['title-desc', 'タイトル Z→A'],
];

type OpenMenu = 'sort' | 'format' | 'tag' | 'color' | null;

export interface ListPaneProps {
  readonly nav: NavFilter;
  readonly totalActiveCount: number;
  readonly entries: readonly ListEntry[];
  readonly selectedId: string | null;
  readonly isLoading: boolean;
  readonly errorMessage: string | null;
  readonly searchInput: string;
  readonly parsedSearch: ParsedSearchQuery;
  readonly sort: SortOption;
  readonly viewMode: ListViewMode;
  readonly filterFormats: readonly ClipFormat[];
  readonly filterTags: readonly string[];
  readonly filterColors: readonly MarkerColor[];
  readonly knownTags: readonly string[];
  readonly searchInputRef: RefObject<HTMLInputElement | null>;
  readonly onSearchInput: (value: string, isComposing: boolean) => void;
  readonly onCommitSearch: (value: string) => void;
  readonly onRemoveSearchChip: (chipToken: string) => void;
  readonly onClearSearch: () => void;
  readonly onClearAllFilters: () => void;
  readonly onSetSort: (sort: SortOption) => void;
  readonly onSetViewMode: (mode: ListViewMode) => void;
  readonly onToggleFormat: (fmt: ClipFormat) => void;
  readonly onClearFormats: () => void;
  readonly onToggleTag: (tag: string) => void;
  readonly onClearTags: () => void;
  readonly onToggleColor: (color: MarkerColor) => void;
  readonly onClearColors: () => void;
  readonly onSelectItem: (id: string) => void;
  readonly onSelectRelative: (delta: -1 | 1) => void;
  readonly onRetry: () => void;
}

/**
 * Virtualized List / Card Pane (REQ-LIST-01..06, DS-10, DS-12):
 * - IME-protected search bar + removable operator chips & unknown warnings.
 * - 3MEMO monochrome icon toolbar in exact order: [sort][filter 形式][tag タグ][palette 色] + [list/card].
 * - `@tanstack/react-virtual` handles 30,000 items with <100 mounted DOM nodes.
 */
export function ListPane({
  nav,
  totalActiveCount,
  entries,
  selectedId,
  isLoading,
  errorMessage,
  searchInput,
  parsedSearch,
  sort,
  viewMode,
  filterFormats,
  filterTags,
  filterColors,
  knownTags,
  searchInputRef,
  onSearchInput,
  onCommitSearch,
  onRemoveSearchChip,
  onClearSearch,
  onClearAllFilters,
  onSetSort,
  onSetViewMode,
  onToggleFormat,
  onClearFormats,
  onToggleTag,
  onClearTags,
  onToggleColor,
  onClearColors,
  onSelectItem,
  onSelectRelative,
  onRetry,
}: ListPaneProps) {
  const [openMenu, setOpenMenu] = useState<OpenMenu>(null);
  const isComposingRef = useRef(false);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const scrollParentRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!openMenu) return;
    const onDocPointerDown = (e: MouseEvent) => {
      if (toolbarRef.current && !toolbarRef.current.contains(e.target as Node)) {
        setOpenMenu(null);
      }
    };
    const onDocKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') setOpenMenu(null);
    };
    document.addEventListener('mousedown', onDocPointerDown);
    document.addEventListener('keydown', onDocKeyDown);
    return () => {
      document.removeEventListener('mousedown', onDocPointerDown);
      document.removeEventListener('keydown', onDocKeyDown);
    };
  }, [openMenu]);

  const parsedChips = useMemo(
    () => [
      ...parsedSearch.types.map((t) => `type:${t}`),
      ...parsedSearch.cols.map((c) => `col:${c}`),
      ...parsedSearch.tags.map((t) => `tag:${t}`),
      ...parsedSearch.flags.map((fl) => `is:${fl}`),
      ...(parsedSearch.savedDays !== null ? [`saved:${parsedSearch.savedDays}d`] : []),
    ],
    [parsedSearch],
  );

  const hasActiveFilter =
    searchInput.trim().length > 0 ||
    filterFormats.length > 0 ||
    filterTags.length > 0 ||
    filterColors.length > 0 ||
    nav !== 'all';

  const cardCols = viewMode === 'card' ? 2 : 1;
  const virtualCount = viewMode === 'card' ? Math.ceil(entries.length / cardCols) : entries.length;

  const virtualizer = useVirtualizer({
    count: virtualCount,
    getScrollElement: () => scrollParentRef.current,
    estimateSize: () => (viewMode === 'card' ? 168 : 76),
    overscan: 6,
    initialRect: { width: 360, height: 720 },
    observeElementRect: (instance, cb) => {
      const el = instance.scrollElement;
      if (!el) return;
      const emit = () => {
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) {
          cb({ width: 360, height: 720 });
        } else {
          cb({ width: rect.width, height: rect.height });
        }
      };
      emit();
      if (typeof ResizeObserver === 'undefined') return;
      const ro = new ResizeObserver(emit);
      ro.observe(el);
      return () => ro.disconnect();
    },
  });

  const virtualItems = virtualizer.getVirtualItems();

  const onListboxKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      onSelectRelative(1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      onSelectRelative(-1);
    }
  };

  const renderEntryCard = (entry: ListEntry) => {
    const it = entry.item;
    const selected = selectedId === it.id;
    const auxMeta = it.pages
      ? `${it.pages}p`
      : it.duration
        ? it.duration
        : it.format === 'bundle'
          ? 'バンドル'
          : '';

    return (
      <button
        key={it.id}
        type="button"
        role="option"
        aria-selected={selected}
        className={`vw-row${viewMode === 'card' ? ' is-card' : ''}${it.unread ? '' : ' is-read'}`}
        onClick={() => onSelectItem(it.id)}
      >
        {viewMode === 'card' && (
          <div className="vw-card-thumb" aria-hidden="true">
            {it.coverUrl ? (
              <img src={it.coverUrl} alt="" loading="lazy" />
            ) : (
              <span className="vw-card-thumb-fmt">{FORMAT_LABELS[it.format]}</span>
            )}
          </div>
        )}
        <div className="vw-row-body">
          <div className="vw-row-title">{it.title}</div>
          <div className="vw-row-sub">
            <span className="vw-fmt-badge">{FORMAT_LABELS[it.format]}</span>
            {it.host && (
              <>
                <span className="vw-row-host">{it.host}</span>
                <span aria-hidden="true">·</span>
              </>
            )}
            <span>{it.saved.slice(5).replace('-', '/')}</span>
            {auxMeta && (
              <>
                <span aria-hidden="true">·</span>
                <span>{auxMeta}</span>
              </>
            )}
            <span className="vw-row-flags">
              {entry.quoteCount > 0 && (
                <span title={`引用 ${entry.quoteCount}`}>❞ {entry.quoteCount}</span>
              )}
              {entry.hasNote && (
                <span role="img" title="メモあり" aria-label="メモあり">
                  <NoteIcon size={12} />
                </span>
              )}
              {it.fav && <span title="お気に入り">★</span>}
            </span>
          </div>
          {entry.matchReason && (
            <div className="vw-row-match">
              {entry.matchReason}一致: {entry.matchSnippet}
            </div>
          )}
        </div>
      </button>
    );
  };

  return (
    <section className="vw-pane vw-list-pane" aria-label="アイテム一覧">
      <div className="vw-list-tools">
        <label
          className="vw-search-field"
          title="検索構文: type:pdf is:unread saved:7d col:開発 tag:rust"
        >
          <SearchIcon size={13} />
          <input
            ref={searchInputRef}
            className="vw-search-input"
            type="search"
            value={searchInput}
            placeholder="検索…"
            aria-label="検索"
            onCompositionStart={() => {
              isComposingRef.current = true;
            }}
            onCompositionEnd={(e) => {
              isComposingRef.current = false;
              onCommitSearch(e.currentTarget.value);
            }}
            onChange={(e) => {
              const composing =
                isComposingRef.current || Boolean((e.nativeEvent as InputEvent).isComposing);
              onSearchInput(e.target.value, composing);
            }}
          />
          {searchInput && (
            <button
              type="button"
              className="vw-search-clear"
              aria-label="検索をクリア"
              onClick={onClearSearch}
            >
              <CloseIcon size={12} />
            </button>
          )}
        </label>

        {(parsedChips.length > 0 || parsedSearch.unknown.length > 0) && (
          <div className="vw-chips">
            {parsedChips.map((tok) => (
              <span key={tok} className="vw-chip">
                <span>{tok}</span>
                <button
                  type="button"
                  className="vw-chip-x"
                  aria-label={`${tok} を解除`}
                  onClick={() => onRemoveSearchChip(tok)}
                >
                  <CloseIcon size={10} />
                </button>
              </span>
            ))}
            {parsedSearch.unknown.map((u) => (
              <span key={u} className="vw-chip is-warn" role="alert">
                <span>未対応: {u}</span>
                <button
                  type="button"
                  className="vw-chip-x"
                  aria-label={`${u} を解除`}
                  onClick={() => onRemoveSearchChip(u)}
                >
                  <CloseIcon size={10} />
                </button>
              </span>
            ))}
          </div>
        )}
      </div>

      {/* 3MEMO toolbar: exact cluster order [sort][filter 形式][tag タグ][palette 色] + [list/card] */}
      <div className="vw-list-meta" ref={toolbarRef}>
        <output className="vw-count" aria-label="件数">
          {entries.length}
        </output>

        <div className="vw-filter-cluster" role="toolbar" aria-label="並び替えと絞り込み">
          <div className="vw-menu-anchor">
            <button
              type="button"
              className="vw-ib"
              aria-haspopup="menu"
              aria-expanded={openMenu === 'sort'}
              aria-pressed={sort !== 'saved-desc'}
              aria-label="並び替え"
              title="並び替え"
              onClick={() => setOpenMenu((m) => (m === 'sort' ? null : 'sort'))}
            >
              <SortIcon size={13} />
            </button>
            {openMenu === 'sort' && (
              <div className="vw-menu" role="menu" aria-label="並び替え">
                {SORT_OPTIONS.map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={sort === id}
                    className="vw-menu-row"
                    onClick={() => {
                      onSetSort(id);
                      setOpenMenu(null);
                    }}
                  >
                    <span className="vw-menu-check">{sort === id && <CheckIcon size={11} />}</span>
                    <span>{label}</span>
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="vw-menu-anchor">
            <button
              type="button"
              className="vw-ib"
              aria-haspopup="menu"
              aria-expanded={openMenu === 'format'}
              aria-pressed={filterFormats.length > 0}
              aria-label="形式で絞り込み"
              title="形式で絞り込み"
              onClick={() => setOpenMenu((m) => (m === 'format' ? null : 'format'))}
            >
              <FilterIcon size={13} />
            </button>
            {openMenu === 'format' && (
              <div className="vw-menu" role="menu" aria-label="形式フィルター">
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={filterFormats.length === 0}
                  className="vw-menu-row"
                  onClick={onClearFormats}
                >
                  <span className={`vw-cb${filterFormats.length === 0 ? ' is-checked' : ''}`}>
                    {filterFormats.length === 0 && <CheckIcon size={10} />}
                  </span>
                  <span>すべて</span>
                </button>
                <hr className="vw-menu-sep" />
                {ALL_FORMATS.map((fmt) => {
                  const checked = filterFormats.includes(fmt);
                  return (
                    <button
                      key={fmt}
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={checked}
                      className="vw-menu-row"
                      onClick={() => onToggleFormat(fmt)}
                    >
                      <span className={`vw-cb${checked ? ' is-checked' : ''}`}>
                        {checked && <CheckIcon size={10} />}
                      </span>
                      <span>{FORMAT_LABELS[fmt]}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="vw-menu-anchor">
            <button
              type="button"
              className="vw-ib"
              aria-haspopup="menu"
              aria-expanded={openMenu === 'tag'}
              aria-pressed={filterTags.length > 0}
              aria-label="タグで絞り込み"
              title="タグで絞り込み"
              onClick={() => setOpenMenu((m) => (m === 'tag' ? null : 'tag'))}
            >
              <TagIcon size={13} />
            </button>
            {openMenu === 'tag' && (
              <div className="vw-menu" role="menu" aria-label="タグフィルター">
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={filterTags.length === 0}
                  className="vw-menu-row"
                  onClick={onClearTags}
                >
                  <span className={`vw-cb${filterTags.length === 0 ? ' is-checked' : ''}`}>
                    {filterTags.length === 0 && <CheckIcon size={10} />}
                  </span>
                  <span>すべて</span>
                </button>
                <hr className="vw-menu-sep" />
                {knownTags.map((tag) => {
                  const checked = filterTags.includes(tag);
                  return (
                    <button
                      key={tag}
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={checked}
                      className="vw-menu-row"
                      onClick={() => onToggleTag(tag)}
                    >
                      <span className={`vw-cb${checked ? ' is-checked' : ''}`}>
                        {checked && <CheckIcon size={10} />}
                      </span>
                      <span>#{tag}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="vw-menu-anchor">
            <button
              type="button"
              className="vw-ib"
              aria-haspopup="menu"
              aria-expanded={openMenu === 'color'}
              aria-pressed={filterColors.length > 0}
              aria-label="色で絞り込み"
              title="色で絞り込み（12色）"
              onClick={() => setOpenMenu((m) => (m === 'color' ? null : 'color'))}
            >
              <PaletteIcon size={13} />
            </button>
            {openMenu === 'color' && (
              <div className="vw-menu" role="menu" aria-label="色フィルター">
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={filterColors.length === 0}
                  className="vw-menu-row"
                  onClick={onClearColors}
                >
                  <span className={`vw-cb${filterColors.length === 0 ? ' is-checked' : ''}`}>
                    {filterColors.length === 0 && <CheckIcon size={10} />}
                  </span>
                  <span>すべて</span>
                </button>
                <hr className="vw-menu-sep" />
                {MARKER_COLORS.map((color) => {
                  const checked = filterColors.includes(color);
                  return (
                    <button
                      key={color}
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={checked}
                      className="vw-menu-row"
                      onClick={() => onToggleColor(color)}
                    >
                      <span className={`vw-cb${checked ? ' is-checked' : ''}`}>
                        {checked && <CheckIcon size={10} />}
                      </span>
                      <span className={`vw-swatch sw-${color}`} aria-hidden="true" />
                      <span>{COLOR_LABELS[color]}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <span className="vw-tb-div" aria-hidden="true" />

          <button
            type="button"
            className="vw-ib"
            aria-pressed={viewMode === 'card'}
            aria-label={viewMode === 'list' ? 'カード表示へ切替' : 'リスト表示へ切替'}
            title={viewMode === 'list' ? 'カード表示へ切替' : 'リスト表示へ切替'}
            onClick={() => onSetViewMode(viewMode === 'list' ? 'card' : 'list')}
          >
            {viewMode === 'list' ? <GridIcon size={13} /> : <ListIcon size={13} />}
          </button>
        </div>
      </div>

      {/* Virtualized List / Card viewport + Loading Skeleton / Error / Zero / Empty states */}
      <div
        ref={scrollParentRef}
        className="vw-scroll vw-virtual-viewport"
        role="listbox"
        aria-label="アイテム一覧"
        aria-busy={isLoading}
        tabIndex={0}
        onKeyDown={onListboxKeyDown}
      >
        {errorMessage ? (
          <div className="vw-empty" role="alert">
            <p>一覧の読み込みに失敗しました</p>
            <button type="button" className="vw-btn" onClick={onRetry}>
              再試行
            </button>
          </div>
        ) : isLoading ? (
          <div
            className="vw-skeleton-list"
            role="status"
            aria-live="polite"
            aria-label="読み込み中"
          >
            {['sk-1', 'sk-2', 'sk-3', 'sk-4', 'sk-5', 'sk-6'].map((id) => (
              <div key={id} className="vw-skeleton-row">
                <div className="vw-skeleton-line is-title" />
                <div className="vw-skeleton-line is-meta" />
              </div>
            ))}
          </div>
        ) : entries.length === 0 ? (
          <div className="vw-empty">
            {totalActiveCount === 0 && nav === 'all' && !hasActiveFilter ? (
              <p>保存されたクリップがありません</p>
            ) : nav === 'trash' ? (
              <p>ゴミ箱は空です</p>
            ) : (
              <>
                <p>該当なし</p>
                {hasActiveFilter && (
                  <button type="button" className="vw-btn" onClick={onClearAllFilters}>
                    条件を解除
                  </button>
                )}
              </>
            )}
          </div>
        ) : (
          <div className="vw-virtual-inner" style={{ height: `${virtualizer.getTotalSize()}px` }}>
            {virtualItems.map((vItem) => {
              if (viewMode === 'card') {
                const startIdx = vItem.index * cardCols;
                const slice = entries.slice(startIdx, startIdx + cardCols);
                return (
                  <div
                    key={vItem.key}
                    data-index={vItem.index}
                    ref={virtualizer.measureElement}
                    className="vw-virtual-card-row"
                    style={{ transform: `translateY(${vItem.start}px)` }}
                  >
                    {slice.map(renderEntryCard)}
                  </div>
                );
              }
              const entry = entries[vItem.index];
              if (!entry) return null;
              return (
                <div
                  key={vItem.key}
                  data-index={vItem.index}
                  ref={virtualizer.measureElement}
                  className="vw-virtual-row"
                  style={{ transform: `translateY(${vItem.start}px)` }}
                >
                  {renderEntryCard(entry)}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
