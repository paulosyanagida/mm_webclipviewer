import { chromium } from '@playwright/test';
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
await page.addInitScript(() => {
  const orig = window.localStorage.setItem.bind(window.localStorage);
  window.__writes = [];
  window.localStorage.setItem = (k, v) => {
    if (k.includes('settings')) {
      try {
        window.__writes.push({ delay: JSON.parse(v).autoMarkReadDelaySec, auto: JSON.parse(v).autoMarkRead, stack: new Error().stack?.split('\n').slice(2, 5).join(' | ') });
      } catch { /* ignore */ }
    }
    return orig(k, v);
  };
});
await page.goto('http://127.0.0.1:4173/', { waitUntil: 'domcontentloaded' });
await page.getByRole('searchbox', { name: '検索' }).waitFor();
await page.evaluate(() => window.localStorage.clear());
await page.getByRole('button', { name: '設定', exact: true }).click();
await page.getByRole('dialog', { name: '設定' }).waitFor();
await page.locator('#vw-set-autoread').check();
await page.locator('#vw-set-autoread-delay').fill('1');
await page.locator('#vw-set-autoread-delay').press('Enter');
await page.keyboard.press('Escape');
await page.getByRole('dialog', { name: '設定' }).waitFor({ state: 'detached' });
await page.reload({ waitUntil: 'domcontentloaded' });
await page.getByRole('searchbox', { name: '検索' }).waitFor();
await page.waitForTimeout(800);
const writes = await page.evaluate(() => window.__writes);
console.log('writes after reload:', JSON.stringify(writes, null, 1).slice(0, 1200));
const stored = await page.evaluate(() => JSON.parse(window.localStorage.getItem('mm-webclipviewer:settings:v1') ?? '{}'));
console.log('stored delay:', stored.autoMarkReadDelaySec, 'auto:', stored.autoMarkRead);
await browser.close();
