import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test } from '@playwright/test';

const SINGLE_HTML_URL = pathToFileURL(
  path.resolve(process.cwd(), 'dist-singlehtml', 'mm-webclipviewer.html'),
).href;

const TARGETS = [
  { name: 'Vite Desktop Preview', url: '/' },
  { name: 'Standalone Single-HTML (file://)', url: SINGLE_HTML_URL },
] as const;

const ROOT_NAME = 'VirtualWebclipE2E';
const HTML_TITLE = 'ワークスペースの FTS 記事';
const IMAGE_TITLE = 'ワークスペースの夕景写真';
const BUNDLE_TITLE = 'ワークスペースの週次バンドル';
const ARTICLE_PHRASE = '語の区切りが空白で表れないため';
const QUOTE_PHRASE = '接続テスト用の引用テキスト';
const QUOTE_MEMO = '引用へのインラインメモ';
const NOTE_PHRASE = 'ワークスペース独立メモの本文';
// A VALID 1x1 PNG: invalid magic-only bytes never decode, leaving zero-size img boxes
// that flake visibility assertions under parallel worker load.
const PNG_BYTES = [
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0,
  0, 144, 119, 83, 222, 0, 0, 0, 12, 73, 68, 65, 84, 120, 156, 99, 96, 96, 96, 0, 0, 0, 4, 0, 1,
  246, 23, 56, 85, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
];

/**
 * Virtual Desktop workspace (catalog.jsonl schema v1.1 + clips/ + companions +
 * workspace-state.json schema v1), injected into the page as a flat path map and wrapped
 * in structural File System Access handles — the real `~/Webclip` is never touched.
 */
function virtualWorkspaceFiles(): Record<string, string | number[]> {
  const htmlDir = 'clips/2026/10/31/wc-e2e00000-0001-ws-fts/';
  const imageDir = 'clips/2026/10/30/wc-e2e00000-0002-ws-photo/';
  const bundleDir = 'clips/2026/10/27/wc-e2e00000-0003-ws-bundle/';
  const catalog = [
    JSON.stringify({
      schema: 1,
      id: 'wc-e2e00000-0001',
      title: HTML_TITLE,
      url: 'https://ws.example/fts',
      host: 'ws.example',
      format: 'html',
      path: htmlDir,
      file_stem: 'ws-fts',
      saved_at: '2026-10-31T00:00:00Z',
      updated_at: '2026-10-31T00:00:00Z',
      size_bytes: 4096,
      excerpt: 'ワークスペース抜粋',
    }),
    JSON.stringify({
      schema: 1,
      id: 'wc-e2e00000-0002',
      title: IMAGE_TITLE,
      url: 'https://ws.example/photo',
      host: 'ws.example',
      format: 'image',
      path: imageDir,
      file_stem: 'ws-photo',
      saved_at: '2026-10-30T00:00:00Z',
      updated_at: '2026-10-30T00:00:00Z',
      size_bytes: 2048,
      excerpt: '写真',
      cover_path: `${imageDir}cover.png`,
      dimensions: '800x600',
    }),
    JSON.stringify({
      schema: 1,
      id: 'wc-e2e00000-0003',
      title: BUNDLE_TITLE,
      url: '',
      host: '',
      format: 'bundle',
      path: bundleDir,
      file_stem: 'ws-bundle',
      saved_at: '2026-10-27T00:00:00Z',
      updated_at: '2026-10-27T00:00:00Z',
      size_bytes: 0,
      excerpt: 'バンドル',
      children: [
        {
          id: 'wc-e2e00000-0003-c1',
          title: 'バンドル子ページ',
          url: 'https://ws.example/child',
          host: 'ws.example',
          file_rel_path: `${bundleDir}child.html`,
          saved_at: '2026-10-27T00:00:00Z',
          updated_at: '2026-10-27T00:00:00Z',
          size_bytes: 512,
          excerpt: '子',
          headings: [],
        },
      ],
    }),
    '',
  ].join('\n');

  // Wire format mirrors the webclip-core SQL schema field-for-field (ADR-16).
  const state = JSON.stringify({
    schema: 1,
    collections: [
      { id: 'unsorted', name: '未分類', parent_id: null, sort_order: 0, is_system: true },
      { id: 'dev', name: '開発', parent_id: null, sort_order: 1, is_system: false },
    ],
    items: {
      'wc-e2e00000-0001': { collection_id: 'dev', tags: ['ws-tag'], unread: true, fav: false },
      'wc-e2e00000-0002': { collection_id: 'dev', tags: [], unread: false, fav: true },
      'wc-e2e00000-0003': { collection_id: 'dev', tags: [], unread: false, fav: false },
    },
    item_links: [],
  });

  return {
    'catalog.jsonl': catalog,
    'workspace-state.json': state,
    [`${htmlDir}article.md`]: `## 本文\n\n日本語は${ARTICLE_PHRASE}、索引の設計が変わる。\n`,
    [`${htmlDir}original.html`]: `<article><h1>${HTML_TITLE}</h1><p>原本 HTML</p></article>`,
    [`${htmlDir}ws-fts_note.md`]: `# ${HTML_TITLE}_note\n\n${NOTE_PHRASE}\n`,
    [`${htmlDir}ws-fts_quotation.md`]: `# ${HTML_TITLE}_quotation\n\n> ${QUOTE_PHRASE}\n<!-- wc:id=mk-e2e color=blue order=10 -->\n\n${QUOTE_MEMO}\n`,
    [`${imageDir}original.png`]: PNG_BYTES,
    [`${imageDir}cover.png`]: PNG_BYTES,
    [`${bundleDir}child.html`]: '<article><h1>バンドル子ページ</h1></article>',
  };
}

