#!/usr/bin/env node
import { existsSync, renameSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const dir = path.join(process.cwd(), 'dist-singlehtml');
const src = path.join(dir, 'index.html');
const dst = path.join(dir, 'mm-webclipviewer.html');

if (!existsSync(src)) {
  console.error(`Expected Single-HTML output at ${src}, but it was not generated.`);
  process.exit(1);
}
renameSync(src, dst);
console.log(`Single-HTML artifact ready: ${path.relative(process.cwd(), dst)}`);
