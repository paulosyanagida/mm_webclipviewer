import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test } from '@playwright/test';

// Scope: this spec measures the MemoryBackend (in-memory adapter) rendering path of
// the Vite preview and Single-HTML `file://` builds with a synthetic 30,000-item
// corpus. It does NOT exercise the Tauri IPC / SQLite path — the IPC-included UI
// 80ms search verification and the Apple Silicon real-machine release `.app`
// measurement remain unverified acceptance scope (docs/exec-plans/active/
// v1.0-acceptance-checklist.md).

const SINGLE_HTML_URL = pathToFileURL(
  path.resolve('dist-singlehtml/mm-webclipviewer.html'),
).toString();

const TARGETS = [
  { name: 'Vite Desktop Preview', url: 'http://127.0.0.1:4173' },
  { name: 'Standalone Single-HTML (file://)', url: SINGLE_HTML_URL },
] as const;

function percentile(values: number[], pct: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.round((sorted.length - 1) * pct));
  return sorted[idx] ?? 0;
}

test.describe('Slice 2E 30k SLA', () => {
  // Measurement stability: run both target builds serially in one worker so the
  // two 30k corpus measurements never compete for CPU with each other.
  test.describe.configure({ mode: 'serial' });
  for (const target of TARGETS) {
    test.describe(`${target.name}`, () => {
      test('measures 30,000-item UI search/filter/sort latency and 60fps virtual scroll stability', async ({
        page,
      }) => {
        const consoleErrors: string[] = [];
        page.on('console', (msg) => {
          if (msg.type() === 'error') consoleErrors.push(msg.text());
        });
        page.on('pageerror', (err) => consoleErrors.push(err.message));

        // Inject deterministic 30,000-item corpus matching 07-security-and-benchmarks.md §2.1:
        // 60% html, 15% pdf, 10% image, 5% video, 5% epub, 5% bundle; 25 collections, 120 tags,
        // 15,000 12-color markers, 4,500 notes.
        await page.addInitScript(() => {
          const TOTAL = 30_000;
          const htmlEnd = Math.floor((TOTAL * 60) / 100);
          const pdfEnd = htmlEnd + Math.floor((TOTAL * 15) / 100);
          const imgEnd = pdfEnd + Math.floor((TOTAL * 10) / 100);
          const vidEnd = imgEnd + Math.floor((TOTAL * 5) / 100);
          const epubEnd = vidEnd + Math.floor((TOTAL * 5) / 100);

          const topics = [
            'SQLite FTS5 trigram で日本語全文検索を組む',
            'Tauri 2 のカスタムプロトコルと CSP 隔離設計',
            'Designing Calm Local-First Interfaces',
            '和文組版の行間・字送り・約物の基準',
            'Raindrop REST v1 12色ハイライト双方向同期',
            '仮想スクロール 60fps 描画の測定と最適化',
            'コンパニオン Markdown の往復シリアライズ',
            'Rust 所有権と非同期ワーカー設計',
          ] as const;

          const colors = [
            'yellow',
            'orange',
            'red',
            'pink',
            'purple',
            'indigo',
            'blue',
            'cyan',
            'teal',
            'green',
            'brown',
            'gray',
          ] as const;

          const collections: Array<{
            id: string;
            name: string;
            isSystem?: boolean;
            children: Array<{ id: string; name: string; children: never[] }>;
          }> = [{ id: 'unsorted', name: '未分類', isSystem: true, children: [] }];
          const colNames: string[] = ['未分類'];
          for (let c = 0; c < 8; c += 1) {
            const pad = String(c).padStart(2, '0');
            const parentName = `分野${pad}`;
            colNames.push(parentName);
            const children: Array<{ id: string; name: string; children: never[] }> = [];
            for (let sub = 0; sub < 2; sub += 1) {
              const subName = `詳細${pad}-${sub}`;
              colNames.push(subName);
              children.push({ id: `col-sub-${pad}-${sub}`, name: subName, children: [] });
            }
            collections.push({ id: `col-top-${pad}`, name: parentName, children });
          }

          const items = new Array(TOTAL);
          const markers = new Array(TOTAL / 2);
          const notes: Record<string, string> = {};

          for (let i = 0; i < TOTAL; i += 1) {
            const format =
              i < htmlEnd
                ? 'html'
                : i < pdfEnd
                  ? 'pdf'
                  : i < imgEnd
                    ? 'image'
                    : i < vidEnd
                      ? 'video'
                      : i < epubEnd
                        ? 'epub'
                        : 'bundle';
            const day = String(1 + (i % 28)).padStart(2, '0');
            const month = String(1 + (Math.floor(i / 28) % 12)).padStart(2, '0');
            const saved = `2026-${month}-${day}`;
            const pad = String(i).padStart(5, '0');
            const id = `wc-2026${month}${day}-${pad}`;
            const rare = i % 1000 === 0 ? '量子耐性暗号 ' : '';
            const topic = topics[i % topics.length] ?? topics[0];
            const title = `${topic} #${pad}`;
            const tagA = `tag-${String(i % 120).padStart(3, '0')}`;
            const tagB = `tag-${String((i * 7 + 13) % 120).padStart(3, '0')}`;
            const colName = colNames[i % colNames.length] ?? '未分類';

            items[i] = {
              id,
              title,
              host: `site-${i % 200}.example.dev`,
              url: `https://site-${i % 200}.example.dev/item/${i}`,
              format,
              saved,
              updated: saved,
              collection: colName,
              tags: tagA === tagB ? [tagA] : [tagA, tagB],
              unread: i % 2 === 0,
              fav: i % 5 === 0,
              linkOnly: format === 'video',
              path: format === 'video' ? '' : `clips/2026/${month}/${day}/${id}-clip/`,
              excerpt: `${rare}${title} の要約抜粋。`,
              size: '12 KB',
              body: `${rare}日本語本文サンプル #${pad}。SQLite WAL と FTS5 trigram を用いた高速検索検証。`,
            };

            if (i < TOTAL / 2) {
              markers[i] = {
                id: `mk-${pad}`,
                itemId: id,
                order: 10,
                color: colors[i % colors.length],
                quote: `重要な引用抜粋 #${pad}`,
                note: `引用内メモ (${colors[i % colors.length]})`,
                anchor: '§1',
                created: saved,
              };
            }
            if (i % 20 < 3) {
              notes[id] = `実装メモ #${pad}: ローカル正本と Two-Tier 検索の検証`;
            }
          }

          (window as unknown as { __WEBCLIP_SNAPSHOT__: unknown }).__WEBCLIP_SNAPSHOT__ = {
            schema: 1,
            exportedAt: '2026-12-15T00:00:00Z',
            collections,
            items,
            markers,
            notes,
          };

          // Exact expectation for the default `saved-desc` ordering (saved DESC, id DESC),
          // mirroring `sortClipItems` in src/core/query/search.ts. Item numbers `#i` do NOT
          // correlate with sorted positions because `saved` cycles every 336 items, so
          // positional verification must compare against this array, never against `#i`.
          const expectedOrder = [...items].sort((a, b) => {
            if (a.saved !== b.saved) return a.saved < b.saved ? 1 : -1;
            if (a.id !== b.id) return a.id < b.id ? 1 : -1;
            return 0;
          });
          (
            window as unknown as { __WEBCLIP_EXPECTED_TITLES__: string[] }
          ).__WEBCLIP_EXPECTED_TITLES__ = expectedOrder.map((it) => it.title);
        });

        await page.setViewportSize({ width: 1440, height: 900 });
        const navStart = Date.now();
        await page.goto(target.url, { waitUntil: 'domcontentloaded' });
        const statusCount = page.getByRole('status', { name: '件数' });
        await expect(statusCount).toHaveText('30000', { timeout: 20_000 });
        const bootMs = Date.now() - navStart;

        const initialDomCount = await page.getByRole('option').count();
        expect(initialDomCount).toBeGreaterThan(5);
        expect(initialDomCount).toBeLessThan(100);

        // Helper: measure true in-browser keystroke/commit -> .vw-count DOM transition + next paint.
        // Sets input value and commits Enter strictly INSIDE the performance.now() window and asserts
        // the count starts at a different value so debounce cannot pre-compute results before timing starts.
        const measureSearchUi = async (query: string, expectedCount: string): Promise<number> => {
          const elapsedMs = await page.evaluate(
            ({ nextQuery, expected }) =>
              new Promise<number>((resolve, reject) => {
                const input = document.querySelector<HTMLInputElement>('input[type="search"]');
                const countEl = document.querySelector<HTMLElement>('.vw-count[aria-label="件数"]');
                if (!input || !countEl) {
                  reject(new Error('search input or count element missing'));
                  return;
                }
                const before = (countEl.textContent ?? '').trim();
                if (before === expected) {
                  reject(
                    new Error(
                      `Non-vacuous timing guard failed: count is already ${expected} before query "${nextQuery}"`,
                    ),
                  );
                  return;
                }
                const valueSetter = Object.getOwnPropertyDescriptor(
                  window.HTMLInputElement.prototype,
                  'value',
                )?.set;
                if (!valueSetter) {
                  reject(new Error('HTMLInputElement value setter missing'));
                  return;
                }
                const observer = new MutationObserver(() => {
                  if ((countEl.textContent ?? '').trim() === expected) {
                    observer.disconnect();
                    window.clearTimeout(timer);
                    requestAnimationFrame(() => resolve(performance.now() - start));
                  }
                });
                const timer = window.setTimeout(() => {
                  observer.disconnect();
                  reject(
                    new Error(
                      `Timed out waiting for query="${nextQuery}" count=${expected}, got ${(countEl.textContent ?? '').trim()}`,
                    ),
                  );
                }, 15_000);
                observer.observe(countEl, {
                  childList: true,
                  characterData: true,
                  subtree: true,
                });
                input.focus();
                const start = performance.now();
                valueSetter.call(input, nextQuery);
                input.dispatchEvent(new Event('input', { bubbles: true }));
                input.dispatchEvent(
                  new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
                );
              }),
            { nextQuery: query, expected: expectedCount },
          );
          await expect(statusCount).toHaveText(expectedCount);
          return elapsedMs;
        };

        // 1. Cold first free-text search (warms searchFieldsCache in MemoryBackend)
        const coldSearchMs = await measureSearchUi('#15000', '1');
        await expect(page.getByRole('heading', { level: 1 })).toContainText('#15000');

        // 2. Warm 3+ char searches (representative selective / rare / operator+rare / mid-freq)
        const warmRareMs = await measureSearchUi('量子耐性暗号', '30');
        const warmSelectiveMs = await measureSearchUi('#15000', '1');
        const warmOpRareMs = await measureSearchUi('type:html 量子耐性暗号', '18');
        const warmMidMs = await measureSearchUi('仮想スクロール', '3750');
        const warmOpMidMs = await measureSearchUi('type:pdf 仮想スクロール', '562');
        const warmClearMs = await measureSearchUi('', '30000');

        const warmSearchSamples = [
          warmSelectiveMs,
          warmRareMs,
          warmOpRareMs,
          warmMidMs,
          warmOpMidMs,
        ];
        const warmSearchP50 = percentile(warmSearchSamples, 0.5);
        const warmSearchP95 = percentile(warmSearchSamples, 0.95);

        // 3. Structured nav UI response times via in-browser click -> .vw-count mutation + paint
        const measureNavClickUi = async (
          buttonTextPrefix: string,
          expectedCount: string,
        ): Promise<number> => {
          const elapsedMs = await page.evaluate(
            ({ prefix, expected }) =>
              new Promise<number>((resolve, reject) => {
                const countEl = document.querySelector<HTMLElement>('.vw-count[aria-label="件数"]');
                const buttons = [...document.querySelectorAll<HTMLButtonElement>('nav button')];
                const targetBtn = buttons.find((b) =>
                  (b.textContent ?? '').trim().startsWith(prefix),
                );
                if (!countEl || !targetBtn) {
                  reject(new Error(`nav button "${prefix}" or count element missing`));
                  return;
                }
                const start = performance.now();
                const finish = () => {
                  observer.disconnect();
                  window.clearTimeout(timer);
                  requestAnimationFrame(() => resolve(performance.now() - start));
                };
                const observer = new MutationObserver(() => {
                  if ((countEl.textContent ?? '').trim() === expected) finish();
                });
                const timer = window.setTimeout(() => {
                  observer.disconnect();
                  reject(
                    new Error(
                      `Timed out waiting for nav=${prefix} count=${expected}, got ${(countEl.textContent ?? '').trim()}`,
                    ),
                  );
                }, 15_000);
                observer.observe(countEl, {
                  childList: true,
                  characterData: true,
                  subtree: true,
                });
                targetBtn.click();
                if ((countEl.textContent ?? '').trim() === expected) finish();
              }),
            { prefix: buttonTextPrefix, expected: expectedCount },
          );
          await expect(statusCount).toHaveText(expectedCount);
          return elapsedMs;
        };

        const navUnreadMs = await measureNavClickUi('未読', '15000');
        const navFavMs = await measureNavClickUi('お気に入り', '6000');
        const navAllMs = await measureNavClickUi('すべて', '30000');

        // 4. Mid-library jump + 5-second continuous scroll (07-security-and-benchmarks.md §2.2:
        // 30,000 rows, 5s continuous, p95 frame <= 16.7ms, drop frames (> 20ms) < 1%, DOM rows < 100).
        const scrollMetrics = await page.evaluate(async () => {
          const scroller = document.querySelector('.vw-virtual-viewport');
          if (!(scroller instanceof HTMLElement)) {
            throw new Error('virtual viewport not found');
          }
          const expectedTitles = (window as unknown as { __WEBCLIP_EXPECTED_TITLES__: string[] })
            .__WEBCLIP_EXPECTED_TITLES__;
          if (!Array.isArray(expectedTitles) || expectedTitles.length !== 30_000) {
            throw new Error('expected title ordering missing');
          }

          const jumpStart = performance.now();
          scroller.scrollTop = 15_000 * 76;

          // Wait until the jump-target virtual rows hydrate — keyed on `data-index`
          // (the sorted position), never on item numbers which do not correlate
          // with saved-desc positions.
          await new Promise<void>((resolve, reject) => {
            const timer = window.setTimeout(
              () => reject(new Error('mid-library rows did not hydrate after jump')),
              10_000,
            );
            const waitRow = () => {
              const rows = [...scroller.querySelectorAll('.vw-virtual-row[data-index]')];
              const hydrated = rows.some((row) => {
                const idx = Number(row.getAttribute('data-index'));
                return idx >= 14_900 && idx <= 15_100 && row.querySelector('.vw-row-title');
              });
              if (hydrated) {
                window.clearTimeout(timer);
                resolve();
                return;
              }
              requestAnimationFrame(waitRow);
            };
            requestAnimationFrame(waitRow);
          });
          const jumpHydrateMs = performance.now() - jumpStart;

          // Settle 2 frames after jump before the continuous scroll run.
          await new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          );

          // 5 seconds of continuous downward scrolling (~1.26 rows/frame at 96px).
          const deltas: number[] = [];
          let maxDom = 0;
          const scrollStart = performance.now();
          await new Promise<void>((resolve) => {
            let frames = 0;
            let last = performance.now();
            const step = (now: number) => {
              const elapsed = now - scrollStart;
              if (frames > 0) deltas.push(now - last);
              last = now;
              scroller.scrollTop += 96;
              const domCount = scroller.querySelectorAll('.vw-virtual-row[data-index]').length;
              if (domCount > maxDom) maxDom = domCount;
              frames += 1;
              if (elapsed >= 5_000 && frames >= 250) {
                resolve();
                return;
              }
              requestAnimationFrame(step);
            };
            requestAnimationFrame(step);
          });
          const scrollElapsedMs = performance.now() - scrollStart;

          // Wait for every visible row to hydrate after the scroll settles.
          await new Promise<void>((resolve, reject) => {
            const timer = window.setTimeout(
              () => reject(new Error('visible rows did not hydrate after scroll')),
              10_000,
            );
            const waitHydrated = () => {
              const rows = [...scroller.querySelectorAll('.vw-virtual-row[data-index]')];
              if (
                rows.length > 0 &&
                rows.every((row) => row.querySelector('.vw-row-title') !== null)
              ) {
                window.clearTimeout(timer);
                resolve();
                return;
              }
              requestAnimationFrame(waitHydrated);
            };
            requestAnimationFrame(waitHydrated);
          });

          // Positional truth verification: every visible row's title must exactly
          // match the corpus item expected at its `data-index` sorted position.
          const visibleRows = [...scroller.querySelectorAll('.vw-virtual-row[data-index]')].map(
            (row) => ({
              index: Number(row.getAttribute('data-index')),
              title: row.querySelector('.vw-row-title')?.textContent ?? '',
            }),
          );
          const mismatches = visibleRows
            .filter((row) => expectedTitles[row.index] !== row.title)
            .map((row) => ({
              index: row.index,
              title: row.title,
              expected: expectedTitles[row.index] ?? null,
            }));

          const sorted = [...deltas].sort((a, b) => a - b);
          const pct = (p: number) =>
            sorted[Math.min(sorted.length - 1, Math.round((sorted.length - 1) * p))] ?? 0;
          const dropFrames = deltas.filter((d) => d > 20.0).length;

          return {
            jumpHydrateMs,
            scrollElapsedMs,
            frames: deltas.length,
            maxDom,
            p50: pct(0.5),
            p95: pct(0.95),
            max: sorted[sorted.length - 1] ?? 0,
            dropFrames,
            dropRatePct: deltas.length > 0 ? (dropFrames / deltas.length) * 100 : 0,
            visibleRows,
            mismatches,
          };
        });

        console.info(
          [
            `[Slice-2E-30k ${target.name}]`,
            `boot=${bootMs}ms`,
            `initialDOM=${initialDomCount}`,
            `coldSearch=${coldSearchMs.toFixed(1)}ms`,
            `warmSearch(sel=${warmSelectiveMs.toFixed(1)} rare=${warmRareMs.toFixed(1)} opRare=${warmOpRareMs.toFixed(1)} mid=${warmMidMs.toFixed(1)} opMid=${warmOpMidMs.toFixed(1)} clear=${warmClearMs.toFixed(1)} | p50=${warmSearchP50.toFixed(1)}ms p95=${warmSearchP95.toFixed(1)}ms)`,
            `nav(unread=${navUnreadMs.toFixed(1)} fav=${navFavMs.toFixed(1)} all=${navAllMs.toFixed(1)})`,
            `scroll(jump=${scrollMetrics.jumpHydrateMs.toFixed(1)}ms elapsed=${scrollMetrics.scrollElapsedMs.toFixed(0)}ms maxDOM=${scrollMetrics.maxDom} frames=${scrollMetrics.frames} p50=${scrollMetrics.p50.toFixed(1)}ms p95=${scrollMetrics.p95.toFixed(1)}ms max=${scrollMetrics.max.toFixed(1)}ms drops=${scrollMetrics.dropFrames}/${scrollMetrics.frames} [${scrollMetrics.dropRatePct.toFixed(2)}%] rows=${scrollMetrics.visibleRows.length} mismatches=${scrollMetrics.mismatches.length})`,
          ].join(' | '),
        );

        expect(consoleErrors).toEqual([]);

        // Virtual scroll DOM bounding (07-security-and-benchmarks.md §2.2: < 100 rows).
        expect(scrollMetrics.maxDom).toBeGreaterThan(5);
        expect(scrollMetrics.maxDom).toBeLessThan(100);

        // Positional correctness: the scroll must really reach the mid-library band
        // (non-vacuous) and every visible row must exactly match the corpus item
        // expected at its data-index position in saved-desc/id-DESC order.
        expect(scrollMetrics.visibleRows.length).toBeGreaterThan(5);
        expect(
          Math.min(...scrollMetrics.visibleRows.map((row) => row.index)),
        ).toBeGreaterThanOrEqual(14_500);
        expect(scrollMetrics.mismatches).toEqual([]);

        // SLA assertions (07-security-and-benchmarks.md §2.2):
        // - continuous 5s scroll is actually measured (>= 250 frames over >= 5s)
        // - p95 frame time <= 16.7ms (60fps budget)
        // - drop frames (> 20ms) < 1%
        // - search UI latency p95 < 80ms (IPC+React budget applied to the memory backend)
        //
        // vsync quantization treatment (measured 2026-12-29, both builds): headless
        // Chromium rAF is vsync-locked at 60Hz, so a PERFECT zero-drop run measures
        // frame deltas of ~16.6667ms quantized by the 0.1ms timer resolution to
        // 16.7ms, occasionally 16.8ms — e.g. p95 = 16.700000000000273ms with 0/300
        // dropped frames. Frame deltas in a vsync-locked environment are bimodal —
        // either ~16.7ms (hit) or >= ~33ms (a full missed vsync) — so the
        // missed-frame signal is carried by the drop-rate assertion below, while
        // the p95 assertion uses the SLA value plus one quantization step
        // (16.7 + 0.1ms): it still catches any real regression toward 30fps cadence
        // (p95 ~ 33ms) yet never false-fails on quantization noise of a perfect run.
        // Floating-point subtraction noise treatment (measured 2026-01-02): frame
        // deltas are differences of two independently quantized millisecond-range
        // timestamps (~5000ms magnitude, ulp ~9e-13), so a perfect quantized 16.8ms
        // frame can materialize as 16.800000000000068 — above the 16.8 literal by
        // pure float error. The epsilon below is ~1000x above that noise yet
        // ~100000x below one quantization step (0.1ms), so the assertion still
        // rejects any genuinely quantized-slower frame (16.9ms+) while never
        // false-failing a perfect vsync-locked run, as specified above.
        expect(scrollMetrics.scrollElapsedMs).toBeGreaterThanOrEqual(5_000);
        expect(scrollMetrics.frames).toBeGreaterThanOrEqual(250);
        expect(scrollMetrics.p95).toBeLessThanOrEqual(16.8 + 1e-9);
        expect(scrollMetrics.dropRatePct).toBeLessThan(1);
        expect(warmSearchP95).toBeLessThan(80);
      });
    });
  }
});