/**
 * Installs a strict-receiver `window.showDirectoryPicker` mock backed by the virtual
 * workspace. mode 'success' resolves the folder; 'abort' rejects with AbortError.
 */
function installFsAccessMock(args: {
  files: Record<string, string | number[]>;
  rootName: string;
  mode: string;
}): void {
  const { files, rootName } = args;
  const mode = args.mode === 'abort' ? 'abort' : 'success';
  const tree: Record<string, unknown> = {};
  for (const [p, content] of Object.entries(files)) {
    const parts = p.split('/');
    let node = tree as Record<string, unknown>;
    for (let i = 0; i < parts.length - 1; i++) {
      const key = parts[i] as string;
      if (node[key] === undefined) node[key] = {};
      node = node[key] as Record<string, unknown>;
    }
    node[parts[parts.length - 1] as string] = content;
  }
  const notFound = (n: string) => {
    const err = new Error(`not found: ${n}`);
    err.name = 'NotFoundError';
    return err;
  };
  const makeFile = (name: string, content: string | number[]) => ({
    name,
    getFile: () =>
      Promise.resolve(
        new File([Array.isArray(content) ? new Uint8Array(content) : content], name, {
          type: name.endsWith('.png') ? 'image/png' : 'text/plain',
        }),
      ),
  });
  type DirNode = Record<string, unknown>;
  const makeDir = (name: string, node: DirNode): unknown => ({
    name,
    getDirectoryHandle: (n: string) => {
      const e = node[n];
      if (e !== undefined && typeof e === 'object' && !Array.isArray(e)) {
        return Promise.resolve(makeDir(n, e as DirNode));
      }
      return Promise.reject(notFound(n));
    },
    getFileHandle: (n: string) => {
      const e = node[n];
      if (typeof e === 'string' || Array.isArray(e)) {
        return Promise.resolve(makeFile(n, e as string | number[]));
      }
      return Promise.reject(notFound(n));
    },
  });
  window.showDirectoryPicker = function picker(this: unknown) {
    if (this !== window) {
      throw new TypeError('Illegal invocation');
    }
    if (mode === 'abort') {
      const err = new Error('The user aborted a request');
      err.name = 'AbortError';
      return Promise.reject(err);
    }
    return Promise.resolve(makeDir(rootName, tree));
  } as NonNullable<typeof window.showDirectoryPicker>;
}

async function measureHorizontalOverflow(page: import('@playwright/test').Page): Promise<number> {
  return page.evaluate(() => {
    const doc = document.documentElement;
    return Math.max(0, doc.scrollWidth - doc.clientWidth);
  });
}

