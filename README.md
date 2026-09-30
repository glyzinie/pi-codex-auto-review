# pi-codex-auto-review

Pi の `tool_call` hook で、実行予定のツール呼び出しを `codex-auto-review` に簡易判定させる拡張です。

**ツール実行前の安全性判定**が目的です。Git 差分のコードレビューや、作業完了後の品質評価は行いません。`pi-permission` や Codex CLI には依存しません。

## 動作

```text
tool_call
  ├─ 判定対象外 → この拡張では何もしない
  └─ 対象 → 入力検証 → codex-auto-review
              ├─ 明確な低リスク allow → 実行を妨げない
              └─ deny / 不正応答 / エラー / タイムアウト / 送信できない入力
                   ├─ TUI / RPC → この呼び出しだけユーザーに確認
                   └─ print / JSON → ブロック
```

- デフォルトでは **すべてのツール呼び出し**を判定します。MCP ツールや、Pi の `ctx.executeTool()` を経由する入れ子の呼び出しも対象です。
- `{"outcome":"allow"}`、または `outcome: "allow"` と `risk_level: "low"` を含む規定形式のみ自動許可します。
- モデルの `deny` は「自動許可しない」という意味で、人による明示的な許可は可能です。
- 判定はデフォルト 20 秒で打ち切り、リトライしません。確認ダイアログは 60 秒で失効します。
- Escape、確認拒否、確認失敗、セッション終了時には許可しません。
- モデル呼び出しは並列に進められますが、確認ダイアログは順番に表示します。
- 過去の判定・人による許可はキャッシュしません。メインのモデルや会話履歴も変更しません。
- 他の拡張によるブロックを上書きするものではありません。

## 前提

- Pi **v0.99.1 以降を推奨**。開発・型検証対象は `@earendil-works/pi-coding-agent@0.99.1` です。
- Pi の `openai` プロバイダーで使用できる認証。
- 認証先の OpenAI Responses API で `codex-auto-review` が利用できること。

Pi 内で以下を実行し、**Sign in with ChatGPT** を選択してください。

```text
/login openai
```

### Pi v0.99.0 の認証変更

[v0.99.0 のリリースノート](https://github.com/earendil-works/pi/releases/tag/v0.99.0)で、旧 `openai-codex` プロバイダーは **OpenAI Codex (legacy)** となり、`openai` プロバイダーの **Sign in with ChatGPT** が後継になりました。

この拡張も次の構成を使用します。

- provider: `openai`
- API: `openai-responses`
- model: `codex-auto-review`
- 標準エンドポイント: `https://api.openai.com/v1`（Pi の設定で上書き可能）

呼び出しには `ctx.modelRegistry.complete()` を使用し、認証やトークン更新は Pi に任せます。独自に `auth.json` を読み取ったり、旧 `openai-codex` の認証を転用したりすることはありません。旧プロバイダーでのみログイン済みの場合は、`/login openai` で改めて認証してください。`openai` が API キーで構成されていればその認証が使用され、API の課金・利用制限に従います。

v0.99.0 の bundled release には OpenAI ログイン時の `openai-chatgpt.js` 読み込み不具合があり、[v0.99.1](https://github.com/earendil-works/pi/releases/tag/v0.99.1) で修正されています。このため v0.99.0 へのダウングレードではなく、v0.99.1 以降の利用を推奨します。

モデル一覧に `codex-auto-review` がなければ、既存の `openai/openai-responses` モデルの接続設定を使って、この ID へのリクエストを試します。これは**モデルが新経路で利用可能であることを保証しません**。未対応、権限不足、未認証の場合はユーザー確認へ移り、旧 `openai-codex` や別モデルへのフォールバックはしません。

## 試す

このリポジトリで実行します。

```sh
bun install --frozen-lockfile
pi -e ./index.ts
```

他の拡張との重複を避けて単体で試す場合:

```sh
pi --no-extensions -e ./index.ts
```

継続して読み込む場合はローカルパッケージとして登録できます。

```sh
pi install "$PWD"
```

実行中の Pi では `/reload`、または Pi を再起動してください。既存の `pi-permission` 内の Codex reviewer と併用すると、二重判定・二重確認が発生する可能性があります。

## 設定

| フラグ | デフォルト | 意味 |
|---|---|---|
| `--codex-auto-review-tools` | `*` | 判定するツール名。完全一致のカンマ区切り、または `*` |
| `--codex-auto-review-timeout-ms` | `20000` | 判定の制限時間。100〜120000 ms の整数 |

たとえば、判定をファイル変更・コマンド実行に限定する場合:

```sh
pi -e ./index.ts \
  --codex-auto-review-tools bash,powershell,write,edit,trash \
  --codex-auto-review-timeout-ms 15000
```

この指定では、一覧にないツール（MCP ツールなど）は**判定せず通過**します。網羅的に判定したい場合はデフォルトの `*` を使ってください。`mcp__example__delete` のようなツールも、Pi に登録されている実際の名前で指定します。`*` 以外の glob はサポートしません。

フラグが不正な場合はツールをブロックします。設定はこの拡張から保存しません。

## 送信内容と制約

- Codex には `toolName`、`cwd`、`input` の JSON を送ります。`write` / `edit` では、引数に含まれるファイル内容も送信対象です。
- 会話履歴やファイルを追加で読み取って送ることはありません。ユーザーの意図、実際のファイル状態、外部スクリプトの中身まで検証するものではありません。
- 32,000 UTF-8 bytes を超える入力、深すぎる構造、循環参照、非 JSON 値などは送らず、人による確認に回します。切り詰めた情報だけで自動許可しません。
- 秘密情報らしきキー名、秘密鍵、Bearer token などを検出した場合も送信しません。ただし、検出はベストエフォートで、見逃し・誤検出があります。**機密情報の流出防止を保証する機構ではありません。**
- 確認画面のプレビューは最大 6,000 文字です。省略表示の場合は、元のツール呼び出しを確認してから判断してください。
- 判定ごとに追加のモデルリクエストが発生し、待ち時間・利用枠を消費します。この hook の利用量はメイン会話の使用量に加算していません。
- モデルによる判断は誤ることがあります。これは **OS サンドボックスや厳密な権限制御の代替ではありません**。
- ユーザーの `!` コマンド（`user_bash`）や、拡張が直接実行するプロセスには介入しません。
- 後続の `tool_call` handler が引数を変更すると、判定済みの内容と実行内容が異なる場合があります。引数を書き換える拡張とは読み込み順を確認してください。

## 開発

```sh
bun install --frozen-lockfile
bun run check
```

`bun run check` は型チェックと Bun テストを実行します。テストはモデル応答をモックし、認証情報や外部 API を使いません。実際のアカウントでのモデル利用可否は別途確認してください。

| パス | 役割 |
|---|---|
| `index.ts` | hook、フラグ、確認 UI、キャンセル処理 |
| `src/review.ts` | モデル解決、タイムアウト付きリクエスト |
| `src/contract.ts` | 判定プロンプトと JSON 応答検証 |
| `src/evidence.ts` | 送信前の入力検証 |
| `tests/` | 外部 API を使わないテスト |
