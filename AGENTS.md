# AGENTS.md — mm_webclipviewer

Local-first **Webclip Viewer** built as a dual-target application from one TypeScript/React codebase:

1. **Desktop App**: Tauri 2 (Rust `mm-webclip-core` + SQLite WAL/FTS5 trigram) + React 19 / TypeScript / Vite
2. **Single-HTML App**: Self-contained standalone `.html` (`vite-plugin-singlefile`, zero external assets, `file://` runnable)

This file is a **map, not an encyclopedia**. Follow the links below for deep specifications.

## System of Record (`docs/`)

- **Architecture & Layer Rules**: [ARCHITECTURE.md](./ARCHITECTURE.md)
- **Requirements (SSOT)**: [docs/product-specs/index.md](./docs/product-specs/index.md)
  - Retrospective UI/UX spec (`mm_2.0_ui` v3.14.0): [docs/product-specs/01-retrospective-requirements.md](./docs/product-specs/01-retrospective-requirements.md)
  - Additional spec (Dual Runtime, Storage, Ingest, Raindrop Sync, NFR): [docs/product-specs/02-additional-requirements.md](./docs/product-specs/02-additional-requirements.md)
- **Technical Designs**: [docs/design-docs/index.md](./docs/design-docs/index.md)
  - Product Decisions (ADR-01..10): [docs/design-docs/05-decisions-adr.md](./docs/design-docs/05-decisions-adr.md)
  - Search Truth Table & Conformance: [docs/design-docs/06-search-contract.md](./docs/design-docs/06-search-contract.md)
- **Active Development Plan**: [docs/exec-plans/active/00-master-development-plan.md](./docs/exec-plans/active/00-master-development-plan.md)
- **Design System Reference (Neutral Workspace DS v3.14.0 + ADR-01)**: [docs/references/design-system-tokens-v3.14.md](./docs/references/design-system-tokens-v3.14.md)
- **Quality Scorecard**: [docs/QUALITY_SCORE.md](./docs/QUALITY_SCORE.md)

## Commands (Verification Loops)

```sh
pnpm install               # Install frontend & verification dependencies
pnpm dev                   # Run Vite dev server (browser/SingleHTML runtime adapter)
pnpm check:fast            # Fast gate: biome + tsc + architecture/DS/doc invariants
pnpm test                  # Vitest unit & component tests (single file: pnpm vitest run <path>)
pnpm build                 # Standard Vite build -> dist/ (for Tauri 2 desktop)
pnpm build:singlehtml      # Standalone single-HTML build -> dist-singlehtml/mm-webclipviewer.html
pnpm check:singlehtml      # Verify single-HTML has zero external asset dependencies
pnpm check:rust            # Rust core clippy (-D warnings) + cargo test (mm-webclip-core)
pnpm test:e2e              # Playwright E2E against both Vite preview AND built Single-HTML file://
pnpm check                 # Full verification gate (all of the above except browser E2E)
pnpm check:all             # Full verification gate INCLUDING Playwright E2E
```

## Non-Negotiable Invariants (Mechanically Enforced)

1. **Dual-Runtime Boundary (`REQ-DUAL-01`)**: Never import `@tauri-apps/*` outside `src/adapters/tauri/`. All UI/state/domain code talks exclusively to `BackendPort` (`src/core/ports/backend.ts`). Enforced by `scripts/check-architecture.mjs`.
2. **Forward Layer Direction**: `src/core/types` → `src/core/query` → `src/core/ports` → `src/adapters` → `src/state` → `src/ui`. No upward or reverse imports.
3. **Neutral Workspace DS v3.14.0 (`REQ-DS-01`)**: Never write raw hex colors in `src/ui/**`. Use semantic CSS custom properties from `src/styles/tokens.css`. Keep pure achromatic `C=0` surfaces, `Active/Selected > Hover > Default` priority, and zero density axis.
4. **Single-HTML Purity (`REQ-DUAL-02`)**: Never activate `vite-plugin-singlefile` in the Tauri build (`dist/`), and never allow external `<script src>`, `<link href>`, or webfont URLs in `dist-singlehtml/mm-webclipviewer.html`.
5. **No Weakening Assertions**: Never loosen tests, lint rules, or `check-architecture.mjs` to make a failure pass. Fix the code, or update the spec + test together when requirements intentionally change.
6. **Spec-First & Test-First**: For any non-trivial feature, cite the `REQ-*` ID from `docs/product-specs/`, write a failing test first, implement the minimal solution, and run `pnpm check` (plus `pnpm test:e2e` for UI changes) before claiming completion.
7. **Human-Readable Local SSOT**: `index.db` and `cache/` are always reconstructable derivatives. Never store Raindrop tokens in `state.db`, JSON, or logs.

## Agent Workflow Entrypoints

- Path-scoped rules: `.claude/rules/` (`frontend-ui.md`, `dual-runtime.md`, `rust-backend.md`, `testing.md`)
- Reusable procedures: `.claude/skills/` (`implement-feature`, `verify-ui`, `doc-garden`)
- Deterministic hooks & secret deny rules: `.claude/settings.json`