for (const target of TARGETS) {
  test.describe(`Phase 3.2A workspace connect — ${target.name}`, () => {
    test('3.2a-1: browsers without showDirectoryPicker never surface connect UI', async ({
      page,
    }) => {
      await page.addInitScript(() => {
        delete (window as { showDirectoryPicker?: unknown }).showDirectoryPicker;
      });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

      // TitleBar popover: no connect action.
      await page.getByRole('button', { name: 'Portable mode の保存範囲' }).click();
      const pop = page.getByRole('dialog', { name: 'Portable mode の保存範囲' });
      await expect(pop).toBeVisible();
      await expect(pop.getByRole('button', { name: 'ローカルフォルダを開く…' })).toHaveCount(0);
      await page.keyboard.press('Escape');

      // Settings data tab: no workspace row at all.
      await page.getByRole('button', { name: '設定', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: '設定' });
      await dialog.getByRole('tab', { name: 'データ' }).click();
      await expect(dialog.getByText('ローカルワークスペース')).toHaveCount(0);
      await expect(dialog.getByRole('button', { name: 'ローカルフォルダを開く…' })).toHaveCount(0);
    });

    test('3.2a-2: cancelling the picker stays silent in Portable mode', async ({ page }) => {
      await page.addInitScript(installFsAccessMock, {
        files: virtualWorkspaceFiles(),
        rootName: ROOT_NAME,
        mode: 'abort',
      });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

      await page.getByRole('button', { name: 'Portable mode の保存範囲' }).click();
      const pop = page.getByRole('dialog', { name: 'Portable mode の保存範囲' });
      await pop.getByRole('button', { name: 'ローカルフォルダを開く…' }).click();

      // AbortError: no error surface, Portable chip unchanged, no folder chip.
      await expect(page.getByRole('button', { name: 'Portable mode の保存範囲' })).toBeVisible();
      await expect(page.getByText(/失敗しました/)).toHaveCount(0);
      await expect(
        page.getByRole('button', { name: `接続中のフォルダー ${ROOT_NAME}` }),
      ).toHaveCount(0);
    });

    test('3.2a-3: connect → browse/search article, image, quotes, note, bundle → disconnect', async ({
      page,
    }) => {
      await page.addInitScript(installFsAccessMock, {
        files: virtualWorkspaceFiles(),
        rootName: ROOT_NAME,
        mode: 'success',
      });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

      // Connect through the portable popover action.
      await page.getByRole('button', { name: 'Portable mode の保存範囲' }).click();
      await page
        .getByRole('dialog', { name: 'Portable mode の保存範囲' })
        .getByRole('button', { name: 'ローカルフォルダを開く…' })
        .click();

      // The Portable chip is replaced by the folder-name chip and the workspace items list.
      const folderChip = page.getByRole('button', { name: `接続中のフォルダー ${ROOT_NAME}` });
      await expect(folderChip).toBeVisible();
      await expect(page.getByRole('button', { name: 'Portable mode の保存範囲' })).toHaveCount(0);
      await expect(page.getByRole('option', { name: new RegExp(HTML_TITLE) })).toBeVisible();

      // Article body from article.md renders for the html clip.
      await page.getByRole('option', { name: new RegExp(HTML_TITLE) }).click();
      await expect(page.getByRole('heading', { level: 1 })).toContainText(HTML_TITLE);
      await expect(page.locator('.vw-doc-article')).toContainText(ARTICLE_PHRASE);

      // Quotations + inline memo read from the companion markdown.
      await page.getByRole('button', { name: '引用タブ' }).click();
      const quotesAside = page.getByRole('complementary', { name: /インスペクター: 引用/ });
      await expect(quotesAside).toContainText(QUOTE_PHRASE);
      await expect(quotesAside).toContainText(QUOTE_MEMO);

      // Independent note read from <stem>_note.md.
      await page.getByRole('button', { name: 'メモタブ' }).click();
      await expect(page.locator('[data-testid="note-editor-cm6"]').first()).toContainText(
        NOTE_PHRASE,
      );

      // Search across the workspace content index.
      await page.getByRole('searchbox').fill('接続テスト用の引用テキスト');
      await expect(page.getByRole('option', { name: new RegExp(HTML_TITLE) })).toBeVisible();
      await expect(page.getByRole('option', { name: new RegExp(IMAGE_TITLE) })).toHaveCount(0);
      await page.getByRole('searchbox').fill('');

      // Image item displays the original binary through a blob ObjectURL.
      await page.getByRole('option', { name: new RegExp(IMAGE_TITLE) }).click();
      // Image stage carries no h1 (the media itself is the surface) — the img alt is the title.
      // The extended timeout tolerates full-suite parallel CPU contention (the detail load
      // behind this assertion reads several files through the FS Access mock); what is
      // asserted — the blob: ObjectURL surface — is unchanged.
      const img = page.locator('img.vw-image-media');
      await expect(img).toBeVisible({ timeout: 15000 });
      await expect(img).toHaveAttribute('src', /^blob:/, { timeout: 15000 });

      // Bundle selection opens its first child page — proof the catalog children are wired.
      await page.getByRole('option', { name: new RegExp(BUNDLE_TITLE) }).click();
      await expect(page.getByRole('heading', { level: 1 })).toContainText('バンドル子ページ');

      // Disconnect: the folder chip returns to Portable and the embedded snapshot items return.
      await folderChip.click();
      const wsPop = page.getByRole('dialog', { name: '接続中のワークスペースフォルダー' });
      await expect(wsPop).toBeVisible();
      // Slice 3.2B: writes are live — the popover carries the direct-save state note.
      await expect(wsPop.getByText('ローカルフォルダーへ直接保存')).toBeVisible();
      await wsPop.getByRole('button', { name: 'フォルダを閉じて Portable に戻る' }).click();
      await expect(page.getByRole('button', { name: 'Portable mode の保存範囲' })).toBeVisible();
      await expect(page.getByRole('option', { name: new RegExp(HTML_TITLE) })).toHaveCount(0);
      await expect(page.getByRole('option', { name: /SQLite FTS5 trigram/ }).first()).toBeVisible();
    });

    test('3.2a-4: settings data tab connects/switches/closes the workspace row', async ({
      page,
    }) => {
      await page.addInitScript(installFsAccessMock, {
        files: virtualWorkspaceFiles(),
        rootName: ROOT_NAME,
        mode: 'success',
      });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

      await page.getByRole('button', { name: '設定', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: '設定' });
      await dialog.getByRole('tab', { name: 'データ' }).click();
      await expect(dialog.getByText('ローカルワークスペース')).toBeVisible();
      await dialog.getByRole('button', { name: 'ローカルフォルダを開く…' }).click();

      // Connected: folder name + 切替…/閉じる + read-only state note.
      await expect(dialog.getByText(ROOT_NAME)).toBeVisible();
      await expect(dialog.getByRole('button', { name: '切替…' })).toBeVisible();
      await expect(dialog.getByRole('status')).toContainText('直接保存');
      await expect(
        page.getByRole('button', { name: `接続中のフォルダー ${ROOT_NAME}` }),
      ).toBeVisible();

      // Close from the data tab.
      await dialog.getByRole('button', { name: '閉じる', exact: true }).click();
      await expect(dialog.getByRole('button', { name: 'ローカルフォルダを開く…' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Portable mode の保存範囲' })).toBeVisible();
    });

    test('3.2a-5: 390px/1440px × Dark/Light overflow zero and coarse 44px targets', async ({
      browser,
    }) => {
      const baseUrl = target.url === '/' ? 'http://127.0.0.1:4173/' : target.url;
      for (const viewport of [
        { width: 1440, height: 900 },
        { width: 390, height: 844 },
      ]) {
        for (const theme of ['Dark', 'Light'] as const) {
          const context = await browser.newContext({ viewport });
          const page = await context.newPage();
          await page.addInitScript(installFsAccessMock, {
            files: virtualWorkspaceFiles(),
            rootName: ROOT_NAME,
            mode: 'success',
          });
          await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
          // Narrow viewports open on the list pane (no h1 until selection) — wait for rows.
          await expect(page.getByRole('option').first()).toBeVisible();
          await page.evaluate((next) => {
            document.documentElement.dataset.theme = next;
          }, theme);

          await page.getByRole('button', { name: 'Portable mode の保存範囲' }).click();
          await page
            .getByRole('dialog', { name: 'Portable mode の保存範囲' })
            .getByRole('button', { name: 'ローカルフォルダを開く…' })
            .click();
          const folderChip = page.getByRole('button', {
            name: `接続中のフォルダー ${ROOT_NAME}`,
          });
          await expect(folderChip).toBeVisible();
          expect(
            await measureHorizontalOverflow(page),
            `overflow after connect ${viewport.width}px ${theme}`,
          ).toBe(0);

          // Workspace popover stays inside the viewport with zero horizontal overflow.
          await folderChip.click();
          await expect(
            page.getByRole('dialog', { name: '接続中のワークスペースフォルダー' }),
          ).toBeVisible();
          expect(await measureHorizontalOverflow(page)).toBe(0);
          await page.keyboard.press('Escape');
          await context.close();
        }
      }

      // Coarse-pointer emulation: popover action buttons meet the 44px target size.
      const coarse = await browser.newContext({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
      });
      const page = await coarse.newPage();
      await page.addInitScript(installFsAccessMock, {
        files: virtualWorkspaceFiles(),
        rootName: ROOT_NAME,
        mode: 'success',
      });
      await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('option').first()).toBeVisible();
      expect(
        await page.evaluate(() => window.matchMedia('(pointer: coarse)').matches),
        'coarse pointer emulation is active (hasTouch)',
      ).toBe(true);

      await page.getByRole('button', { name: 'Portable mode の保存範囲' }).click();
      await page
        .getByRole('dialog', { name: 'Portable mode の保存範囲' })
        .getByRole('button', { name: 'ローカルフォルダを開く…' })
        .click();
      const folderChip = page.getByRole('button', { name: `接続中のフォルダー ${ROOT_NAME}` });
      await expect(folderChip).toBeVisible();
      await folderChip.click();
      const wsPop = page.getByRole('dialog', { name: '接続中のワークスペースフォルダー' });
      await expect(wsPop).toBeVisible();
      for (const label of ['別フォルダを開く…', 'フォルダを閉じて Portable に戻る']) {
        const btn = wsPop.getByRole('button', { name: label });
        await expect(btn).toBeVisible();
        const box = await btn.boundingBox();
        expect(box, `${label} has a layout box`).not.toBeNull();
        expect(box?.height, `${label} meets the 44px coarse target`).toBeGreaterThanOrEqual(44);
      }
      expect(await measureHorizontalOverflow(page)).toBe(0);
      await coarse.close();
    });

    test('3.2a-6: zero external requests and no original binaries in IndexedDB', async ({
      page,
    }) => {
      const externalRequests: string[] = [];
      page.on('request', (req) => {
        if (
          /^https?:\/\//i.test(req.url()) &&
          !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(req.url())
        ) {
          externalRequests.push(req.url());
        }
      });
      await page.addInitScript(installFsAccessMock, {
        files: virtualWorkspaceFiles(),
        rootName: ROOT_NAME,
        mode: 'success',
      });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

      await page.getByRole('button', { name: 'Portable mode の保存範囲' }).click();
      await page
        .getByRole('dialog', { name: 'Portable mode の保存範囲' })
        .getByRole('button', { name: 'ローカルフォルダを開く…' })
        .click();
      await expect(
        page.getByRole('button', { name: `接続中のフォルダー ${ROOT_NAME}` }),
      ).toBeVisible();

      // View the image original (blob ObjectURL path) before checking persistence boundaries.
      await page.getByRole('option', { name: new RegExp(IMAGE_TITLE) }).click();
      await expect(page.locator('img.vw-image-media')).toHaveAttribute('src', /^blob:/, {
        timeout: 15000,
      });

      // ADR-16 / REQ-DUAL-03c: original binaries never persist to IndexedDB — in fact
      // Slice 3.2A writes no IndexedDB content at all.
      const dbCount = await page.evaluate(async () => {
        if (!('databases' in indexedDB)) return 0;
        const dbs = await indexedDB.databases();
        return dbs.length;
      });
      expect(dbCount).toBe(0);
      expect(externalRequests).toEqual([]);
    });
  });
}
