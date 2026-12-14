---

name: doc-garden
description: Audit and synchronize repository documentation (AGENTS.md, ARCHITECTURE.md, docs/QUALITY_SCORE.md, docs/exec-plans/) with the live codebase to prevent documentation drift.
---

# Doc-Gardening Workflow

1. **Mechanical Link & Structure Audit**: Run `pnpm run check:arch` to verify every relative Markdown link across `AGENTS.md`, `CLAUDE.md`, `ARCHITECTURE.md`, and `docs/**/*.md` resolves to an existing file.
2. **Check Active Plans**: Review `docs/exec-plans/active/` and mark completed milestones; move finished plans to `docs/exec-plans/completed/`.
3. **Update Quality Scorecard**: Refresh `docs/QUALITY_SCORE.md` grades based on actual test coverage, implemented `REQ-*` IDs, and known gaps in `docs/exec-plans/tech-debt-tracker.md`.
4. **Prune Context Bloat**: Keep `AGENTS.md` under ~120 lines and `CLAUDE.md` under ~50 lines. Move detailed specifications into `docs/product-specs/` or `docs/design-docs/` and leave concise pointers in `AGENTS.md`.
