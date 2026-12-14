---

paths:

- "src-tauri/**/*"

---

# Rust Backend & Tauri 2 Rules

1. **Pure Core Crate First**: Put all domain types, `catalog.jsonl` I/O, SQLite (`state.db` / `index.db` FTS5 trigram), Markdown serialization, and Raindrop sync logic in `src-tauri/crates/webclip-core`. Keep `src-tauri/src/` as a thin Tauri IPC wrapper.
2. **SQLite Hygiene**: Always initialize connections with `PRAGMA journal_mode = WAL;`, `PRAGMA synchronous = NORMAL;`, and `PRAGMA foreign_keys = ON;`. Use parameterized queries exclusively.
3. **FTS5 Short-Query Fallback**: `tokenize='trigram'` ignores 1-2 character terms; always route tokens with `< 3` Unicode scalar values to a safe escaped `LIKE` fallback.
4. **Atomic Writes & Path Safety**: Write `catalog.jsonl` and companion `.md` files via sibling temp file + `sync_all` + atomic `rename`. Canonicalize and validate all clip paths against the configured Webclip root to prevent path traversal.
5. **Secrets & Errors**: Never log or persist Raindrop OAuth/API tokens in SQLite or JSON; use OS keychain (`keyring`). Return structured domain error enums (`thiserror`)—no `.unwrap()` / `.expect()` in production paths.
6. **Quality Gate**: Run `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, and `cargo test` inside `src-tauri/crates/webclip-core`.
