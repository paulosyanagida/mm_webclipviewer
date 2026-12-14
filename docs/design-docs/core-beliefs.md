# Core Beliefs（Golden Principles）

`mm_webclipviewer` の人間・AI エージェント双方の判断を揃えるための 7 原則。

1. **Spec Is Source of Truth**：実装前に `docs/product-specs/` の要件 ID（`REQ-*`）と受け入れ条件を確認する。仕様変更は先にドキュメントへ記す。
2. **Local-First & Reconstructable**：ユーザーの知的資産（元ファイル・`catalog.jsonl`・`_quotation.md`・`_note.md`）は常に人間可読な正本として保持し、検索索引（`index.db`）とキャッシュはいつでもゼロから再構築できる派生データに留める。
3. **One Codebase, Two First-Class Targets**：Tauri 2 デスクトップと Single-HTML スタンドアロンはどちらも第一級ターゲットとする。`@tauri-apps/*` を UI 層へ漏らさず、常に `BackendPort` と `RuntimeCapabilities` で抽象化する。
4. **Neutral Workspace DS v3.14.0 Fidelity**：UI の色・寸法・余白・状態表現・A11y は `mm_2.0_ui` v3.14.0 の正本契約に従う。場当たり的な HEX 直書きや密度軸の追加を禁止する。
5. **Enforce Invariants Mechanically**：言葉だけで守れない規約（レイヤー方向・Tauri 隔離・DS トークン・Single-HTML 外部資産ゼロ・型整合）はリント・テスト・Hooks・CI で機械強制する。
6. **Thin Coarse-Grained IPC**：30,000 件規模で 60fps を保つため、IPC はページ単位・軽量 DTO・遅延本文ロードを原則とし、全件シリアライズや過剰な細粒度呼び出しを避ける。
7. **Continuous Garbage Collection**：AI 生成コードのドリフトやドキュメントの陳腐化を溜め込まず、各マイルストーン完了時に `/doc-garden` と構造リントで小さく返済する。
