import { chromium } from '@playwright/test';
import os from 'node:os';

const full1259 = `${os.homedir()}/Library/Caches/ms-playwright/chromium-1259/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`;

async function trial(label, opts) {
  try {
    const browser = await chromium.launch(opts);
    const p = await browser.newPage({ viewport: { width: 390, height: 800 } });
    await p.goto('http://127.0.0.1:4173/', { waitUntil: 'domcontentloaded' });
    await p.getByRole('searchbox', { name: '検索' }).waitFor();
    await p.getByRole('button', { name: '設定', exact: true }).click();
    const inp = p.locator('#vw-set-editor-cmd');
    await inp.waitFor();
    await inp.fill('x'.repeat(60));
    await p.waitForTimeout(450);
    const mid = await inp.evaluate((el) => document.activeElement === el);
    await inp.press('End');
    await p.waitForTimeout(350);
    const after = await inp.evaluate((el) => ({ focused: document.activeElement === el, sel: el.selectionStart, scroll: el.scrollLeft }));
    console.log(label, '| midFocus:', mid, '| afterEnd:', JSON.stringify(after));
    await browser.close();
  } catch (e) {
    console.log(label, 'ERROR', String(e).slice(0, 90));
  }
}

await trial('full-chromium-headless', { headless: true, executablePath: full1259 });
console.log('done');
