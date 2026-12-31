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

const ROOT_NAME = 'WritableWsE2E';
const HTML_TITLE = 'E2E 書込みワークスペース記事';
const PNG_BYTES = [
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0,
  0, 144, 119, 83, 222, 0, 0, 0, 12, 73, 68, 65, 84, 120, 156, 99, 96, 96, 96, 0, 0, 0, 4, 0, 1,
  246, 23, 56, 85, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
];
const PDF_BYTES = [0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 9, 8, 7, 6, 5, 4, 3, 2];

function seedFiles(): Record<string, string | number[]> {
  const htmlDir = 'clips/2026/10/31/wc-w2e00000-0001-ws-write/';
  const catalog = [
    JSON.stringify({
      schema: 1,
      id: 'wc-w2e00000-0001',
      title: HTML_TITLE,
      url: 'https://ws.example/write',
      host: 'ws.example',
      format: 'html',
      path: htmlDir,
      file_stem: 'ws-write',
      saved_at: '2026-10-31T00:00:00Z',
      updated_at: '2026-10-31T00:00:00Z',
      size_bytes: 1024,
      excerpt: '書込み検証',
    }),
    '',
  ].join('\n');
  const state = JSON.stringify({
    schema: 1,
    collections: [
      { id: 'unsorted', name: '未分類', parent_id: null, sort_order: 0, is_system: true },
      { id: 'dev', name: '研究', parent_id: null, sort_order: 1, is_system: false },
    ],
    items: {},
    item_links: [],
  });
  return {
    'catalog.jsonl': catalog,
    'workspace-state.json': state,
    [`${htmlDir}article.md`]: '書込みワークスペースの本文。',
    [`${htmlDir}original.html`]: `<article><h1>${HTML_TITLE}</h1></article>`,
  };
}

/**
 * Writable strict-receiver `showDirectoryPicker` mock: the tree is mutable, writes commit
 * on writable close(), and `window.__vfsTest` exposes assertion/mutation hooks for the
 * reconnect persistence proof — the real `~/Webclip` is never touched.
 */
