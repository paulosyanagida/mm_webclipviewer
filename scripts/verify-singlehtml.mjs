#!/usr/bin/env node
/**
 * Verifies that dist-singlehtml/mm-webclipviewer.html is a genuinely self-contained
 * Single-HTML application (REQ-DUAL-02):
 *  - Exists and is non-empty
 *  - Zero external <script src="..."> or <link href="..."> stylesheet/preload references
 *  - Zero Tauri runtime invoke leakage
 *  - Within reasonable single-file size budget
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const ROOT = process.cwd();
const OUT_FILE = path.join(ROOT, 'dist-singlehtml', 'mm-webclipviewer.html');
const MAX_BYTES = 5 * 1024 * 1024; // 5 MiB ceiling for core single-HTML bundle (adjust via spec when PDF.js/EPUB embedded)

if (!existsSync(OUT_FILE)) {
  console.error(`[SINGLEHTML] Missing artifact: ${OUT_FILE}. Run "pnpm build:singlehtml" first.`);
  process.exit(1);
}

const html = readFileSync(OUT_FILE, 'utf8');
const bytes = statSync(OUT_FILE).size;
const errors = [];

if (!/^<!doctype html>/i.test(html.trimStart())) {
  errors.push('File does not start with <!doctype html>.');
}

const externalScript = html.match(/<script\b[^>]*\bsrc\s*=/gi);
if (externalScript) {
  errors.push(`Found external <script src=...> tag(s): ${externalScript.join(', ')}`);
}

const externalLink = html.match(/<link\b[^>]*\bhref\s*=\s*["'](?!(?:data:|#))[^"']+["']/gi);
if (externalLink) {
  errors.push(`Found external <link href=...> tag(s): ${externalLink.join(', ')}`);
}

if (html.includes('__TAURI_INTERNALS__') || html.includes('@tauri-apps/api')) {
  errors.push(
    'Found Tauri runtime reference inside Single-HTML bundle. Keep Tauri imports isolated in src/adapters/tauri/.',
  );
}

if (bytes > MAX_BYTES) {
  errors.push(
    `Bundle size ${(bytes / 1024).toFixed(1)} KiB exceeds budget ${(MAX_BYTES / 1024).toFixed(1)} KiB.`,
  );
}

if (errors.length > 0) {
  console.error('\nSingle-HTML verification failed:');
  for (const e of errors) console.error(`- ${e}`);
  process.exit(1);
}

console.log(
  `Single-HTML check passed: ${path.relative(ROOT, OUT_FILE)} (${(bytes / 1024).toFixed(1)} KiB, 0 external assets).`,
);
