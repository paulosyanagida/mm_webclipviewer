import { chromium } from '@playwright/test';

// which binary does default headless use?
const browser = await chromium.launch({ headless: true });
const proc = browser.process ? 'n/a' : 'n/a';
const v = await browser.newPage();
const ua = await v.evaluate(() => navigator.userAgent);
console.log('default-headless UA:', ua.slice(0, 80));
await browser.close();

// full chromium new-headless via channel 'chromium'
try {
  const b2 = await chromium.launch({ headless: true, channel: 'chromium' });
  const p2 = await b2.newPage({ viewport: { width: 390, height: 800 } });
  await p2.goto('http://127.0.0.1:4173/', { waitUntil: 'domcontentloaded' });
  await p2.getByRole('searchbox', { name: '検索' }).waitFor();
  await p2.getByRole('button', { name: '設定', exact: true }).click();
  const inp = p2.locator('#vw-set-editor-cmd');
  await inp.waitFor();
  await inp.fill('x'.repeat(60));
  await p2.waitForTimeout(500);
  const mid = await inp.evaluate((el) => ({ focused: document.activeElement === el }));
  await inp.press('End');
  await p2.waitForTimeout(400);
  const after = await inp.evaluate((el) => ({ focused: document.activeElement === el, sel: [el.selectionStart, el.selectionEnd], scroll: el.scrollLeft }));
  console.log('channel-chromium headless mid:', JSON.stringify(mid), 'afterEnd:', JSON.stringify(after));
  await b2.close();
} catch (e) {
  console.log('channel chromium failed:', String(e).slice(0, 120));
}
