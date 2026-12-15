<div align="center">

# ⚡ TradeOS

### iTRADE を Claude から。**作って、検証して、動かす。**

自然言語で戦略を **作り** → バックテストで **検証** → そのまま **本番稼働** へ。<br/>
その一気通貫を、Claude Code / Claude Desktop から。

<br/>

[![Claude Code](https://img.shields.io/badge/Claude_Code-plugin-6C5CE7?style=for-the-badge)](https://code.claude.com/docs/en/plugins)
[![Version](https://img.shields.io/badge/version-0.5.2-blue?style=for-the-badge)](https://github.com/multiwave-co-ltd/tradeos-marketplace)
[![Tools](https://img.shields.io/badge/MCP-45_BT_+_9_RT_+_3_auth_+_1_prompt-orange?style=for-the-badge)](https://github.com/multiwave-co-ltd/tradeos-marketplace/tree/main/plugins/tradeos)
[![Platform](https://img.shields.io/badge/platform-macOS_·_Linux_·_Windows-informational?style=for-the-badge)](https://github.com/multiwave-co-ltd/tradeos-marketplace)
[![License](https://img.shields.io/badge/license-MIT-green?style=for-the-badge)](https://github.com/multiwave-co-ltd/tradeos-marketplace/blob/main/LICENSE)

</div>

---

## 🎯 TradeOS とは

**TradeOS** は、iTRADE の戦略アシスタント兼バックテストエンジンを、Claude から自然言語で使えるようにするコネクターです。「こんな戦略が欲しい」と話すだけで、AI-Strategist が戦略ファイルを組み立て、そのまま過去データで検証し、改良まで一気通貫でサポートします。

```mermaid
flowchart LR
    A["✨ AI-Strategist<br/>自然言語で戦略を作る"]:::create
    B["📊 バックテスト<br/>過去データで検証・改良"]:::test
    C["🚀 本番稼働<br/>リアルトレード（状況の確認と操作）"]:::live
    A --> B --> C
    classDef create fill:#6C5CE7,color:#fff,stroke:#5a4bd1,stroke-width:2px
    classDef test fill:#00b894,color:#fff,stroke:#00a381,stroke-width:2px
    classDef live fill:#fdcb6e,color:#2d3436,stroke:#e0b04f,stroke-width:2px
```

---

## 🚀 インストール（2 コマンド）

Claude Code のセッション内で:

```bash
/plugin marketplace add multiwave-co-ltd/tradeos-marketplace
/plugin install tradeos@tradeos
```

インストール後、新しいセッションで「**TradeOS にログイン**」と話しかけるだけです。パスワードの入力は不要で、表示されるリンクとコードでブラウザからログインすると、この端末専用の API キーが自動発行されます。ログインが完了すると **59 ツール（バックテスト 47 + リアルトレード参照 9 + 認証系 3）+ `atras_improvement_loop` プロンプトが利用可能**に（リアルトレードの取引操作をご利用いただける口座では、さらに操作の 15 ツールが加わり 74 ツール）。

> 💡 まず試すなら「**TradeOS ヘルプ**」と話しかけてください。全体像と分野別の使い方がチャット内に表示されます。
> 従来の iTRADE ユーザー名/パスワード方式を使いたい場合は、下記「🔐 認証」を参照してください。

---

## ✨ できること

| | 機能 | 例 |
|---|------|-----|
| ✨ | **AI-Strategist（新規戦略の作成）** | 「25日移動平均を上抜けたら買う戦略を作って」 |
| 📊 | **バックテスト** | 「この戦略を 2020〜2024 で検証して」「結果の勝率は？」 |
| 🧺 | **ポートフォリオ（バスケット）編集** | 「戦略 A と B を資金1000万で組んで」「配分を 6:4 に」 |
| 📚 | **戦略ライブラリ管理** | 「この戦略をライブラリに登録して」 |
| 🔧 | **既存戦略の改良（過学習防止）** | 「戦略〇〇を読み込んで勝率を上げる提案をして」 |
| 🚀 | **本番稼働（リアルトレード）** | 「今の建玉と未約定の注文を見せて」「今月のパフォーマンスは？」*（操作は実際の証券口座の注文と資金に反映されます。緊急停止は翌営業日まで解除できません）* |

過学習を避けたい改良セッションでは、`atras_improvement_loop` プロンプト（**過学習防止ガイド**）を「＋」から添付すると、1変更ずつ検証・OOS 検証・やめ時の判断などのガードレールが読み込まれます。

---

## 🔐 認証（クロスプラットフォーム）

**既定は TradeOS ログイン**です。iTRADE のユーザー名・パスワードを入力する必要はありません。チャットで「**TradeOS にログイン**」と話しかけると、ブラウザ（またはコードをブラウザに入力するデバイスコード方式）でログインするだけで、この端末専用の**スコープ付き API キー**が自動発行されます。

従来の iTRADE ユーザー名/パスワード方式（移行前のアカウント・特定運用向け）も引き続き使えます:

| 方法 | 対応 OS | 保存されるもの | 特徴 |
|------|--------|----------------|------|
| **TradeOS ログイン**（既定） ✅推奨 | macOS · Linux · **Windows** | **API キーのみ**（パスワード自体が存在しない） | パスワード不要・全 OS で安全 |
| `/tradeos-setup` → `--setup --legacy` | macOS · Linux · **Windows** | **API キーのみ**（パスワードは破棄） | 従来方式へ切替・全 OS で安全 |
| `/plugin` の設定に入力（両方入力時のみ有効） | macOS（Keychain） | ユーザー名/パスワード | 便利・自動再発行あり |

> ⚠️ Windows / Linux では `userConfig`（`/plugin` 設定）の秘密値が**平文ファイル**に保存されます。従来方式が必要な場合は、これらの OS では **`--setup --legacy`（トークンのみ保存）を推奨**します。

<details>
<summary>手動セットアップ（ターミナル・チャット開始前に済ませたい場合）</summary>

```bash
# 既定: TradeOS ログイン（ブラウザ/デバイスコード方式・パスワード不要）
node "$(find ~/.claude/plugins -path '*tradeos/server/index.js' | head -1)" --setup

# 従来方式へ切替（パスワードはマスク入力され、保存されません）
node "$(find ~/.claude/plugins -path '*tradeos/server/index.js' | head -1)" --setup --legacy
```
</details>

<details>
<summary>認証状態の確認・ログアウト</summary>

チャットで「TradeOS の認証状態を教えて」（`tradeos_auth_status`）／「TradeOSからログアウトして」（`tradeos_logout`）と話しかけると、それぞれの操作を行います。
</details>

---

## 📦 含まれるもの

- 🔌 **MCP サーバー `tradeos`** — 59 ツール（バックテスト 47 + リアルトレード参照 9 + 認証系 3。許可のある口座ではさらに取引操作 15）+ `atras_improvement_loop` プロンプト
- 🧠 **スキル `tradeos-help`** — Claude が TradeOS を正しく使うための知識
- ⚙️ **コマンド `/tradeos-setup`** — 認証セットアップ支援

MCP プロキシは **Node.js 標準ライブラリのみ**で書かれ、依存ゼロ・クロスプラットフォーム（shebang 非依存）です。

---

## 🛠 前提

- **Node.js 18+**（PATH に `node`）
- **TradeOS アカウント**（[tradeos.tokyo](https://tradeos.tokyo) で登録。既定の TradeOS ログインを使う場合、iTRADE のユーザー名・パスワードは不要です）
- 従来方式（`--setup --legacy` や `/plugin` 設定への直接入力）を使う場合のみ、iTRADE のユーザー名・パスワードが必要です

---

## 🔒 セキュリティ

- 通信は **HTTPS**（証明書検証はデフォルト ON）
- 保存されるのは **スコープ付き・失効可能な API キー**のみ（推奨フロー）
- 接続先は **バックテストサーバー**と**リアルトレードサーバー（照会用・取引操作用の2つの入口）**
- 実際の防御はクライアント側の秘匿ではなく、**サーバー側の3層ゲート**（APIキーのスコープ × アカウント認証 × 契約プランのエンタイトルメント）で行われます
- 取引操作の入口は TradeOS ログインでのみ使い、ご利用の許可がある口座にだけツールが表示されます。個別銘柄の直接発注はありません。従来方式では取引操作は使えません

---

## 📝 変更履歴

| 版 | 内容 |
|----|------|
| 0.5.2 | 従来方式の鍵がある PC で TradeOS ログインへ切り替える手順の案内を、実際の流れ（ご自身のターミナルで `--setup` を実行し、完了後に再起動）に合わせて修正・ログイン前の確認画面などの文面を、お客様向けの言い方に修正 |
| 0.5.1 | バックテスト側に戦略ライブラリ一覧・投資の格言の読み込みを追加（59 ツール）・リアルトレードの参照にページ送り（limit / offset）と種別の絞り込み（real / SIM / FWD / all・既定は real）・OAuth の状態を「最後に承認した日時」で表示・バックテスト側に届かなくても起動時に「接続できない」と出さない |
| 0.5.0 | **リアルトレードの取引操作に対応**（緊急停止・注文の取消・手仕舞い・資金の調整・バスケットの本番送信など 15 ツール。TradeOS ログインで、許可のある口座のみ） |
| 0.4.0 | **TradeOS ログインでもリアルトレードを利用可能**（ログイン時にリアルトレードの鍵も取得）・**新しい接続先**（TradeOS ログイン時はバックテスト・リアルトレードとも新しいサーバーへ接続。従来方式の接続先は変わりません） |
| 0.3.0 | TradeOS ログイン（パスワード不要）を既定の認証方式に |

> ⚠️ **0.4.0 は準備中で、まだ配布していません。** 新しい接続先の稼働は 10 月下旬の見込みです。稼働までは 0.3.0 をお使いください（0.4.0 を先に入れると、TradeOS ログインでは新しい接続先が応答せず利用できません）。

---

<details>
<summary>🔄 更新 / 🗑 アンインストール</summary>

```bash
# 更新（新バージョンが出たら）
/plugin marketplace update tradeos

# アンインストール
/plugin uninstall tradeos@tradeos
/plugin marketplace remove tradeos
```
</details>

---

<div align="center">

**TradeOS** — Powered by ATRAS · Built for Claude

<sub>© 2026 MultiWave Co., Ltd. · All rights reserved · Licensed under MIT</sub>

</div>
