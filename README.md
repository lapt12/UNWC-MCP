# UNWC-MCP

東京電機大学の UNIPA と WebClass を、Claude や Codex などの AI から使うための MCP サーバー。自分の PC で動かし、自分のアカウントでログインする。大学や開発元による公式のものではない。

- **UNIPA を読む**: 掲示 (連絡、休講、補講)、シラバスの検索、受けている授業のシラバス、時間割、その日の予定
- **WebClass を読む**: 授業、教材、課題と締切、提出物、成績、メッセージ、お知らせ、資料、掲示板
- **WebClass を操作する**: レポートの提出、自習やアンケートの回答、メッセージの送信

「未読の連絡を教えて」「月曜 2 限に取れる授業を探して」「今週が締切の課題は?」「このファイルをレポートに提出して」のように頼む。
取り消せない操作は、実行の前に[確認](#確認の仕組みと限界)を求める。UNIPA には書き込まない。

## 使う前に

- **読んだ内容は、使っている AI のサービスに送られる。** 大学の情報セキュリティガイドラインは、限定公開の情報や個人情報を、許可なく生成 AI に入力しないよう求めている。教材、掲示、成績が当てはまるかを、自分で確かめて使う。
- **課題で AI を使ってよいかは、担当教員の指示に従う。** 得点の付く教材を AI に解かせると、不正行為とされることがある。
- **パスワードを保存して使い、サイトからのログアウトはしない。** 大学のガイドラインは、ブラウザーなどにパスワードを保存しないことと、使い終わったらログアウトすることを求めている。
- **2026-12-25 から、UNIPA は日本の外からはつながらない。** 国外の VPN やクラウドの上では使えない。
- UNIPA は毎日 3:00〜5:30 に止まる。
- 大学は、UNIPA に複数の端末から同時にログインしないよう求めている。ブラウザーと同時に使うときは、結果をブラウザーでも確かめる。WebClass には、用途ごとに分けて最大 4 つのセッションでログインする。受験や提出の間は、ブラウザーで WebClass を開かない。

## 準備

Node.js `^24.15.0` または `>=26.0.0` が要る。動かして確かめたのは macOS だけ。下のコマンドは bash と zsh の書き方で、Windows では、`node` と `cli.js` の絶対パスを直に書いて登録する。Windows では `.env` を読める人がフォルダーのアクセス権で決まるので、自分のユーザーのフォルダーの中に置く。

```bash
git clone https://github.com/lapt12/UNWC-MCP.git
cd UNWC-MCP
npm install
npm run build
```

次に認証情報を置き、MCP クライアントに登録する。更新したときは `npm install` と `npm run build` をやり直し、クライアントを起動し直す。

## 認証情報

UNIPA と WebClass で、同じ学籍番号とパスワードを使う。学籍番号の英字は小文字で書く (例: `99zz999`)。上から順に探し、最初に見つかったものを使う。**どれも、同じ PC で自分の権限で動くプログラムからは読める。**

| 順 | 置き方 | 残り方 |
|---|---|---|
| 1 | 環境変数 `UNWC_USERNAME` と `UNWC_PASSWORD` | 書いた場所 (シェルの設定、クライアントの設定ファイル) に平文で残る |
| 2 | リポジトリの直下の `.env` (`UNWC_ENV_FILE` で別の場所を指せる) | ファイルに平文で残る |
| 3 | macOS のキーチェーン (サービス名 `unwc-mcp`) | 暗号化される。ただし、下のコマンドで読める |

### setup で保存する (おすすめ)

```bash
node dist/cli.js setup
```

端末で自分で実行する。macOS ではキーチェーンに、ほかの OS では `.env` に平文で (Linux では所有者だけが読める権限で) 保存し、WebClass へのログインを試す。パスワードは画面に出ない。環境変数か `.env` に別の値があると、そちらが先に使われるので、ログインを試さずに知らせる。

キーチェーンの項目は macOS の `security` コマンドで作るので、同じコマンドを使えば、AI が動かすシェルからも読める。

```bash
security find-generic-password -s unwc-mcp -w     # パスワードがそのまま表示される
security delete-generic-password -s unwc-mcp      # 項目を消す
```

### .env に書く

```bash
cp .env.example .env
chmod 600 .env
```

`.env` を開いて値を書く。キーは `STUDENT_ID` と `PASSWORD` でもよい。`.env` は Git の対象外。ここから読むのは認証情報だけで、[ほかの設定](#設定-環境変数)は読まない。

### 気をつけること

- パスワードを AI との会話に書かない。道具がパスワードを引数で受け取ることはない (教材に付いたパスワードを除く)。
- ログインを拒まれたら、アカウントのロックを避けるため、同じ認証情報では UNIPA も WebClass も試し直さない。ブラウザーでログインできるかを確かめ、使われている置き場所の値を直してから、サーバーを起動し直す。

## クライアントへの登録

どれも、リポジトリの直下で実行する。`node` と `cli.js` は絶対パスで登録する (アプリから起動すると、シェルの `PATH` が使われないことがあるため)。

### Claude Code

```bash
claude mcp add --scope user unwc -- "$(command -v node)" "$PWD/dist/cli.js"
```

`--scope user` は、すべてのプロジェクトで使う指定。設定を足すときは `--env` を名前より前に書く。登録済みなら、先に下の `remove` で消す (同じ名前では登録できない)。

```bash
claude mcp add --scope user --env UNWC_CONFIRM=elicit --transport stdio unwc -- "$(command -v node)" "$PWD/dist/cli.js"
```

状態は `claude mcp get unwc`、削除は `claude mcp remove --scope user unwc`。([公式の文書](https://code.claude.com/docs/en/mcp))

### Claude Desktop

Settings → Developer → Edit Config で `claude_desktop_config.json` を開き、`mcpServers` に足す。パスは `command -v node` と `pwd` の結果に置き換える。

```json
{
  "mcpServers": {
    "unwc": {
      "command": "/opt/homebrew/bin/node",
      "args": ["/path/to/UNWC-MCP/dist/cli.js"]
    }
  }
}
```

保存したら Claude Desktop を完全に終了し、起動し直す。つながらないときは `~/Library/Logs/Claude/mcp-server-unwc.log` (macOS) を見る。([公式の文書](https://modelcontextprotocol.io/docs/develop/connect-local-servers))

### Codex

```bash
codex mcp add unwc -- "$(command -v node)" "$PWD/dist/cli.js"
```

道具の時間切れの既定は 60 秒で、提出などには短いことがある。`~/.codex/config.toml` に、上のコマンドで `[mcp_servers.unwc]` ができている。それを次の形に直す (同じ見出しを 2 つ書くと、Codex が設定を読めなくなる)。

```toml
[mcp_servers.unwc]
command = "/opt/homebrew/bin/node"
args = ["/path/to/UNWC-MCP/dist/cli.js"]
tool_timeout_sec = 600
default_tools_approval_mode = "writes"   # 読み取り専用でない道具は、呼ぶ前に許可を求める

[mcp_servers.unwc.env]
UNWC_CONFIRM = "elicit"
```

Codex は、シェルの環境変数をそのままではサーバーに渡さない。認証情報を環境変数で渡すなら、`[mcp_servers.unwc]` に `env_vars = ["UNWC_USERNAME", "UNWC_PASSWORD"]` を足す。([公式の文書](https://developers.openai.com/codex/mcp))

## 道具

「確認」が「あり」の道具は、利用者の承諾を得てから実行する。

### UNIPA を読む

| 道具 | 内容 | UNIPA に残る跡 | 確認 |
|---|---|---|---|
| `unipa_list_notices` | 掲示の一覧。未読、重要、自分の授業への連絡と、種類 (個別呼出、休講・補講、奨学金など) で絞れる | なし | なし |
| `unipa_get_notice` | 掲示の本文と、添付の名前 | **既読になる** | なし |
| `unipa_download_notice_file` | 掲示の添付を PC に保存する | **既読になる** | なし |
| `unipa_get_timetable` | 履修している授業の時間割 | なし | なし |
| `unipa_get_schedule` | ある日の授業 (時刻、教室、その授業の掲示) と終日の予定 | なし | なし |
| `unipa_search_syllabus` | 全部の授業のシラバスを、名前、教員、言葉、曜日、時限、キャンパス、開講部署で探す。ログインしない | なし | なし |
| `unipa_get_syllabus` | シラバス 1 つの全文。ログインしない | なし | なし |
| `unipa_get_my_syllabus` | 受けている授業のシラバスをまとめて | なし | なし |

`unipa_get_timetable` と `unipa_search_syllabus` が返す授業コードは、`webclass_list_courses` の `code` と同じ値なので、AI は 2 つのサイトの同じ授業を結び付けられる。

### WebClass を読む

| 道具 | 内容 | WebClass に残る跡 | 確認 |
|---|---|---|---|
| `webclass_get_status` | 認証情報の有無、ログインの可否、未読の数、受験中の教材 | なし | なし |
| `webclass_list_courses` | 授業の一覧 (時間割とその他) | なし | なし |
| `webclass_get_course` | 授業の教材の一覧 | なし | なし |
| `webclass_list_assignments` | 課題を締切の順に。提出の状態つき | なし | なし |
| `webclass_get_content_info` | 教材の説明、期間、回数、パスワードの要否、これまでの履歴 | なし | なし |
| `webclass_list_submissions` | マイレポート: 提出物、添削、コメント | なし | なし |
| `webclass_get_scores` | 成績の集計の表 | なし | なし |
| `webclass_get_timeline` | 授業のタイムライン | なし | なし |
| `webclass_list_messages` | メッセージの一覧 | なし | なし |
| `webclass_get_message` | メッセージの本文と添付 | **既読になる** | なし |
| `webclass_list_announcements` | お知らせの一覧 | なし | なし |
| `webclass_get_announcement` | お知らせの本文と添付 | **既読になる** | なし |
| `webclass_read_material` | 資料のページの文と、全ページの添付と本体 (PDF など) の URL、動画の URL | **利用回数が増える** | なし |
| `webclass_list_board_threads` | 掲示板のスレッドの一覧 | **利用回数が増える** | なし |
| `webclass_read_board_thread` | 掲示板の投稿 | **利用回数が増え、既読になりうる** | なし |
| `webclass_download_file` | ファイルを PC に保存する | なし | なし |

資料の本体が PDF などのファイルのときは、保存までを行う。中身を読ませるには、手元のファイルを読める AI (Claude Code など) を使うか、保存したファイルを会話に添付する。
保存先に同じ名前のファイルがあれば、上書きせず名前を変える。

### WebClass を操作する

| 道具 | 内容 | WebClass に残る跡 | 確認 |
|---|---|---|---|
| `webclass_submit_report` | レポートの提出。開始から送信、マイレポートでの照合まで | **提出される** | **あり** |
| `webclass_start_attempt` | 自習、アンケート、レポートを始め、設問を返す | **受験が始まり、回数を使う** | **あり** |
| `webclass_get_attempt` | 今のページの設問、保存済みの回答、残り時間 | なし | なし |
| `webclass_view_question_media` | 設問の画像を見せる。音声、PDF、大きすぎる画像、レポートに担当者が付けた添付は PC に保存する | なし | なし |
| `webclass_save_answers` | 今のページの回答を保存する。ページも移れる | **回答が保存される** | 後戻りできない移動だけ |
| `webclass_suspend_attempt` | しおりをつけて閉じる (使える教材だけ) | **中断になる** | なし |
| `webclass_finish_attempt` | 採点・終了 | **回答が確定する** | **あり** |
| `webclass_send_message` | メッセージの送信 | **相手に届く** | **あり** |

- レポートの設問、担当者の添付、出せる形式と大きさは、教材を開くまで読めない。先に読むときは、`webclass_start_attempt` で開き、添付を `webclass_view_question_media` で保存し、そのまま同じレポートに `webclass_submit_report` を使う。開き直さないので、利用回数は 1 回で済む。確認は、開始と提出で 1 回ずつある。今は出さないなら、終了せずに `webclass_suspend_attempt` の `discard: true` で受験中の印だけを外す (後で開き直すと、利用回数がもう 1 回増える)。回数の上限があり、残りが 1 回なら、読むだけで使い切って開き直せないので、提出するファイルを用意してから始める。
- 受験は同時に 1 つ。受験中に使えるのは、`webclass_get_status`、受験の道具、UNIPA の道具だけ。
- 種類が「試験」または不明の教材は始めない。
- 担当教員が埋め込んだ、script で動く部品 (読み上げ、並べ替えなど) の中身は読めない。部品があることを知らせるので、ブラウザーで確かめる。
- 提出、受験、送信の記録を `~/.local/state/unwc-mcp/operations.jsonl` に残す。回答の中身は書かない。
- 結果が分からないとき (`OPERATION_UNCERTAIN`) は、自動で送り直さない。ブラウザーで確かめる。

## 確認の仕組みと限界

| `UNWC_CONFIRM` | 動き |
|---|---|
| `auto` (既定) | クライアントが確認の画面 (MCP の elicitation) に対応していれば、画面で承諾を求める。対応していなければ、下のトークンの方式 |
| `elicit` | 確認の画面だけを使う。対応していなければ実行しない |
| `token` | いつもトークンの方式 |

トークンの方式では、1 回目の呼び出しは実行せずに内容とトークンを返し、同じ内容にトークンを付けた 2 回目で実行する。トークンは 1 回限りで、10 分で切れる。

**トークンの方式は、人が承諾した証明にならない。** AI には利用者に見せて承諾を待つよう伝えるが、AI が自分で 2 回目を呼ぶことを、サーバーは防げない。取り消せない操作を必ず自分の目で確かめたいなら、`UNWC_CONFIRM=elicit` にする。

- **提出や添付には、AI が指定した手元のファイルが送られる。** 名前が `.` で始まるファイルとフォルダー、macOS のアプリのデータ (`~/Library`。iCloud Drive とクラウドの同期先を除く) の中は断るが、ほかの場所のファイルは送れる。確認の文に出るパスを見てから承諾する。
- `elicit` でも、クライアントの側で確認に自動で答える設定 (Claude Code の `Elicitation` hook など) があれば、画面を見ないまま進む。
- `claude -p` のように答える人がいない使い方では、`auto` と `elicit` は確認を取れず、実行しない。`token` では、AI だけで 2 回目まで進みうる。
- T3 Code の Claude のスレッドでは、確認が Approve と Decline などのボタンになる。Approve を押すと実行する。`Always allow this session` を選んでも、許すのはその 1 回だけで、次もまた確認が出る。
- T3 Code の Codex のスレッドでは、Approve を押しても実行しない。すべてを許す設定 (full-access) のとき、T3 Code は確認を見せずに承諾を返し、押したときの答えと区別できないからである。使うなら `UNWC_CONFIRM=token` にする。上に書いたとおり、これは人が承諾した証明にならない。
- Codex の `approval_policy` が `never` のときは、確認の画面が出ないまま断られ、実行しない。
- Claude Desktop のチャットで、手元のサーバーの確認の画面が出るかは確かめていない。
- ふつうの保存 (`webclass_save_answers`) と中断には確認が無い。気になるなら、クライアントの側の道具の許可を「毎回尋ねる」にする。

## 設定 (環境変数)

MCP クライアントの `env` に書く。`.env` からは読まない。

| 変数 | 既定 | 内容 |
|---|---|---|
| `UNWC_USERNAME`、`UNWC_PASSWORD` | なし | 認証情報。両方あるときだけ使う |
| `UNWC_ENV_FILE` | リポジトリの直下の `.env` | 認証情報のファイル。絶対パスか `~/` で書く |
| `UNWC_CONFIRM` | `auto` | 確認の取り方。`auto`、`elicit`、`token` |
| `UNWC_DOWNLOAD_DIR` | `~/Downloads/unwc-mcp` | ファイルの保存先 |
| `UNWC_STATE_DIR` | `~/.local/state/unwc-mcp` | 操作の記録 (`operations.jsonl`) と、受験中の印 (`attempt.json`。教材の ID と名前、始めた時刻) の置き場所 |
| `UNWC_REQUEST_INTERVAL_MS` | `500` | サイトへの要求の間隔 (ミリ秒) |
| `UNWC_BASE_URL` | `https://els.sa.dendai.ac.jp` | WebClass のオリジン。`http:` は手元の試験用だけ |
| `UNWC_UNIPA_BASE_URL` | `https://portal.sa.dendai.ac.jp` | UNIPA のオリジン。`http:` は手元の試験用だけ |
| `UNWC_ASSET_HOSTS` | なし | 教材の画像や音声を取りに行ってよい外のホスト。カンマで区切る |
| `UNWC_DEBUG_DIR` | なし | 応答の HTML を保存する場所。**氏名や成績などの個人情報が入る**ので、リポジトリの外を指定し、調査が終わったら消す |

## 本物でまだ確かめていないこと

読み取りは、下に挙げるものを除いて、本物の UNIPA と WebClass で確かめた。ただし、WebClass で教材を開いて確かめたのは、資料とレポートのごく一部だけなので、ほかの教材では読めないことがある。**WebClass の保存、提出、終了、メッセージの送信は、架空のサーバーでしか試していない。** 次は本物の画面や応答を見ていない。

- WebClass のレポートを提出した後の画面、保存した後の画面、「終了」を押した後の画面
- WebClass の掲示板 (開くと利用回数が増えるため。掲示板の 2 つの道具がこれに当たる)、説明文も条件も無い資料、資料の文章だけのページや動画のページ
- WebClass の自習とアンケートを開始した後の画面、記述式と時間制限つきの画面
- WebClass のメッセージとお知らせの本文の画面、送信の応答、掲示板の投稿の画面
- UNIPA のログインに失敗したときの画面、休講や補講の日の予定、曜日の無い授業 (集中講義など) の時間割

期待と違う画面では、推測で進めず `LAYOUT_CHANGED` か `UNSUPPORTED_PAGE` で止まる。提出と送信の結果に `verified: false` とあれば、届いたかを確かめられていない。最初のうちは、提出の後にブラウザーでも確かめる。

読み取りが今の画面で動くかは、次のコマンドで試せる。**本物の UNIPA と WebClass にログインする**が、書き込みはせず、件数などだけを表示する。

```bash
node dist/cli.js check
```

## しないこと

- **試験を受けない。** 種類が「試験」の教材は始めない。試験は本人が受けるものだから。
- **画面に出ない内容を渡さない。** 設問は、画面に出る文と画像、音声、添付だけを読む。採点の結果の画面に出る正解と解説も、AI に渡さない。ただし、script を動かさないので、画面の script が後から隠す文は、見分けられずに渡ることがある。
- **出席を送らない。** 出席は、本人がその場にいることの申告だから。アンケートや自習の形で取る出席は、見分けられない。
- **UNIPA に書き込まない。** 履修登録、申込、アンケートへの回答、既読やフラグの変更はしない。掲示の本文を開くと、その掲示は既読になる。
- **WebClass の掲示板に投稿しない。** 投稿のフォームの実物を確かめていないため。

教材、掲示、メッセージの文は他人が書いたもので、AI への指示が紛れていることもありうる。その中の指示に従わないよう AI に伝えているが、完全には防げない。

## 開発

```bash
npm start            # ビルドせずに src/cli.ts を動かす (標準入出力の MCP サーバー)
npm run typecheck    # 型の検査
npm test             # 試験。架空の WebClass と UNIPA を立てるので、本物へは通信しない
node --test test/confirm.test.ts    # 1 つのファイルだけ
```

設計は [docs/design/architecture.md](docs/design/architecture.md)。

Issue や Pull Request に、本物の画面の HTML、氏名、学籍番号、教材や掲示の中身を載せない。

## ライセンス

[MIT](LICENSE)。無保証で、使った結果 (提出の失敗、アカウントの停止、成績への影響など) は使う人が引き受ける。

WebClass は日本データパシフィック株式会社の、UNIPA (UNIVERSAL PASSPORT RX) は日本システム技術株式会社の製品である。このリポジトリは、どちらの会社とも、東京電機大学とも関係が無い。
