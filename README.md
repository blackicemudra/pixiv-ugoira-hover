# Pixiv Ugoira Hover Preview

Pixiv のうごイラ作品のサムネイルにカーソルを合わせると、その場でアニメーションをプレビューする Violentmonkey 用ユーザースクリプトです。うごイラだけを担当し、通常のイラストのプレビューは Imagus などに任せます。

## 機能

- うごイラのサムネイルにホバーするとプレビューを再生（`document.elementsFromPoint` でリンクを解決するので、上に別のプレビューが重なっていても動きます）
- プレビュー表示中に `Z` キーを押すと、原寸 ZIP のフレームを可逆 WebP に再エンコードして保存（`pixiv_<illustId>.webp`）
  - 各フレームの表示時間（`ugoira_meta` の `delay`）と無限ループを保持
  - 入力欄にフォーカスがあるときや修飾キー付きの `Z` は無視
  - 保存中はプレビュー左上に進捗を表示
- WebP エンコーダ（libwebp / `@jsquash/webp` 1.5.0）は `webp/` のリソースとして持ち、`Z` を押すまで読み込まない

## ファイル

- `pixiv-ugoira-hover.user.js` — Violentmonkey 用ユーザースクリプト
- `webp/webp_enc.js`, `webp/webp_enc.wasm` — 保存時に遅延読み込みする WebP エンコーダ
- `webp/LICENSE`, `webp/LICENSE.codec.md` — 同梱コーデックのライセンス

## インストール

1. Violentmonkey を導入した Firefox / Waterfox で `pixiv-ugoira-hover.user.js` を開き、インストールします。
2. `@resource` で指定した `webp/` のファイルはインストール時に取得され、Violentmonkey 内に保存されます。以降の保存処理はオフラインでも動きます。

## メモ

- 対象は `https://www.pixiv.net/*` です。
- 自動更新用の `@updateURL` / `@downloadURL` は設定していません。
- 元のうごイラは JPEG フレームの ZIP なので、WebP への再エンコードでは画素は可逆（lossless）でもバイト列は同一にはなりません。元データそのままが必要な場合は ZIP を保存してください。

## ライセンス

WebP エンコーダのリソースは `@jsquash/webp` 1.5.0（Squoosh / libwebp 由来、Apache-2.0）に由来します。詳細は `webp/LICENSE` と `webp/LICENSE.codec.md` を参照してください。
