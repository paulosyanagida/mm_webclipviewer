# Neutral Workspace Design System v3.14.0 (+ ADR-01/02 Extension) — Token Reference

参照正本：`paulosyanagida/mm_2.0_ui` v3.14.0（`src/foundations/*`, `scripts/viewer-preview.ts`）。
実装トークン CSS は [`src/styles/tokens.css`](../../src/styles/tokens.css)（ベース v3.14.0）＋ [`src/styles/app.css`](../../src/styles/app.css)（ADR-01 12 色拡張セマンティック変数）に収録する。

## 1. コアカラー（純無彩色 `C=0` × Material 3 Surface Container）

| トークン           | CSS 変数             | Dark      | Light     | 用途                                                                                     |
| ------------------ | -------------------- | --------- | --------- | ---------------------------------------------------------------------------------------- |
| `surface/sunken`   | `--surface-sunken`   | `#0B0B0B` | `#CECECE` | 凹み面・画像／動画ステージ背景                                                           |
| `surface/base`     | `--surface-base`     | `#161616` | `#F8F8F8` | 主作業面・一覧・本文キャンバス・引用/メモ編集面                                          |
| `surface/raised`   | `--surface-raised`   | `#222222` | `#EBEBEB` | 36px 共通ヘッダー・左ナビ・右インスペクター・引用/メモ固定ヘッダー帯                     |
| `surface/field`    | `--surface-field`    | `#2B2B2B` | `#E1E1E1` | 検索入力欄・セグメント地・カード地                                                       |
| `surface/chrome`   | `--surface-chrome`   | `#353535` | `#D7D7D7` | ニュートラルボタン地                                                                     |
| `surface/elevated` | `--surface-elevated` | `#222222` | `#FFFFFF` | メニュー・ポップオーバー・モーダル・ページ送りピル（+ `border/control` + `Elevation/4`） |
| `surface/floating` | `--surface-floating` | `#484848` | `#FFFFFF` | Toast・Tooltip                                                                           |

## 2. Raindrop 互換 12 色マーカー拡張（ADR-01：`mm_2.0_ui` 還元対象）

Neutral Workspace DS v3.14.0 の 5 色データトークン（`data/marker-1..5`）を基盤に、Raindrop.io 公式 12 色を OKLCH 彩度調律（Dark `L≈75–80` / Light `L≈48–52` の落ち着いた彩度）で 1:1 拡張する。旧 4 色識別子（`amber`→`yellow`、`violet`→`purple`）は読込互換エイリアスとして受理する。

- 12 色正準名：`yellow` / `orange` / `red` / `pink` / `purple` / `indigo` / `blue` / `cyan` / `teal` / `green` / `brown` / `gray`
- 意味変数名：`--marker-<color>`（スウォッチ・引用左線・下線）、`--highlight-<color>`（本文 `<mark>` 淡い背景帯）

## 3. 役割寸法・余白・横断規約（DS-6〜DS-12）

- **余白スケール**：4pt 固定（`0, 4, 8, 12, 16, 20, 24, 32, 40, 48, 64`）、**密度軸なし**。
- **役割寸法**：`--size-row-nav: 28px`、`--size-row: 32px`、`--size-control: 32px`、`--size-control-small: 24px`。
- **フォント**：UI `Noto Sans` + `Noto Sans JP`、明朝 `Noto Serif JP`、等幅 `Menlo`（Webfont 同梱なし）。
- **DS-6〜12**：裸の等幅件数（0 件含む、`なし` 禁止）・リンクのみ「解除」・`24×24px` 円形破線 `＋`・長文説明排除・モノトーンフィルタチェック・`36px` タブ帯・入れ子チップ相対透過面（`--chip-adaptive`）・状態優先順位 `Active/Selected > Hover > Default`・インライン `×` 透明ホバー。
- **ADR-02 補足**：引用内メモ UI の復活にあたっては、空時に枠やプレースホルダーを出さず DS-9（静謐さ・長文説明排除）と両立させる。
