---

name: implement-feature
description: Implement a feature or bugfix in mm_webclipviewer using Spec-Driven Development, TDD Red-Green-Refactor, and Dual-Runtime (Tauri 2 + Single-HTML) verification.
---

# Implement Feature Workflow

1. **Locate the Spec**: Find the exact `REQ-*` ID(s) in `docs/product-specs/01-retrospective-requirements.md` or `docs/product-specs/02-additional-requirements.md` and the relevant design doc in `docs/design-docs/`. If a requirement is missing or ambiguous, update the spec first before writing code.
2. **Check Layer Boundaries**: Review `ARCHITECTURE.md`. Confirm whether the change belongs in `core/`, `adapters/`, `state/`, `ui/`, or `src-tauri/crates/webclip-core/`. Never import `@tauri-apps/*` outside `src/adapters/tauri/`.
3. **Red Phase (Failing Test First)**: Write a unit/integration test in `tests/` (or Rust test in `src-tauri/crates/webclip-core/`) citing the `REQ-*` ID. Run it (`pnpm vitest run <file>` or `cargo test`) and confirm it fails for the right reason.
4. **Green Phase (Minimal Implementation)**: Implement the feature cleanly using Neutral Workspace DS v3.14.0 semantic tokens and `BackendPort` abstractions so both Tauri and Single-HTML work seamlessly.
5. **Dual-Runtime Verification**:
   - Run `pnpm check` (Biome + TypeScript + Architecture lint + Vitest + Desktop build + Single-HTML build + Single-HTML purity check + Rust core clippy/test).
   - If UI changed, run `pnpm test:e2e` to verify both Vite preview and `dist-singlehtml/mm-webclipviewer.html` via `file://`.
6. **Review Against Spec**: Re-read the target `REQ-*` acceptance criteria and confirm zero missing edge cases and zero weakened assertions.
