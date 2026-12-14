# 04. バイブコーディング環境ベストプラクティス調査と設計判断

調査日：2026-12-14

## 1. 一次情報・業界ベストプラクティスの要点

本リポジトリのバイブコーディング（Agentic Engineering）環境は、2025〜2026 年に確立された以下の主要原則を統合して設計した。

### (1) Harness Engineering（OpenAI, Feb 2026）

- **「1,000 ページの巨大 `AGENTS.md`」は失敗する**：コンテキスト枯渇・指示の希釈・陳腐化・機械検証不能を招く。`AGENTS.md` は **約 80〜120 行の地図（目次）** に留め、詳細知識は `docs/` 配下に構造化して漸進的開示（Progressive Disclosure）を行う。
- **リポジトリ内知識を唯一の記録体系（System of Record）にする**：チャットや外部ドキュメントにしかない知識はエージェントにとって存在しないのと同じ。仕様・設計・実行計画（`docs/exec-plans/`）・技術的負債・品質スコア（`docs/QUALITY_SCORE.md`）をバージョン管理する。
- **不変条件をドキュメントではなくコード（カスタムリント）で強制する**：層構造・依存方向・命名規則などをカスタムリントで機械検証し、エラーメッセージ自体に修正手順（Remediation）を埋め込む。
- **エントロピー対策（継続的ガーベジコレクション）**：AI が生むドリフトを放置せず、リンク切れ・仕様乖離を検査する定期メンテナンス手順（`/doc-garden`）を組み込む。

### (2) Claude Code Best Practices（Anthropic, Dec 2026）

- **非決定論的指示 vs 決定論的強制の分離**：
  - ガイドライン（例外があり得る方針）→ `AGENTS.md` / `CLAUDE.md` / `.claude/rules/`（パス限定ロード） / `.claude/skills/`（必要時ロード）。
  - 例外ゼロの規則（自動整形・機密ファイル保護・完了前型検査）→ `.claude/settings.json` の **`PostToolUse` / `Stop` Hooks** および **`permissions.deny`**。
- **エージェントに「自己検証ループ」を与える**：単体テスト・型検査・構造リント・E2E・ビルド終了コードが高速に返るほど自律完了率が跳ね上がる。
- **コンテキスト効率の最適化**：領域固有ルールは `.claude/rules/` の `paths:` フィルタで分離し、定型手順は `.claude/skills/` に切り出す。

### (3) Spec-Driven Development（SDD）＋ TDD with AI Agents（2026）

- 会話任せのバイブコーディングは「見た目はそれっぽいがエッジケースで壊れる」コードを生みやすい。
- **要件 ID（`REQ-*`）付き仕様書 → 失敗するテスト（Red）→ 最小実装（Green）→ リファクタ → 検証** のループをスキル（`/implement-feature`）とテスト規約で定着させる。

### (4) Tauri 2 ＋ React / TypeScript ＋ Single-HTML 固有の最適ツール選定

| 領域                  | 採用技術                                                           | 採用理由（AI 開発適性）                                                                                                          |
| --------------------- | ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| パッケージ管理        | `pnpm`                                                             | 高速・厳格な依存解決・ディスク効率・ロックファイル決定性                                                                         |
| Lint / Format         | **Biome**                                                          | 単一 Rust バイナリ・単一設定ファイル（`biome.json`）で TS/TSX/CSS/JSON を 10〜100 倍高速検査し、エージェントの Hook 遅延を最小化 |
| 型検査                | TypeScript `strict` + `noUncheckedIndexedAccess`                   | 境界バグをコンパイル時に即検出                                                                                                   |
| 単体・結合テスト      | **Vitest** + Testing Library                                       | Vite 設定共有・ミリ秒単位の実行で TDD ループを止めない                                                                           |
| E2E 検証              | **Playwright**                                                     | Vite プレビューと **ビルド済み Single-HTML（`file://`）** の双方を実ブラウザーで自動検証                                         |
| Rust バックエンド構造 | 純粋コア分離（`crates/webclip-core`）＋薄い Tauri 2 シェル         | WebKitGTK 等の重い GUI 依存なしで `cargo clippy` / `cargo test` が数秒で完走し、AI エージェントが Rust ロジックを高速反復できる  |
| Single-HTML ビルド    | `vite-plugin-singlefile`（`--mode singlehtml` 専用）               | Tauri 標準ビルド（`dist/`）とのアセット埋め込み競合を回避しつつ、1 ファイル完全オフライン HTML を常時 CI 保証                    |
| 構造・DS・文書リント  | `scripts/check-architecture.mjs` & `scripts/verify-singlehtml.mjs` | レイヤー逆流、`@tauri-apps/*` 漏洩、UI 内生 HEX 色、Single-HTML 外部参照、Markdown リンク切れを 0.2 秒で機械検知                 |

## 2. 本リポジトリで実際に構築したハーネス一覧

- **知識地図**：`AGENTS.md`、`CLAUDE.md`、`ARCHITECTURE.md`、`docs/{product-specs,design-docs,exec-plans,references}/`、`docs/QUALITY_SCORE.md`
- **決定論的 Hooks & 権限**：`.claude/settings.json`（`.env`/秘密鍵 deny、`PostToolUse` Biome 自動整形、`Stop` `pnpm check:fast` 強制）
- **パス限定ルール**：`.claude/rules/{frontend-ui,dual-runtime,rust-backend,testing}.md`
- **手順スキル**：`.claude/skills/{implement-feature,verify-ui,doc-garden}/SKILL.md`
- **カスタム不変条件ゲート**：`scripts/check-architecture.mjs`、`scripts/verify-singlehtml.mjs`
- **CI パイプライン**：`.github/workflows/ci.yml`（Frontend 全検証＋Dual Build＋Single-HTML Artifact＋Playwright E2E＋Rust Core fmt/clippy/test）
