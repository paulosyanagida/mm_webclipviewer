#!/usr/bin/env node
/**
 * Mechanical architecture, Dual-Runtime (Tauri + Single-HTML), Neutral Workspace DS,
 * and documentation link invariant checker.
 *
 * Every violation prints a concrete remediation instruction for human developers
 * and AI coding agents.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const ROOT = process.cwd();
const errors = [];

const LAYER_ORDER = [
  { prefix: 'src/core/types', rank: 0, name: 'core/types' },
  { prefix: 'src/core/query', rank: 1, name: 'core/query' },
  { prefix: 'src/core/markdown', rank: 1, name: 'core/markdown' },
  { prefix: 'src/core/security', rank: 1, name: 'core/security' },
  { prefix: 'src/core/undo', rank: 1, name: 'core/undo' },
  { prefix: 'src/core/patch', rank: 1, name: 'core/patch' },
  { prefix: 'src/core/ingest', rank: 1, name: 'core/ingest' },
  { prefix: 'src/core/ports', rank: 2, name: 'core/ports' },
  { prefix: 'src/adapters', rank: 3, name: 'adapters' },
  { prefix: 'src/state', rank: 4, name: 'state' },
  { prefix: 'src/ui', rank: 5, name: 'ui' },
];

function walk(dir, exts, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    if (
      entry === 'node_modules' ||
      entry === 'dist' ||
      entry === 'dist-singlehtml' ||
      entry === 'target' ||
      entry === '.git'
    ) {
      continue;
    }
    const full = path.join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, exts, out);
    else if (exts.some((e) => entry.endsWith(e))) out.push(full);
  }
  return out;
}

function rel(file) {
  return path.relative(ROOT, file).split(path.sep).join('/');
}

function layerOf(relPath) {
  return (
    LAYER_ORDER.find((l) => relPath === l.prefix || relPath.startsWith(`${l.prefix}/`)) ?? null
  );
}

function extractImports(source) {
  const specs = [];
  const re =
    /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const m of source.matchAll(re)) {
    const spec = m[1] || m[2];
    if (spec) specs.push(spec);
  }
  return specs;
}

function resolveRelativeImport(fromFile, spec) {
  if (!spec.startsWith('.')) return null;
  const base = path.resolve(path.dirname(fromFile), spec);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    `${base}.css`,
    path.join(base, 'index.ts'),
    path.join(base, 'index.tsx'),
  ];
  for (const c of candidates) {
    if (existsSync(c) && statSync(c).isFile()) return rel(c);
  }
  return rel(base);
}

// 1. Check TypeScript / TSX architecture & Dual-Runtime boundaries
const tsFiles = walk(path.join(ROOT, 'src'), ['.ts', '.tsx']);
for (const file of tsFiles) {
  const r = rel(file);
  const content = readFileSync(file, 'utf8');
  const fromLayer = layerOf(r);
  const imports = extractImports(content);

  for (const spec of imports) {
    // Rule A: Zero @tauri-apps/* outside src/adapters/tauri/
    if (spec.startsWith('@tauri-apps/') && !r.startsWith('src/adapters/tauri/')) {
      errors.push(
        `[DUAL-RUNTIME] ${r} imports "${spec}".\n` +
          `  Remediation: Move all @tauri-apps/* calls into src/adapters/tauri/ behind BackendPort (src/core/ports/backend.ts) so Single-HTML builds remain 100% Tauri-free.`,
      );
    }

    // Rule B: src/core/** must be pure (no DOM/browser globals via react/tauri/node)
    if (
      r.startsWith('src/core/') &&
      (spec === 'react' || spec.startsWith('react-') || spec.startsWith('node:'))
    ) {
      errors.push(
        `[PURE-CORE] ${r} imports "${spec}".\n` +
          `  Remediation: Keep src/core/** framework-free and runtime-agnostic.`,
      );
    }

    // Rule C: Forward layer dependency check
    const targetRel = resolveRelativeImport(file, spec);
    if (fromLayer && targetRel) {
      const toLayer = layerOf(targetRel);
      if (toLayer && toLayer.rank > fromLayer.rank) {
        errors.push(
          `[LAYER-DIRECTION] ${r} (${fromLayer.name}) imports ${targetRel} (${toLayer.name}).\n` +
            `  Remediation: Dependencies must flow forward only: core/types -> core/query -> core/ports -> adapters -> state -> ui.`,
        );
      }
      // UI should not import concrete adapters directly (use state or ports)
      if (fromLayer.name === 'ui' && targetRel.startsWith('src/adapters/')) {
        errors.push(
          `[ADAPTER-LEAK] ${r} directly imports adapter ${targetRel}.\n` +
            `  Remediation: Access backend operations through src/state/ or BackendPort, never concrete adapters.`,
        );
      }
    }
  }
}

// 2. Check Neutral Workspace DS token compliance in src/ui/** (no raw hex colors)
const uiFiles = walk(path.join(ROOT, 'src', 'ui'), ['.ts', '.tsx', '.css']);
const hexColorRe = /#[0-9a-fA-F]{3,8}\b/g;
for (const file of uiFiles) {
  const r = rel(file);
  const lines = readFileSync(file, 'utf8').split('\n');
  lines.forEach((line, idx) => {
    if (line.includes('ds-exempt:')) return;
    // Ignore URL hashes / fragment identifiers like href="#mark-" or id selectors in CSS
    const stripped = line
      .replace(/href\s*=\s*["'`][^"'`]*["'`]/g, '')
      .replace(/#[a-zA-Z_-][a-zA-Z0-9_-]*/g, '');
    const matches = stripped.match(hexColorRe);
    if (matches) {
      errors.push(
        `[DS-TOKEN] ${r}:${idx + 1} contains raw hex color (${matches.join(', ')}).\n` +
          `  Remediation: Replace raw hex colors with Neutral Workspace DS v3.14.0 semantic CSS variables from src/styles/tokens.css (e.g., var(--surface-base), var(--text-primary)).`,
      );
    }
  });
}

// 3. Check Markdown internal link integrity across AGENTS.md, CLAUDE.md, ARCHITECTURE.md, docs/
const docFiles = [
  ...['AGENTS.md', 'CLAUDE.md', 'ARCHITECTURE.md', 'README.md']
    .map((f) => path.join(ROOT, f))
    .filter(existsSync),
  ...walk(path.join(ROOT, 'docs'), ['.md']),
];
const mdLinkRe = /\[[^\]]+\]\(([^)#]+)(?:#[^)]+)?\)/g;
for (const file of docFiles) {
  const r = rel(file);
  const content = readFileSync(file, 'utf8').replace(/```[\s\S]*?```/g, '');
  for (const m of content.matchAll(mdLinkRe)) {
    const target = m[1].trim();
    if (!target || /^(https?:|mailto:|file:|#)/.test(target)) continue;
    const resolved = path.resolve(path.dirname(file), target);
    if (!existsSync(resolved)) {
      errors.push(
        `[DOC-LINK] ${r} has broken link "${target}".\n` +
          `  Remediation: Fix the link path or create the referenced document so the repository knowledge map stays accurate.`,
      );
    }
  }
}

if (errors.length > 0) {
  console.error(`\nArchitecture & invariant check failed (${errors.length} violation(s)):\n`);
  for (const err of errors) console.error(`- ${err}\n`);
  process.exit(1);
}

console.log(
  `Architecture check passed (${tsFiles.length} TS files, ${uiFiles.length} UI files, ${docFiles.length} doc files verified).`,
);
