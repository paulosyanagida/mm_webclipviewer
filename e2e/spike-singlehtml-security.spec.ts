import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test } from '@playwright/test';
import { buildIsolatedHtmlSrcdoc } from '../src/core/security/htmlIsolation';

/**
 * Phase 0.5 Spike 2 (upgraded to production Phase 2A sanitizer):
 * Single-HTML `file://` Isolation (DOMPurify + remote asset strip + Meta CSP + sandbox=""),
 * Inline Blob Worker (PDF.js worker mechanism), and Storage Capability Probes.
 */

const HOSTILE_CLIP_HTML = `
  <style>@import url("https://evil.invalid/blocked.css"); body { color: #111; font-family: sans-serif; }</style>
  <article id="safe-article">Isolated HTML Content OK</article>
  <script>window.__INNER_SCRIPT_RAN = true; try { window.top.__XSS_PWNED = true; } catch (e) {}</script>
  <img src="https://evil.invalid/pixel.png" onerror="window.top.__XSS_PWNED = true" alt="tracker" />
  <svg onload="window.top.__XSS_PWNED = true"><circle r="4" /></svg>
  <a href="javascript:window.top.__XSS_PWNED=true">bad-link</a>
`;

function escapeHtmlAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

const SANITIZED_SRCDOC = buildIsolatedHtmlSrcdoc(HOSTILE_CLIP_HTML, 'Light');

const SPIKE_HTML = `<!doctype html>
<html lang="ja">
<head>
  <meta charset="utf-8" />
  <title>Phase 0.5 Spike 2 — Single-HTML Security & file:// Probe</title>
</head>
<body>
  <h1 id="title">Spike 2 Harness</h1>
  <iframe
    id="sandbox-clip"
    sandbox=""
    referrerpolicy="no-referrer"
    srcdoc="${escapeHtmlAttr(SANITIZED_SRCDOC)}"
  ></iframe>
  <script>
    window.__SPIKE_PROBES = async function () {
      const results = {
        protocol: location.protocol,
        origin: location.origin,
        hasShowDirectoryPicker: 'showDirectoryPicker' in window,
        localStorageOk: false,
        indexedDbOk: false,
        indexedDbError: null,
        blobWorkerOk: false,
        blobWorkerPayload: null,
        blobWorkerError: null,
      };

      try {
        localStorage.setItem('__spike_probe__', 'ok');
        results.localStorageOk = localStorage.getItem('__spike_probe__') === 'ok';
        localStorage.removeItem('__spike_probe__');
      } catch (err) {
        results.localStorageOk = false;
      }

      try {
        await new Promise((resolve, reject) => {
          const req = indexedDB.open('mm-webclipviewer-spike2', 1);
          req.onupgradeneeded = () => {
            req.result.createObjectStore('kv');
          };
          req.onerror = () => reject(req.error);
          req.onsuccess = () => {
            const db = req.result;
            const tx = db.transaction('kv', 'readwrite');
            tx.objectStore('kv').put('hello-file-idb', 'k1');
            tx.oncomplete = () => {
              const rtx = db.transaction('kv', 'readonly');
              const getReq = rtx.objectStore('kv').get('k1');
              getReq.onsuccess = () => {
                results.indexedDbOk = getReq.result === 'hello-file-idb';
                db.close();
                indexedDB.deleteDatabase('mm-webclipviewer-spike2');
                resolve();
              };
              getReq.onerror = () => reject(getReq.error);
            };
            tx.onerror = () => reject(tx.error);
          };
        });
      } catch (err) {
        results.indexedDbError = String(err);
      }

      // PDF.js inline worker mechanism: Blob URL Worker spawned from self-contained HTML
      try {
        const workerCode = 'self.onmessage = (e) => self.postMessage({ ok: true, pages: 48, echo: e.data });';
        const blob = new Blob([workerCode], { type: 'text/javascript' });
        const workerUrl = URL.createObjectURL(blob);
        const reply = await new Promise((resolve, reject) => {
          const w = new Worker(workerUrl);
          w.onmessage = (ev) => {
            w.terminate();
            URL.revokeObjectURL(workerUrl);
            resolve(ev.data);
          };
          w.onerror = (ev) => {
            w.terminate();
            URL.revokeObjectURL(workerUrl);
            reject(new Error(ev.message || 'worker error'));
          };
          w.postMessage('pdf-ping');
        });
        results.blobWorkerOk = Boolean(reply && reply.ok === true && reply.pages === 48);
        results.blobWorkerPayload = reply;
      } catch (err) {
        results.blobWorkerError = String(err);
      }

      return results;
    };
  </script>
</body>
</html>`;

test.describe('Phase 0.5 Spike 2: Single-HTML file:// Security, CSP & Blob Worker', () => {
  let tmpDir = '';
  let fileUrl = '';

  test.beforeAll(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'webclip-spike2-'));
    const htmlPath = path.join(tmpDir, 'spike2.html');
    writeFileSync(htmlPath, SPIKE_HTML, 'utf8');
    fileUrl = pathToFileURL(htmlPath).href;
  });

  test.afterAll(() => {
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  test('blocks XSS & external tracking in sandbox="" srcdoc iframe and runs inline Blob Worker under file://', async ({
    page,
  }) => {
    const externalRequests: string[] = [];
    page.on('request', (req) => {
      const u = req.url();
      if (u.startsWith('http://') || u.startsWith('https://')) {
        externalRequests.push(u);
      }
    });

    await page.goto(fileUrl, { waitUntil: 'load' });
    await page.waitForTimeout(150);

    // 1. Verify zero XSS escalation and zero external network requests from sandboxed iframe
    const xssPwned = await page.evaluate(
      () => (window as unknown as { __XSS_PWNED?: boolean }).__XSS_PWNED,
    );
    expect(xssPwned).toBeUndefined();
    expect(externalRequests).toEqual([]);

    // 2. Verify safe article content inside sandboxed srcdoc iframe is visible
    const frameText = await page
      .frameLocator('#sandbox-clip')
      .locator('#safe-article')
      .textContent();
    expect(frameText).toBe('Isolated HTML Content OK');

    // 3. Execute file:// capability & inline Blob Worker probes
    const probes = await page.evaluate(() =>
      (
        window as unknown as {
          __SPIKE_PROBES: () => Promise<{
            protocol: string;
            origin: string;
            hasShowDirectoryPicker: boolean;
            localStorageOk: boolean;
            indexedDbOk: boolean;
            indexedDbError: string | null;
            blobWorkerOk: boolean;
            blobWorkerPayload: { ok: boolean; pages: number; echo: string } | null;
            blobWorkerError: string | null;
          }>;
        }
      ).__SPIKE_PROBES(),
    );

    // Log exact empirical Chromium file:// probe values for Spike 2 report
    console.log('[SPIKE-2-PROBES]', JSON.stringify(probes));

    expect(probes.protocol).toBe('file:');
    expect(probes.blobWorkerOk, `Blob Worker error: ${probes.blobWorkerError}`).toBe(true);
    expect(probes.blobWorkerPayload).toEqual({ ok: true, pages: 48, echo: 'pdf-ping' });
  });
});
