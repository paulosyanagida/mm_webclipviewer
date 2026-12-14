# mm_webclipviewer — Webclip Viewer

ローカル正本データ（`~/Webclip`: `clips/`・`catalog.jsonl`・`state.db`・`index.db`）と Raindrop.io 双方向同期を扱う、**Neutral Workspace DS v3.14.0** 準拠の Webclip 閲覧・整理クライアント。

単一の React / TypeScript コードベースから、以下の **2 つの配布形態** を第一級ターゲットとしてビルドできる：

1. **Tauri 2 デスクトップアプリ**（Rust `webclip-core` ＋ SQLite WAL / FTS5 trigram ＋ ネイティブ FS / Keychain）
2. **Single-HTML スタンドアロンアプリ**（`dist-singlehtml/mm-webclipviewer.html` — 外部資産ゼロ・`file://` 単独起動可能）

## クイックスタート

```sh
pnpm install
pnpm dev                   # 開発サーバー起動
pnpm check                 # Lint・型・構造不変条件・単体テスト・Dual Build・Single-HTML検証・Rust core テスト
pnpm test:e2e              # Playwright E2E（Vite プレビュー ＋ Single-HTML file:// 双方）
pnpm build:singlehtml      # dist-singlehtml/mm-webclipviewer.html を生成
```

## ドキュメント正本

- エージェント／開発者入口マップ：[AGENTS.md](./AGENTS.md)
- アーキテクチャと層境界：[ARCHITECTURE.md](./ARCHITECTURE.md)
- 要件定義（遡行要件＋追加要件）：[docs/product-specs/index.md](./docs/product-specs/index.md)
- 技術設計書（デュアル実行・データスキーマ・Raindrop 同期・バイブコーディング環境調査）：[docs/design-docs/index.md](./docs/design-docs/index.md)
- マスター開発計画：[docs/exec-plans/active/00-master-development-plan.md](./docs/exec-plans/active/00-master-development-plan.md)
- 品質スコアカード：[docs/QUALITY_SCORE.md](./docs/QUALITY_SCORE.md)
