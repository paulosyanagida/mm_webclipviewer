#!/usr/bin/env node
/**
 * Claude Code PostToolUse hook: runs Biome check --write only when the edited file
 * is a supported frontend/config file inside this repository.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import process from 'node:process';

const SUPPORTED_EXTS = ['.ts', '.tsx', '.js', '.mjs', '.cjs', '.json', '.css'];

let payload = '';
try {
  payload = readFileSync(0, 'utf8');
} catch {
  process.exit(0);
}

let filePath = '';
try {
  const data = JSON.parse(payload);
  filePath = data?.tool_input?.file_path || '';
} catch {
  process.exit(0);
}

if (!filePath || !existsSync(filePath) || !SUPPORTED_EXTS.some((ext) => filePath.endsWith(ext))) {
  process.exit(0);
}

try {
  execFileSync('pnpm', ['exec', 'biome', 'check', '--write', filePath], { stdio: 'inherit' });
} catch {
  // Formatting errors surface clearly on next check:fast without blocking normal edits
  process.exit(0);
}
