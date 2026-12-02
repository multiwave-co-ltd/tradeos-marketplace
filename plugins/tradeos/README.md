# TradeOS plugin

iTRADE のバックテスト・戦略アシスタントを Claude Code から使うプラグイン。詳細な導入手順はリポジトリルートの [README](../../README.md) を参照してください。

## 構成
- `.claude-plugin/plugin.json` — プラグイン定義（`userConfig` で従来方式の認証情報、`mcpServers` で MCP 宣言）
- `.mcp.json` — stdio MCP サーバー定義（`node ${CLAUDE_PLUGIN_ROOT}/server/index.js`）
- `server/index.js` — stdio↔HTTPS プロキシ（Node 標準ライブラリのみ・クロスプラットフォーム）
  - 通常起動: 既定は TradeOS ログイン（OIDC）。`~/.tradeos/oidc-apikey` があればそのままプロキシし、無ければ `tradeos_login` ツール呼び出しでログインを案内する。`userConfig` の 2 欄（下記）が両方入力されている場合のみ従来方式で動作
  - TradeOS ログインでもリアルトレードを利用する（0.4.0 以降）。ログインの際にバックテストの鍵に続けてリアルトレードの鍵（`~/.tradeos/oidc-rt-apikey`）も取得する。従来方式のリアルトレードの鍵（`~/.tradeos/rt-apikey`）は TradeOS ログインでは読まない
  - 取引操作（0.5.0 以降）: TradeOS ログインでは第 3 の接続先（`/mcp/jp-rw`）へ 15 の操作ツールを振り分ける（鍵はリアルトレードの鍵を共用・従来方式では出さない）。実装は `server/rt-rw.js` / `server/rt-rw-tools.js`
  - 接続先: TradeOS ログインでは新しい接続先（バックテスト・リアルトレードとも）、従来方式では従来の接続先のまま。🔴 新しい接続先の稼働は 10 月下旬の見込みで、0.4.0 はそれまで配布しない
  - `--setup`: 対話的な TradeOS ログイン（既定・ブラウザ or デバイスコード方式）。リアルトレードの鍵も同じ試行の中で取得する
  - `--setup --legacy`: 対話的に iTRADE ユーザー名/パスワードを入力し、従来方式のスコープ付き API キーを発行（パスワードは非保存）。実行後は次回起動から従来方式で動作する
- `skills/tradeos-help/` — TradeOS の使い方スキル
- `commands/tradeos-setup.md` — `/tradeos-setup` セットアップ支援コマンド

## 認証方式の決定（D-1）
起動時、以下の順で認証方式を決めます:
1. 資格情報（下記いずれかの経路）が **両方**そろっている → 従来方式（iTRADE ユーザー名/パスワード）
2. 資格情報が片方だけ → 設定エラー（起動失敗）
3. 両方とも空 → `~/.tradeos/oidc-apikey` があれば TradeOS ログイン、なければ `~/.tradeos/apikey`（従来方式のキャッシュ）があれば従来方式、どちらも無ければ **TradeOS ログイン（既定）**

## 資格情報の受け渡し（従来方式を使う場合）
プロキシは以下の優先順で認証情報を解決します:
1. コマンドライン引数 `[username] [password]`（`--setup` / `--legacy` フラグは除く）
2. 環境変数 `CLAUDE_PLUGIN_OPTION_TRADEOS_USERNAME` / `_PASSWORD`（プラグイン userConfig 由来）
3. 環境変数 `TRADEOS_USERNAME` / `TRADEOS_PASSWORD`

キャッシュ済み API キー（TradeOS ログイン: `~/.tradeos/oidc-apikey` / 従来方式: `~/.tradeos/apikey`）があれば、認証情報なしで起動できます（Claude Desktop 版 `.mcpb` と同じ `~/.tradeos/` を共有）。

## ローカルツール（認証系・常に利用可能）
モードに関わらず、以下の 3 ツールが常に `tools/list` に含まれます:
- `tradeos_login` — TradeOS ログインを開始（または進行状況を確認）する
- `tradeos_auth_status` — 現在の認証状態を表示する（読み取り専用）
- `tradeos_logout` — この端末のログイン状態を破棄する（取り消せません）

## `.mcpb`（Claude Desktop 版）との関係
`server/oidc.js` / `tradeos-api.js` / `bd-tools.js` / `rt-tools.js` / `auth-mode.js` / `auth-guidance.js` / `version.js` / `token-store.js` / `key-providers.js` / `login-flow.js` / `local-tools.js` / `handshake.js` の 12 本は、`.mcpb` ビルド（`mcpb/tradeos-mcp-client/server/`）と**バイト一致**です。`index.js` のみ配線が異なります（資格情報の解決経路と `--setup` の有無）。同期スクリプトは無いため、`.mcpb` 側の変更は手動で反映してください。