function installWritableFsMock(args: {
  files: Record<string, string | number[]>;
  rootName: string;
}): void {
  const tree: Record<string, unknown> = {};
  for (const [p, content] of Object.entries(args.files)) {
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
  const isDirNode = (e: unknown) => e !== null && typeof e === 'object' && !Array.isArray(e);
  const makeFile = (name: string, dirNode: Record<string, unknown>) => ({
    name,
    getFile: () => {
      const content = dirNode[name];
      if (typeof content !== 'string' && !Array.isArray(content)) {
        return Promise.reject(notFound(name));
      }
      return Promise.resolve(
        new File(
          [Array.isArray(content) ? new Uint8Array(content as number[]) : (content as string)],
          name,
          {
            type: name.endsWith('.png') ? 'image/png' : 'text/plain',
          },
        ),
      );
    },
    createWritable: () => {
      const chunks: (string | Uint8Array | Blob)[] = [];
      let closed = false;
      return Promise.resolve({
        write(data: string | Uint8Array | Blob) {
          if (closed) return Promise.reject(new Error('closed'));
          chunks.push(data);
          return Promise.resolve();
        },
        async close() {
          closed = true;
          const parts: BlobPart[] = [];
          for (const c of chunks) {
            if (typeof c === 'string') parts.push(c);
            else if (c instanceof Uint8Array) parts.push(c.slice().buffer as ArrayBuffer);
            else parts.push(await c.arrayBuffer());
          }
          const bytes = new Uint8Array(await new Blob(parts).arrayBuffer());
          const text = new TextDecoder().decode(bytes);
          const roundTrip = new TextEncoder().encode(text);
          const isText =
            bytes.length === roundTrip.length && bytes.every((b, i) => b === roundTrip[i]);
          dirNode[name] = isText ? text : [...bytes];
        },
        abort() {
          chunks.length = 0;
          closed = true;
          return Promise.resolve();
        },
      });
    },
  });
  const makeDir = (name: string, node: Record<string, unknown>): unknown => ({
    name,
    getDirectoryHandle: (n: string, opts?: { create?: boolean }) => {
      const e = node[n];
      if (isDirNode(e)) return Promise.resolve(makeDir(n, e as Record<string, unknown>));
      if (e !== undefined) return Promise.reject(notFound(n));
      if (opts?.create) {
        const created: Record<string, unknown> = {};
        node[n] = created;
        return Promise.resolve(makeDir(n, created));
      }
      return Promise.reject(notFound(n));
    },
    getFileHandle: (n: string, opts?: { create?: boolean }) => {
      const e = node[n];
      if (typeof e === 'string' || Array.isArray(e)) {
        return Promise.resolve(makeFile(n, node));
      }
      if (e !== undefined) return Promise.reject(notFound(n));
      if (opts?.create) {
        node[n] = '';
        return Promise.resolve(makeFile(n, node));
      }
      return Promise.reject(notFound(n));
    },
    removeEntry: (n: string, opts?: { recursive?: boolean }) => {
      const e = node[n];
      if (e === undefined) return Promise.reject(notFound(n));
      if (isDirNode(e) && opts?.recursive !== true && Object.keys(e as object).length > 0) {
        return Promise.reject(new Error('directory not empty'));
      }
      delete node[n];
      return Promise.resolve();
    },
  });
  window.showDirectoryPicker = function picker(this: unknown) {
    if (this !== window) throw new TypeError('Illegal invocation');
    return Promise.resolve(makeDir(args.rootName, tree));
  } as NonNullable<typeof window.showDirectoryPicker>;

  const walk = (rel: string): { parent: Record<string, unknown>; leaf: string } | null => {
    const parts = rel.split('/').filter(Boolean);
    let node = tree as Record<string, unknown>;
    for (const seg of parts.slice(0, -1)) {
      const e = node[seg];
      if (!isDirNode(e)) return null;
      node = e as Record<string, unknown>;
    }
    return { parent: node, leaf: parts[parts.length - 1] ?? '' };
  };
  (window as unknown as { __vfsTest: unknown }).__vfsTest = {
    readText(rel: string) {
      const found = walk(rel);
      if (!found) return null;
      const e = found.parent[found.leaf];
      return typeof e === 'string' ? e : null;
    },
    writeExternal(rel: string, content: string) {
      const parts = rel.split('/').filter(Boolean);
      let node = tree as Record<string, unknown>;
      for (const seg of parts.slice(0, -1)) {
        if (!isDirNode(node[seg])) node[seg] = {};
        node = node[seg] as Record<string, unknown>;
      }
      node[parts[parts.length - 1] as string] = content;
    },
    listFiles() {
      const out: string[] = [];
      const rec = (n: Record<string, unknown>, prefix: string) => {
        for (const [k, v] of Object.entries(n)) {
          const rel = prefix ? `${prefix}/${k}` : k;
          if (isDirNode(v)) rec(v as Record<string, unknown>, rel);
          else out.push(rel);
        }
      };
      rec(tree, '');
      return out.sort();
    },
  };
}

async function connectWorkspace(page: import('@playwright/test').Page): Promise<void> {
  await page.getByRole('button', { name: 'Portable mode の保存範囲' }).click();
  await page
    .getByRole('dialog', { name: 'Portable mode の保存範囲' })
    .getByRole('button', { name: 'ローカルフォルダを開く…' })
    .click();
  await expect(page.getByRole('button', { name: `接続中のフォルダー ${ROOT_NAME}` })).toBeVisible();
}

async function vfsRead(page: import('@playwright/test').Page, rel: string): Promise<string | null> {
  return page.evaluate(
    ([p]) =>
      (
        window as unknown as { __vfsTest: { readText(x: string): string | null } }
      ).__vfsTest.readText(p as string),
    [rel],
  );
}

async function vfsList(page: import('@playwright/test').Page): Promise<string[]> {
  return page.evaluate(() =>
    (window as unknown as { __vfsTest: { listFiles(): string[] } }).__vfsTest.listFiles(),
  );
}

for (const target of TARGETS) {
  test.describe(`Phase 3.2B workspace write — ${target.name}`, () => {
    test('3.2b-1: import PDF/PNG → companions/state → close → reconnect keeps everything', async ({
      page,
    }) => {
      await page.addInitScript(installWritableFsMock, { files: seedFiles(), rootName: ROOT_NAME });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      await connectWorkspace(page);

      // ---- import a PDF through the dialog ----
      await page.keyboard.press('?');
      await page
        .getByRole('dialog', { name: 'コマンドパレット' })
        .getByRole('option', { name: /クリップを取り込む/ })
        .click();
      const importDialog = page.getByRole('dialog', { name: 'クリップを取り込む' });
      await expect(importDialog).toBeVisible();
      // Workspace mode: the portable-only session warning must NOT appear.
      await expect(importDialog).not.toContainText('セッション限定');
      await importDialog.getByRole('tab', { name: 'ローカルファイル' }).click();
      await importDialog.getByLabel('取り込むローカルファイルを選択').setInputFiles({
        name: 'paper.pdf',
        mimeType: 'application/pdf',
        buffer: Buffer.from(new Uint8Array(PDF_BYTES)),
      });
      await importDialog.locator('#vw-import-title').fill('E2E PDF 論文');
      await importDialog.getByRole('button', { name: '取り込む', exact: true }).click();
      await expect(importDialog).toBeHidden();
      await expect(page.getByRole('option', { name: /E2E PDF 論文/ })).toBeVisible();

      // ---- import a PNG image ----
      await page.keyboard.press('?');
      await page
        .getByRole('dialog', { name: 'コマンドパレット' })
        .getByRole('option', { name: /クリップを取り込む/ })
        .click();
      await expect(importDialog).toBeVisible();
      await importDialog.getByRole('tab', { name: 'ローカルファイル' }).click();
      await importDialog.getByLabel('取り込むローカルファイルを選択').setInputFiles({
        name: 'photo.png',
        mimeType: 'image/png',
        buffer: Buffer.from(new Uint8Array(PNG_BYTES)),
      });
      await importDialog.locator('#vw-import-title').fill('E2E PNG 写真');
      await importDialog.getByRole('button', { name: '取り込む', exact: true }).click();
      await expect(importDialog).toBeHidden();

      // PNG displays from the folder original through a blob: URL.
      await page.getByRole('option', { name: /E2E PNG 写真/ }).click();
      const docImage = page.locator('.vw-image-media').first();
      await expect(docImage).toBeVisible();
      await expect(docImage).toHaveAttribute('src', /^blob:/);

      // ---- companions + state mutations on the seed clip ----
      await page.getByRole('option', { name: new RegExp(HTML_TITLE) }).click();
      await page.getByRole('button', { name: 'メモタブ' }).click();
      const noteEditor = page.locator('[data-testid="note-editor-cm6"] .cm-content').first();
      await noteEditor.click();
      await page.keyboard.type('E2E 永続メモ本文');
      // NoteEditor autosaves on a debounce — allow the flush before moving on.
      await page.waitForTimeout(1500);

      // Manual quote through the inserter, in a non-primary 12th color (teal).
      await page.getByRole('button', { name: '引用タブ' }).click();
      await page.getByRole('button', { name: 'ここに手動引用を挿入' }).first().click();
      await page.getByRole('textbox', { name: '手動引用を入力' }).fill('E2E 永続引用テキスト');
      await page.getByRole('button', { name: '新規引用で全12色を表示' }).click();
      await page.getByRole('button', { name: '新規引用の色: 緑' }).click();
      await page.getByRole('button', { name: '追加', exact: true }).click();
      const quotesAside = page.getByRole('complementary', { name: /インスペクター: 引用/ });
      await expect(quotesAside).toContainText('E2E 永続引用テキスト');

      await page.getByRole('button', { name: '情報タブ' }).click();
      await page.getByRole('button', { name: 'タグを追加' }).click();
      await page.getByRole('textbox', { name: 'タグを検索または作成' }).fill('e2e-tag');
      await page.keyboard.press('Enter');
      await expect(page.locator('.vw-info-tag').filter({ hasText: 'e2e-tag' })).toBeVisible();

      // Collection move through the info-tab dropdown.
      await page.locator('#vw-info-col-select').selectOption('研究');
      await expect(page.locator('#vw-info-col-select')).toHaveValue('研究');

      // ---- disconnect (Portable復帰) then reconnect to the same folder ----
      await page.getByRole('button', { name: `接続中のフォルダー ${ROOT_NAME}` }).click();
      await page
        .getByRole('dialog', { name: '接続中のワークスペースフォルダー' })
        .getByRole('button', { name: 'フォルダを閉じて Portable に戻る' })
        .click();
      await expect(page.getByRole('button', { name: 'Portable mode の保存範囲' })).toBeVisible();

      await connectWorkspace(page);

      // ---- everything persisted ----
      await expect(page.getByRole('option', { name: /E2E PDF 論文/ })).toBeVisible();
      await expect(page.getByRole('option', { name: /E2E PNG 写真/ })).toBeVisible();
      await page.getByRole('option', { name: new RegExp(HTML_TITLE) }).click();
      await page.getByRole('button', { name: 'メモタブ' }).click();
      await expect(page.locator('[data-testid="note-editor-cm6"]').first()).toContainText(
        'E2E 永続メモ本文',
      );
      await page.getByRole('button', { name: '引用タブ' }).click();
      await expect(page.getByRole('complementary', { name: /インスペクター: 引用/ })).toContainText(
        'E2E 永続引用テキスト',
      );
      await page.getByRole('button', { name: '情報タブ' }).click();
      await expect(page.getByRole('complementary').first()).toContainText('e2e-tag');
      await expect(page.locator('#vw-info-col-select')).toHaveValue('研究');

      // Disk-level: PDF original exists inside clips/ tree.
      const files = await vfsList(page);
      expect(files.some((f) => /clips\/\d{4}\/\d{2}\/\d{2}\/.*\/original\.pdf$/.test(f))).toBe(
        true,
      );
      expect(files.some((f) => /clips\/\d{4}\/\d{2}\/\d{2}\/.*\/original\.png$/.test(f))).toBe(
        true,
      );
    });

    test('3.2b-2: external rewrite of workspace-state.json surfaces an error and stays intact', async ({
      page,
    }) => {
      await page.addInitScript(installWritableFsMock, { files: seedFiles(), rootName: ROOT_NAME });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(target.url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      await connectWorkspace(page);

      // Establish the state file through a first mutation, then externally rewrite it.
      await page.getByRole('option', { name: new RegExp(HTML_TITLE) }).click();
      await page.locator('button.vw-ib.is-fav').click();
      await page.waitForTimeout(400);
      await page.evaluate(() => {
        (
          window as unknown as { __vfsTest: { writeExternal(r: string, c: string): void } }
        ).__vfsTest.writeExternal(
          'workspace-state.json',
          '{"schema":1,"updated_at":"2099-01-01T00:00:00Z","collections":[],"items":{},"item_links":[]}',
        );
      });

      // The next mutation must fail with the conflict error toast.
      await page.locator('button.vw-ib.is-fav').click();
      await expect(
        page.getByRole('alert').filter({ hasText: /外部（Desktop 等）で変更/ }),
      ).toBeVisible();

      // External bytes are not clobbered.
      const disk = await vfsRead(page, 'workspace-state.json');
      expect(disk).toContain('2099');
    });

    test('3.2b-3: no horizontal overflow 390/1440 × Dark/Light, zero external requests', async ({
      page,
    }) => {
      const externalRequests: string[] = [];
      page.on('request', (req) => {
        const u = req.url();
        if (
          !u.startsWith('http://localhost') &&
          !u.startsWith('http://127.0.0.1') &&
          !u.startsWith('file://') &&
          !u.startsWith('data:') &&
          !u.startsWith('blob:')
        ) {
          externalRequests.push(u);
        }
      });
      await page.addInitScript(installWritableFsMock, { files: seedFiles(), rootName: ROOT_NAME });
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 900 });
        await page.goto(target.url, { waitUntil: 'domcontentloaded' });
        await connectWorkspace(page);
        for (const theme of ['Dark', 'Light']) {
          await page.evaluate((t) => {
            document.documentElement.dataset.theme = t.toLowerCase();
          }, theme);
          const overflow = await page.evaluate(() => {
            const doc = document.documentElement;
            return Math.max(0, doc.scrollWidth - doc.clientWidth);
          });
          expect(overflow, `overflow at ${width}/${theme}`).toBeLessThanOrEqual(0);
        }
      }
      expect(externalRequests).toEqual([]);
    });
  });
}
