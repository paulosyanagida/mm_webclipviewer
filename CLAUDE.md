# CLAUDE.md

Read [AGENTS.md](./AGENTS.md) first — it is the cross-agent map of this repository, its commands, and its invariants.

## Claude Code Specifics

- **Path-scoped rules** in `.claude/rules/` load automatically when editing matching paths (`frontend-ui.md`, `dual-runtime.md`, `rust-backend.md`, `testing.md`).
- **Skills** in `.claude/skills/` hold repeatable workflows:
  - `/implement-feature`: Spec (`REQ-*`) → Red test → Green implementation → Dual-build verification
  - `/verify-ui`: Playwright E2E + Dark/Light + 1440/1024/390 viewport + Single-HTML `file://` verification
  - `/doc-garden`: Synchronize `docs/`, `ARCHITECTURE.md`, and `docs/QUALITY_SCORE.md` with actual code
- **Deterministic Hooks** in `.claude/settings.json`:
  - `PostToolUse` runs Biome formatting/fixes on edited frontend files.
  - `Stop` runs `pnpm check:fast` (Biome + `tsc --noEmit` + `check:arch`) and blocks completion if any invariant fails.
- **Gotchas**:
  - Single-HTML build uses `vite --mode singlehtml` (`pnpm build:singlehtml`). Do NOT add `vite-plugin-singlefile` to the default Tauri build.
  - Pure Rust domain logic lives in `src-tauri/crates/webclip-core` so `cargo test` and `cargo clippy` run cleanly without WebKitGTK/macOS GUI libraries.
  - Personal local overrides belong in `CLAUDE.local.md` (gitignored).
