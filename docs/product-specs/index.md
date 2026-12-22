# Product Specifications Index

Webclip Viewer（`mm_webclipviewer`）のプロダクト要件の正本索引。
すべての機能実装・テストケース・PR レビューは、ここに定義された細粒度要件 ID（`REQ-*`）へ 1:1 または少数対応でトレース可能であること。

## 文書ステータス・ガバナンス

| ドキュメント                                                             | 内容                                                                                                                | ステータス          | バージョン | 承認日     | 承認者 / 備考                                                                                                      |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- | ------------------- | ---------- | ---------- | ------------------------------------------------------------------------------------------------------------------ |
| [01-retrospective-requirements.md](./01-retrospective-requirements.md)   | `mm_2.0_ui` v3.14.0 UI モックアップ（全 19 画面＋ゼロ状態）からの遡行要件（ADR-01/02・Phase 0.5 反映済み）          | **Approved (v1.0)** | v1.0       | 2026-12-15 | Product Owner 承認済み（根拠：[08-phase05-spike-report.md](../design-docs/08-phase05-spike-report.md)）            |
| [02-additional-requirements.md](./02-additional-requirements.md)         | 追加要件（デュアル実行・ブラウザー互換・正本ストレージ・取り込み/隔離・Raindrop 同期・SLA・バックアップ・運用例外） | **Approved (v1.0)** | v1.0       | 2026-12-15 | Product Owner 承認済み（Linux VM 4 スパイク完了。Safari/実 Raindrop は Phase 4/5 実機スモーク `TD-06` として管理） |
| [../design-docs/05-decisions-adr.md](../design-docs/05-decisions-adr.md) | プロダクトオーナー回答済みの 15 意思決定（ADR-01〜15）                                                              | **Approved (v1.0)** | v1.0       | 2026-12-14 | Product Owner 確定済み（変更時は新 ADR 追記）                                                                      |

## 要件メタデータ規約（全要件に必須付与）

すべての要件 ID は `[出典区分] [優先度]` の 2 タグを持つ。

### 出典区分（Provenance）

- `[Source]`：`paulosyanagida/mm_2.0_ui` v3.14.0（`docs/viewer-ux.md` / `scripts/viewer.{js,css}` / `tests/viewer.test.ts`）に明示されている要件
- `[Derived]`：`mm_2.0_ui` の L0 デザイン原則（`docs/design-principles.md`）や DS ガイドライン・A11y 規約から導出した要件
- `[New Decision]`：本プロジェクトの ADR-01〜15 または追加要件策定で新たに決定した要件（`mm_2.0_ui` v3.14.0 からの意図的変更を含む）
- `[Open]`：Phase 0.5 スパイク結果待ち、または未決の要件

### 優先度（MVP スコープ：ADR-10）

- `[P0]`：**v1.0 MVP 必須**（HTML/MD/Split・画像・動画リンク・バンドル・5 タブインスペクター・12 色マーカー＋引用内メモ・独立メモ MD・30,000 件検索・ゴミ箱・Single-HTML Portable mode（ポータブル閲覧／差分書き出し））
- `[P1]`：**v1.1 拡張**（PDF/EPUB 高度ビューア・Raindrop 双方向同期［Test Token］・Single-HTML Workspace mode（FS Access）・自動既読オプション）
- `[P2]`：**v1.2+ 拡張**（Raindrop OAuth 2.0・Desktop→Single-HTML 一括書き出し・一般配布向け強化）

## 要件 ID 体系

- `REQ-SHELL-*`：統合ワークスペースシェル・レイアウト・レスポンシブ契約
- `REQ-NAV-*`：左ナビゲーション・コレクション・タグ・12 色・ゴミ箱
- `REQ-LIST-*`：一覧・検索構文・ソート／フィルター・バンドル・一括操作・空/エラー状態
- `REQ-DOC-*`：本文ビューア（6 形式）・ページ送りピル・前後記事切替・水平スワイプ
- `REQ-INSP-*`：ネスト型 5 タブ右インスペクター（情報／アウトライン／引用 MD＋引用内メモ／メモ MD／リンク）
- `REQ-MGMT-*`：同期センター・ゴミ箱・完全削除確認・設定・コマンドパレット
- `REQ-KBD-*`：キーボードショートカット・Undo マトリクス・IME 保護・WAI-ARIA・Reduced Motion
- `REQ-DS-*`：Neutral Workspace DS v3.14.0＋12 色拡張規約
- `REQ-DUAL-*`：Tauri 2 デスクトップ ＆ Single-HTML ブラウザー保証・差分再統合
- `REQ-DATA-*`：ローカル正本・投影キャッシュ・正規化バンドル・FTS5 検索契約
- `REQ-INGEST-*`：取り込み・重複 URL・失敗処理・HTML 隔離 CSP・外部エディター競合
- `REQ-SYNC-*`：Raindrop.io 双方向同期（12 色・note・削除・Test Token/OAuth・outbox）
- `REQ-NFR-*`：測定可能な 30,000 件 SLA・セキュリティ・バックアップ・配布
