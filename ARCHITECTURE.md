# ARCHITECTURE.md

Webclip Viewer（`mm_webclipviewer`）のレイヤー構成・依存方向・デュアルランタイム境界の正本マップ。
このドキュメントに記された境界は [`scripts/check-architecture.mjs`](./scripts/check-architecture.mjs) により機械検証される。

## 1. 全体構成（Hexagonal / Ports & Adapters）

単一の React + TypeScript + Neutral Workspace DS フロントエンドから **Tauri 2 デスクトップ** と **Single-HTML スタンドアロン** の 2 ターゲットを生成するため、ドメイン・UI とプラットフォーム I/O を `BackendPort` で厳格に分離する。

```text
┌─────────────────────────────────────────────────────────────────────────┐
│  src/ui/          React コンポーネント・Neutral Workspace DS v3.14.0     │
│       │           (HEX直書き禁止・@tauri-apps/* 直接import禁止)          │
│       ▼                                                                 │
│  src/state/       アプリ状態・Undo(20段)・キーボード・非同期コントローラー │
│       │                                                                 │
│       ▼                                                                 │
│  src/adapters/    ランタイム別実装 (runtime.ts がビルド/起動時に選択)     │
│   ├─ tauri/       Tauri 2 IPC ラッパー (唯一 @tauri-apps/* import 許可)  │
│   ├─ memory/      Single-HTML Portable mode: snapshot/in-memory adapter  │
│   └─ singlehtml/  (Phase 3.2) Chromium Workspace mode FS Access adapter  │
│       │ implements                                                      │
│       ▼                                                                 │
│  src/core/ports/  BackendPort インターフェース & RuntimeCapabilities     │
│       │                                                                 │
│       ▼                                                                 │
│  src/core/query/  検索クエリパーサー・フィルタ・ソート・MD シリアライザー  │
│       │                                                                 │
│       ▼                                                                 │
│  src/core/types/  ドメイン型定義 (Framework-free / Pure TypeScript)      │
└─────────────────────────────────────────────────────────────────────────┘
        │ (Desktop build のみ IPC 接続)
        ▼
┌─────────────────────────────────────────────────────────────────────────┐
│  src-tauri/                                                             │
│   ├─ src/                 薄い Tauri v2 シェル・コマンド登録・Capabilities│
│   └─ crates/webclip-core/ 純粋 Rust ドメインクレート (GUI非依存)          │
│       ├─ catalog.rs       catalog.jsonl 読み書き・原子置換               │
│       ├─ db.rs            state.db & index.db (SQLite WAL + FTS5 trigram)│
│       ├─ markdown.rs      _quotation.md / _note.md 往復パーサー          │
│       ├─ ingest.rs        inbox 監視・取り込み・HTML サニタイズ          │
│       └─ raindrop.rs      Raindrop REST API v1 差分同期・3-way 競合検知  │
└─────────────────────────────────────────────────────────────────────────┘
```

## 2. 依存方向ルール（前方単方向のみ許可）

| Rank | レイヤー         | 許可される import 先                                    | 禁止事項                                          |
| ---- | ---------------- | ------------------------------------------------------- | ------------------------------------------------- |
| 0    | `src/core/types` | 同レイヤーのみ                                          | React / DOM / Node / `@tauri-apps/*`              |
| 1    | `src/core/query` | `core/types`                                            | React / DOM / Node / `@tauri-apps/*`              |
| 2    | `src/core/ports` | `core/types`, `core/query`                              | 具体アダプター / `@tauri-apps/*`                  |
| 3    | `src/adapters`   | `core/*`（`adapters/tauri/` のみ `@tauri-apps/*` 許可） | `state`, `ui`                                     |
| 4    | `src/state`      | `core/*`, `adapters/runtime`                            | `ui`, `@tauri-apps/*`                             |
| 5    | `src/ui`         | `core/types`, `core/query`, `core/ports`, `state`       | `adapters/*` 直接参照, `@tauri-apps/*`, 生 HEX 色 |

## 3. ビルドターゲット分離

| ターゲット            | コマンド                | 出力先                                  | Vite 構成                                                                           |
| --------------------- | ----------------------- | --------------------------------------- | ----------------------------------------------------------------------------------- |
| **Desktop (Tauri 2)** | `pnpm build`            | `dist/`                                 | 通常分割チャンク（Tauri アセット埋め込み対応、`VITE_RUNTIME=tauri` 切替可）         |
| **Single-HTML**       | `pnpm build:singlehtml` | `dist-singlehtml/mm-webclipviewer.html` | `mode=singlehtml` で `vite-plugin-singlefile` 有効化、外部資産 0 件、`file://` 動作 |

## 4. ディレクトリマップ

```text
mm_webclipviewer/
├─ AGENTS.md                  # 全エージェント共通マップ (~100行)
├─ CLAUDE.md                  # Claude Code 入口
├─ ARCHITECTURE.md            # 本ファイル
├─ .claude/                   # Hooks, Scoped Rules, Procedural Skills
├─ docs/
│  ├─ product-specs/          # 要件定義正本 (遡行要件 + 追加要件)
│  ├─ design-docs/            # 技術設計書 (デュアル構成・スキーマ・同期・環境リサーチ)
│  ├─ exec-plans/             # 開発計画・完了計画・技術的負債トラッカー
│  ├─ references/             # Neutral Workspace DS v3.14.0 参照仕様
│  └─ QUALITY_SCORE.md        # 領域別品質スコアカード
├─ scripts/                   # 構造リント・Single-HTML検証・Hooks
├─ src/                       # フロントエンド (TS/React/DS CSS)
├─ tests/                     # Vitest 単体・統合テスト
├─ e2e/                       # Playwright E2E (Vite preview + Single-HTML file://)
└─ src-tauri/                 # Tauri 2 シェル + crates/webclip-core (純粋 Rust)
```
