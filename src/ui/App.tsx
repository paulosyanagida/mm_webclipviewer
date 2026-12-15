import { Fragment } from 'react';
import type { BackendPort } from '../core/ports/backend';
import { type ClipFormat, MARKER_COLORS, type MarkerColor } from '../core/types/clip';
import { useViewerController } from '../state/useViewerController';
import {
  CheckIcon,
  CloseIcon,
  MoonIcon,
  NoteIcon,
  PanelLeftIcon,
  SearchIcon,
  StarIcon,
  SunIcon,
} from './icons';

const FORMAT_LABELS: Record<ClipFormat, string> = {
  html: 'HTML',
  pdf: 'PDF',
  image: '画像',
  video: '動画',
  epub: 'EPUB',
  bundle: 'バンドル',
};

const COLOR_LABELS: Readonly<Record<MarkerColor, string>> = {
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

export interface AppProps {
  readonly backend?: BackendPort;
}

export function App({ backend }: AppProps) {
  const { state, actions } = useViewerController(backend);
  const activeEntry =
    state.entries.find((e) => e.item.id === state.selectedId) ?? state.entries[0] ?? null;

  const leftToggleLabel =
    state.leftStage === 2
      ? '左ナビを隠す'
      : state.leftStage === 1
        ? '全画面で表示'
        : '3ペインに戻す';
  const themeLabel = state.theme === 'Dark' ? 'Light モードへ切替' : 'Dark モードへ切替';

  const parsedChips = [
    ...state.parsedSearch.types.map((t) => `type:${t}`),
    ...state.parsedSearch.cols.map((c) => `col:${c}`),
    ...state.parsedSearch.tags.map((t) => `tag:${t}`),
    ...state.parsedSearch.flags.map((fl) => `is:${fl}`),
    ...(state.parsedSearch.savedDays !== null ? [`saved:${state.parsedSearch.savedDays}d`] : []),
  ];

  return (
    <div className="vw-app" data-runtime={state.capabilities?.runtime ?? 'booting'}>
      <header className="vw-titlebar">
        <button
          type="button"
          className="vw-ib"
          aria-pressed={state.leftStage > 0}
          aria-label={leftToggleLabel}
          title={leftToggleLabel}
          onClick={actions.cycleLeftStage}
        >
          <PanelLeftIcon />
        </button>
        <span className="vw-spacer" />
        <button
          type="button"
          className="vw-ib"
          aria-label={themeLabel}
          title={themeLabel}
          onClick={actions.toggleTheme}
        >
          {state.theme === 'Dark' ? <SunIcon /> : <MoonIcon />}
        </button>
      </header>

      <main className={`vw-main stage-${state.leftStage}`}>
        {state.leftStage === 2 && (
          <nav className="vw-pane vw-nav vw-scroll" aria-label="ライブラリ">
            <div className="vw-nav-sec">
              {(
                [
                  ['all', 'すべて', state.navCounts?.all ?? 0],
                  ['unread', '未読', state.navCounts?.unread ?? 0],
                  ['fav', 'お気に入り', state.navCounts?.fav ?? 0],
                  ['noted', 'メモ付き', state.navCounts?.noted ?? 0],
                ] as const
              ).map(([id, label, count]) => (
                <button
                  key={id}
                  type="button"
                  className="vw-nav-item"
                  aria-current={state.nav === id ? 'true' : undefined}
                  onClick={() => actions.setNav(id)}
                >
                  <span className="vw-nav-label">{label}</span>
                  {count > 0 && <span className="vw-count">{count}</span>}
                </button>
              ))}
            </div>

            <div className="vw-nav-sec">
              <div className="vw-nav-heading">コレクション</div>
              {state.collections.map((col) => (
                <Fragment key={col.id}>
                  <button
                    type="button"
                    className="vw-nav-item"
                    aria-current={state.nav === `col-${col.id}` ? 'true' : undefined}
                    onClick={() => actions.setNav(`col-${col.id}`)}
                  >
                    <span className="vw-nav-label">{col.name}</span>
                    {(state.navCounts?.collections[col.id] ?? 0) > 0 && (
                      <span className="vw-count">{state.navCounts?.collections[col.id]}</span>
                    )}
                  </button>
                  {col.children.map((child) => (
                    <button
                      key={child.id}
                      type="button"
                      className="vw-nav-item is-child"
                      aria-current={state.nav === `col-${child.id}` ? 'true' : undefined}
                      onClick={() => actions.setNav(`col-${child.id}`)}
                    >
                      <span className="vw-nav-label">{child.name}</span>
                      {(state.navCounts?.collections[child.id] ?? 0) > 0 && (
                        <span className="vw-count">{state.navCounts?.collections[child.id]}</span>
                      )}
                    </button>
                  ))}
                </Fragment>
              ))}
            </div>

            <div className="vw-nav-sec">
              <div className="vw-nav-heading">色</div>
              {MARKER_COLORS.filter(
                (color) =>
                  PRIMARY_COLORS.has(color) ||
                  (state.navCounts?.colors[color] ?? 0) > 0 ||
                  state.nav === `color-${color}`,
              ).map((color) => {
                const cnt = state.navCounts?.colors[color] ?? 0;
                return (
                  <button
                    key={color}
                    type="button"
                    className="vw-nav-item"
                    aria-current={state.nav === `color-${color}` ? 'true' : undefined}
                    onClick={() => actions.setNav(`color-${color}`)}
                  >
                    <span className={`vw-swatch sw-${color}`} aria-hidden="true" />
                    <span className="vw-nav-label">{COLOR_LABELS[color]}</span>
                    {cnt > 0 && <span className="vw-count">{cnt}</span>}
                  </button>
                );
              })}
            </div>
          </nav>
        )}

        {state.leftStage > 0 && (
          <section className="vw-pane vw-list-pane" aria-label="アイテム一覧">
            <div className="vw-list-tools">
              <label
                className="vw-search-field"
                title="検索構文: type:pdf is:unread saved:7d col:開発 tag:rust"
              >
                <SearchIcon size={13} />
                <input
                  className="vw-search-input"
                  type="search"
                  value={state.search}
                  placeholder="検索…"
                  aria-label="検索"
                  onChange={(e) => actions.setSearch(e.target.value)}
                />
                {state.search && (
                  <button
                    type="button"
                    className="vw-search-clear"
                    aria-label="検索をクリア"
                    onClick={actions.clearSearch}
                  >
                    <CloseIcon size={12} />
                  </button>
                )}
              </label>
              {(parsedChips.length > 0 || state.parsedSearch.unknown.length > 0) && (
                <div className="vw-chips">
                  {parsedChips.map((tok) => (
                    <span key={tok} className="vw-chip">
                      {tok}
                    </span>
                  ))}
                  {state.parsedSearch.unknown.map((u) => (
                    <span key={u} className="vw-chip is-warn" role="alert">
                      未対応: {u}
                    </span>
                  ))}
                </div>
              )}
            </div>

            <div className="vw-list-meta">
              <span>一覧</span>
              <span className="vw-count">{state.entries.length}</span>
            </div>

            <div className="vw-scroll" role="listbox" aria-label="アイテム一覧">
              {state.entries.length === 0 ? (
                <div className="vw-empty">
                  <p>該当なし</p>
                  {state.search && (
                    <button type="button" className="vw-btn" onClick={actions.clearSearch}>
                      条件を解除
                    </button>
                  )}
                </div>
              ) : (
                state.entries.map((entry) => {
                  const it = entry.item;
                  const selected = activeEntry?.item.id === it.id;
                  return (
                    <button
                      key={it.id}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      className={`vw-row${it.unread ? '' : ' is-read'}`}
                      onClick={() => actions.selectItem(it.id)}
                    >
                      <div className="vw-row-title">{it.title}</div>
                      <div className="vw-row-sub">
                        <span className="vw-fmt-badge">{FORMAT_LABELS[it.format]}</span>
                        {it.host && (
                          <>
                            <span>{it.host}</span>
                            <span aria-hidden="true">·</span>
                          </>
                        )}
                        <span>{it.saved.slice(5).replace('-', '/')}</span>
                        <span className="vw-row-flags">
                          {entry.quoteCount > 0 && <span>❞ {entry.quoteCount}</span>}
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
                    </button>
                  );
                })
              )}
            </div>
          </section>
        )}

        <section className="vw-pane vw-doc-pane" aria-label="本文">
          <div className="vw-doc-topbar" role="toolbar" aria-label="文書操作">
            <span className="vw-spacer" />
            {activeEntry && (
              <>
                <button
                  type="button"
                  className="vw-ib is-fav"
                  aria-pressed={activeEntry.item.fav}
                  aria-label="お気に入り"
                  title="お気に入り（f）"
                  onClick={() => void actions.toggleFav(activeEntry.item.id)}
                >
                  <StarIcon filled={activeEntry.item.fav} />
                </button>
                <button
                  type="button"
                  className="vw-ib is-read"
                  aria-pressed={!activeEntry.item.unread}
                  aria-label="既読を切り替え"
                  title={activeEntry.item.unread ? '既読にする（e）' : '未読に戻す（e）'}
                  onClick={() => void actions.toggleRead(activeEntry.item.id)}
                >
                  <CheckIcon />
                </button>
              </>
            )}
          </div>

          <div className="vw-scroll">
            {activeEntry ? (
              <article className="vw-doc-article">
                <h1 id="doc-h1">{activeEntry.item.title}</h1>
                <p>{activeEntry.item.body}</p>
                {state.selectedMarkers.length > 0 && (
                  <section className="vw-doc-quotes" aria-label="引用">
                    {state.selectedMarkers.map((m) => (
                      <blockquote key={m.id} className={`vw-quote c-${m.color}`}>
                        <p className="vw-quote-text">{m.quote}</p>
                        {m.note && <p className="vw-quote-note">{m.note}</p>}
                      </blockquote>
                    ))}
                  </section>
                )}
              </article>
            ) : (
              <div className="vw-empty">
                <p>表示する記事がありません</p>
              </div>
            )}
          </div>
        </section>
      </main>
    </div>
  );
}
