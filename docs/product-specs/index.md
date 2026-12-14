# Product Specifications Index

Webclip Viewer（`mm_webclipviewer`）のプロダクト要件の正本（SSOT）索引。
すべての機能実装・テストケース・PR レビューは、ここに定義された要件 ID（`REQ-*`）へトレース可能であること。

| ドキュメント                                                           | 内容                                                                                                                                                          | 状態            | 元ソース / 根拠                                                                                                                                        |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [01-retrospective-requirements.md](./01-retrospective-requirements.md) | `mm_2.0_ui` v3.14.0 の Webclip Viewer UI モックアップ（全 19 画面＋ゼロ状態）から遡行抽出した機能・UI/UX・A11y・DS 要件                                       | Approved (v1.0) | `paulosyanagida/mm_2.0_ui` (`docs/viewer-ux.md`, `scripts/viewer.{js,css}`, `scripts/a11y-helpers.js`, `tests/viewer.test.ts`, `src/screens/viewer/*`) |
| [02-additional-requirements.md](./02-additional-requirements.md)       | UI モックアップ単独では決定できない追加要件（Tauri 2＋Single-HTML デュアル実行、ストレージ正本、取り込み・セキュリティ、Raindrop 双方向同期詳細、非機能要件） | Approved (v1.0) | ユーザー合意（Tauri 2 + Single-HTML 両立）＋ベストプラクティス調査                                                                                     |

## 要件 ID 体系

- `REQ-SHELL-*`：単一モード統合ワークスペースシェル・レイアウト・レスポンシブ契約
- `REQ-NAV-*`：左ナビゲーション・ツリー・コレクション・タグ・色・ゴミ箱
- `REQ-LIST-*`：一覧・検索構文・ソート／フィルター・バンドル・一括操作・タッチジェスチャー
- `REQ-DOC-*`：本文ビューア（6 形式）・下部フローティングピル・前後記事切替・水平スワイプ
- `REQ-INSP-*`：ネスト型 5 タブ右インスペクター（情報／アウトライン／引用 MD／メモ MD／リンク）
- `REQ-MGMT-*`：同期センター・ゴミ箱・完全削除確認・設定・コマンドパレット
- `REQ-KBD-*`：キーボードショートカット・Undo・IME 保護・WAI-ARIA アクセシビリティ
- `REQ-DS-*`：Neutral Workspace DS v3.14.0 視覚・トークン規約（DS-6〜DS-12）
- `REQ-DUAL-*`：Tauri 2 デスクトップ ＆ Single-HTML スタンドアロン両立仕様
- `REQ-DATA-*`：ローカル正本データ（`~/Webclip`）・SQLite (`state.db`/`index.db`)・コンパニオン MD 仕様
- `REQ-INGEST-*`：取り込みパイプライン・HTML サニタイズ・レンダリング安全性
- `REQ-SYNC-*`：Raindrop.io REST API v1 双方向同期・認証・競合解決・レート制限
- `REQ-NFR-*`：パフォーマンス（30,000 件規模）・耐障害性・セキュリティ・配布
