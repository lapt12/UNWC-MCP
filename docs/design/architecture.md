---
type: Design
title: UNWC-MCP の設計
description: UNIPA と WebClass を 1 つの MCP サーバーから読む・操作するための構成、通信と安全の決まり、道具の一覧と仕様、確認の取り方、試験の方針。
tags: [design, mcp, webclass, unipa]
---

# 目的

東京電機大学の 2 つのサイトを、AI から 1 つの MCP サーバー `unwc` で使えるようにする。名前の UN は UNIPA、WC は WebClass。

| サイト | 読む | 操作する |
|---|---|---|
| UNIPA (学生ポータル) | 掲示 (大学と教員からの連絡、休講や補講)、シラバス、受けている授業のシラバス、時間割、その日の予定 | しない |
| WebClass (LMS) | 授業、教材、課題と締切、提出物、成績、メッセージ、お知らせ、資料、掲示板 | レポートの提出、自習やアンケートの回答、メッセージの送信 |

ブラウザーは使わない。HTTP でログインし、HTML を解析し、フォームを送る。

# 全体の構成

TypeScript + Node.js。`"type": "module"`、`engines.node` は `^24.15.0 || >=26.0.0`。
開発では `.ts` をそのまま動かし、配布用に `tsc` で `dist/` に出す。
依存は `@modelcontextprotocol/server`、`zod`、`jsdom`、`tough-cookie`。

```
src/
  cli.ts            入口。引数なし = stdio サーバー、setup = 認証情報の保存、check = 本物での読み取りの確認
  server.ts         McpServer を作り、instructions を付け、tools/ を登録する
  context.ts        道具が使う部品 (設定、セッション、確認、操作の記録、受験の状態) の型と組み立て
  config.ts         環境変数と既定値
  credentials.ts    認証情報の取り出しと、拒まれた組の記憶。setup.ts が対話で保存する
  confirm.ts        取り消せない操作の確認
  oplog.ts          書き込みの操作の記録
  errors.ts         サーバーの名前 (APP_NAME) と、UnwcError のコード
  http/client.ts    WebClassClient: Cookie、ログイン、リダイレクト、授業の移動、間隔
  http/{urls,files,debug}.ts  開いてよい URL の判定、ファイルの保存、応答の HTML の保存
  html/{dom,form}.ts  jsdom の遅い読み込み、文字の取り出し、フォームの全項目の収集
  webclass/*.ts     WebClass のページごとの取得と解析
  attempt/*.ts      設問の読み取り、回答、受験の状態、レポートの提出
  unipa/jsf.ts      JSF と PrimeFaces の部分更新 (送る項目を作り、応答を画面に反映する)
  unipa/client.ts   UnipaClient (ログインとやり直し) と Screen (今開いている画面の操作)
  unipa/{notices,syllabus,timetable}.ts  UNIPA の画面のたどり方と解析
  tools/*.ts        MCP の道具の登録。UNIPA の道具は unipa-*.ts
  checks/*.ts       check が本物で試す、読み取りの確認
test/
  fake-webclass/、fake-unipa/  本物の癖をまねた HTTP サーバー (架空のデータ)
  e2e.test.ts       道具を全部通す試験
```

`tools/` は `webclass/`、`attempt/`、`unipa/` を呼び、その逆はしない。これらは MCP を知らない。

# 2 つのサイトのつなぎ目

- **WebClass の授業 ID は「年度 4 桁 + UNIPA の授業コード 10 文字 + 4 桁」。** `webclass_list_courses` の `code` は、UNIPA の時間割とシラバスの `code` と同じ値になる。この形でない ID のコースでは `null`。
- 認証情報は 2 つのサイトで同じものを使う。片方で拒まれたら、もう片方でも試さない (まとめてロックされるのを避ける)。UNIPA では、ログイン画面に戻ったときと 401、403 を、拒まれたとみなす。知らせの画面、ほかの 4xx、外への移動などで入れなかったときは、UNIPA だけを試し直さず、WebClass は使えるままにする。通信の失敗と 5xx は障害とみなし、覚えない。直し方は、認証情報の置き場所に合わせて案内する (環境変数と `.env` はキーチェーンより先に使われるので、`setup` をやり直しても効かない)。
- 要求は、2 つのサイトを合わせて 1 つずつ送る。
- 受験中 (WebClass) でも、UNIPA の道具は使える。

# WebClass の通信

## セッション

`WebClassClient` は 1 つの Cookie の入れ物と 1 回のログインを持つ。用途ごとに 4 つ作り、それぞれ最初に使うときにログインする。サーバーの起動のときにはログインしない。

| 名前 | 使うもの |
|---|---|
| `top` | トップ、メッセージ、お知らせ、未読の数、課題実施状況の API。**授業に決して入らない** (入ると、その授業の分しか出なくなる) |
| `info` | 授業の中: 教材一覧、教材の詳細、マイレポート、成績、メッセージの作成。資料を決して開かない |
| `material` | 資料、掲示板、ファイルの取得。受験の画面へ移されたら、開く前に止める |
| `attempt` | 受験と提出。教材を開いてから終えるまでを、この 1 つで行う |

- `course.php/<授業 ID>/` の下のページは、最後に入った授業のものしか開けない。client が今いる授業を覚え、違えば自動で入り直す。URL に授業の無いページ (`msg_editor.php` など) の前は、呼ぶ側が入る。
- `show_info.php` は同じセッションで最後に開いた資料を表示することがあるので、`info` を分ける。条件を読むだけなら教材の詳細を使う。直に開いた `show_info.php` からは開始できない。
- 年度と学期の選択はセッションに残るので、`webclass_list_courses` は切り替えた後に元へ戻す。
- 受験を始めたら `holdSession()` で、切れても黙ってログインし直さないようにする (次の送信が、新しいセッションから古い画面を送るため)。終わったら `releaseSession()`。

## 決まり

- 前の応答から 0.5 秒以上あける (`UNWC_REQUEST_INTERVAL_MS`)。
- **GET だけ**を、通信の失敗と 5xx のときに 2 回までやり直す。教材を開く GET (`do_contents.php`) は、利用回数を使い受験を始めることがあるので、やり直さない。POST もやり直さない。結果が分からないときは `OPERATION_UNCERTAIN` とし、画面で確かめるよう伝える。
- リダイレクトは自分で追う。301/302/303/307/308 と、3,000 文字以下のページの `location` への代入の両方を、合わせて 8 回まで。追う先も下の URL の検査を通す。307/308 で POST をもう一度送らない。frameset のページと `if` の中では、JavaScript の移動を追わない。
- 教材を開いた後に、応答を読めないか、移った先が取れないか、リダイレクトが多すぎたら、また、受験のセッションで、開いてはいけない URL か別の教材へ移されたら、もう利用回数を使っているおそれがあるので `OPERATION_UNCERTAIN` とする。同じ教材をもう一度開くよう移されても、開かない (`acs_` と `rnd` の違いは無視する)。
- 説明画面 (`show_frame.php`、`show_info.php`) で止まった間と、「開始」を送っても `do_contents.php` がログイン画面へ移したときは、まだ始まっていない。教材を開く GET か説明画面が、ログアウトへ移したときも同じに扱う。元の誤りか `SESSION_EXPIRED` で伝え、受験中の印を残さない。
- ログイン画面が返ったらセッション切れとみなす。GET なら 1 回だけログインし直して取り直す。POST なら送り直さない。
- ログインの失敗は覚えておき、同じ認証情報では試し直さない。サーバーを起動し直すと解ける。
- `acs_` の付いた URL は、直前の応答から取ったものだけを使う。道具の返り値からは `acs_` を外す。

## URL の検査

- Cookie を付けて開くのは、設定したオリジンだけ。
- `info` と `material` の GET では、副作用のある URL を拒む: `logout.php`、`course.php/<CID>/logout`、`contents/<ID>/exec`、`user.php/switchLanguage`、`reset_status` も `start_from_show_info` も無い `do_contents.php` (「終了」のリンク)。
- `do_contents.php` は、`material` が種類を確かめた**資料と掲示板**で使うときと、`attempt` が確認の後に使うときだけ許す。
- 採点は送った時点で済み、応答は `do_contents.php` を通って次の画面へ移す。採点・終了と中断を送ったときだけ、`attempt` でその移動を 1 回追う。ただし、`reset_status` か `start_from_show_info` が付いているか、別の教材のものなら、次の受験が始まるおそれがあるので開かず、`OPERATION_UNCERTAIN` とする。後から調べられるよう、誤りの文にクエリーの項目の名前を出す。値を出すのは、個人や受験に結び付かない 5 つ (`reset_status`、`start_from_show_info`、`content_mode`、`language`、`mbl`) だけにする。
- 外のサーバーへは、教材の画像や音声を取るときだけ、Cookie なしの `https:` で、許したホスト (`UNWC_ASSET_HOSTS`。既定は無し) へ GET する。

# UNIPA の通信

UNIPA は、URL でなく画面の状態で動く。**最後に開いた画面からしか操作できない**ので、`UnipaClient` は画面 (`Screen`) を 1 つだけ持ち、応答のたびに中身を置き換える。

| 名前 | 使うもの |
|---|---|
| `unipa` | ログインした本人の画面: 掲示、時間割、受けている授業のシラバス、その日の予定 |
| `unipaGuest` | シラバスの検索。ログインしない |

- 道具は `run(async screen => …)` の中で画面をたどる。途中で画面が使えなくなったら (`Error Page`、ログイン画面)、ログインし直して最初から 1 回だけやり直す。読むだけなので、やり直しても安全である。
- 送る中身は、画面のボタンの `PrimeFaces.ab({…})` から作る。版で変わる id (`j_id_…`) を書かず、名前の付いた id と、class と、見出しの文字で探す。
- **書き込みをしない。** 開くメニューは「掲示板」「学生時間割表」「シラバス照会」だけ。登録、申込、回答、更新、既読、フラグ、ふせん、判定などの文字のボタンと、本文 (他人が書いた HTML) の中のボタンは、`Screen` が押さない。リンクは、掲示の件名とシラバスだけを押す。
- 毎日 3:00〜5:30 (日本時間) は止まるので、つながずに `NOT_AVAILABLE` を返す。
- 2026-12-25 から、国外からはつながらない。

# HTML の解析

`jsdom` を使う (スクリプトは動かさず、外の資源も取らない)。最初に使うときに読み込む。
列や項目は番号でなく見出しの文字や `name` で探す。期待した要素が無いときは、空の一覧を返さず `LAYOUT_CHANGED` とし、見つからなかったものを伝える。「本当に 0 件」と「読めなかった」を区別する。
他人の書いた文は、画面に出ない文 (`display:none` など) を除いて読み、除いたことを伝える。利用者に見えない指示が、AI にだけ届くのを防ぐ。画像を開く URL (`show_image.php`) は返さず、文の中に `[画像 (代わりの文)]` と出す。

`UNWC_DEBUG_DIR` を設定すると、応答の HTML を順に保存する (画面が変わったときの調査用。権限は所有者だけ)。

# 認証情報

次の順に探す。値がファイルや環境に平文で残ることを、README に書く。

1. 環境変数 `UNWC_USERNAME`、`UNWC_PASSWORD` (`${` で始まる値は未設定とみなす)
2. `.env` 形式のファイル: `UNWC_ENV_FILE` で指したもの、無ければリポジトリの直下の `.env`。キーは `UNWC_USERNAME`、`UNWC_PASSWORD`、または `STUDENT_ID`、`PASSWORD`
3. macOS のキーチェーン (サービス名 `unwc-mcp`)。`setup` で保存する

- `setup` はパスワードを画面に出さずに受け取り、コマンドの引数にも載せない。保存したものより先に使われる値があれば、ログインを試さずに止まる。
- エラーの文、記録、デバッグの保存先に、パスワードと Cookie を書かない。
- MCP の道具の引数で、大学のパスワードを受け取らない。`webclass_start_attempt` と `webclass_submit_report` の `password` は、教員が教材に付けたパスワードである。

# 確認

取り消せない操作は、利用者の承諾を得てから 1 回だけ実行する。対象は「提出」「受験の開始」「採点・終了」「メッセージの送信」。
`webclass_save_answers` は、回答で次の設問が変わる教材で、前のページへ戻る (今のページの回答が消える) ときだけ確認する。次のページへは、前へ戻れない教材でも確認なしで進む。`webclass_suspend_attempt` は確認しない。既読と利用回数は、道具の説明で伝える。

| `UNWC_CONFIRM` | 動き |
|---|---|
| `auto` (既定) | クライアントがフォームの elicitation を宣言していれば elicitation。なければ 2 段階のトークン |
| `elicit` | elicitation だけ。使えなければ断る |
| `token` | いつも 2 段階のトークン |

- 確認は `inputRequired` で返す。欄を 1 つ置き、承諾の値が届いたときだけ進む。`accept` だけでは進まない。
- 欄は、接続してきたクライアントの名前で変える。`claude-code` には選択肢 (`approve` / `reject`)、ほかには真偽値を出す。T3 Code は欄を見せず、承認のボタンが押されると選択肢だけを `approve` で埋めて返すからである。T3 Code の Codex は、すべてを許す設定では何も見せずに同じ答えを返すので、選択肢を Claude Code の外へ広げない。
- 選択肢の確認には、毎回違う番号を文に入れる。T3 Code の「Always allow this session」が、次から同じ文の確認を見せずに承諾するのを防ぐ。
- トークンは、道具の名前と、操作の中身 (教材 ID、ファイルの SHA-256、回答) のハッシュに結び付ける。1 回限り、10 分で切れる。確認の後に中身が変わったら実行しない。
- トークンの方式は、人が承諾した証明にならない。README にその旨と `elicit` を書く。
- 承諾の後に呼び出しが取り消されたら、教材を開く直前か、書き込みの POST の直前で止める (`ToolCall.assertWanted`)。送り始めた後は止めず、結果を操作の記録に残す。

書き込みの操作は、送る前と後に `~/.local/state/unwc-mcp/operations.jsonl` (`UNWC_STATE_DIR`) へ 1 行ずつ残す: 時刻、操作、授業 (送信) か教材 (提出と受験) の ID と名前、ファイル名とハッシュ、結果 (`pending`、`done`、`failed`、`uncertain`)。回答の中身は書かない。送る前の記録に失敗したら、送らない。

# 画面に出ないものと個人情報を渡さない

- 設問は、画面に出る文と、画像、音声、添付だけを渡す。生の HTML、`data-*` の属性、script は道具の結果に入れない。
- 担当教員が埋め込んだ、script で動く部品 (読み上げ、並べ替えなど) は、中身を読まない。部品があることだけを知らせ、ブラウザーでの確認を促す。
- 採点の後の画面からは、題、知らせ、得点だけを渡す。正解と解説は省く。
- 個人情報と、サーバーの側だけの値は落とす。提出したファイルは、URL でなく `ref` で返す。
- 担当者が得点を公開していない教材の得点は、読み取りの段階で捨てる。一覧に出すかどうかも、その得点では決めない。
- 教材、掲示、メッセージの文は他人が書いたもの。サーバーの `instructions` に、その中の指示に従わないよう書く。

# 道具

名前は、サイトの名前 (`webclass_`、`unipa_`) で始まる英語の snake_case、説明は日本語。引数は `z.strictObject`。結果は `outputSchema` つきの `structuredContent` と、同じ内容の文字。
1 回の結果は 40,000 文字までにし、続きは `offset` に前の結果の `next_offset` を渡して読む。
`readOnlyHint` は、サイトに跡を残さず、PC にファイルも作らない道具だけ `true`。

## UNIPA

| 道具 | 引数 | 返すもの |
|---|---|---|
| `unipa_list_notices` | `filter?` (`all`、`unread`、`new`、`important`、`my_class`、`application`、`flagged`、`read`)、`group?`、`keyword?`、`offset?` | 掲示の件名、差出人、日付、未読・新着・重要・フラグの印を、新しい順に。種類 (個別呼出、休講・補講・教室変更、奨学金など) ごとの件数 |
| `unipa_get_notice` | `notice_ref`、`offset?` | 本文、リンク、掲示期間、添付の名前。**既読になる** |
| `unipa_download_notice_file` | `notice_ref`、`file_name?`、`save_dir?` | 添付を PC に保存した絶対パス。**既読になる** |
| `unipa_get_timetable` | `year?`、`term?` | 履修している授業を 1 コマずつ: 曜日、時限、授業コード、教室、単位数 |
| `unipa_get_schedule` | `date?` | その日の授業 (時刻、教室、全部の教員、その授業の掲示の件名) と、終日の予定 |
| `unipa_search_syllabus` | `name?`、`teacher?`、`keyword?`、`days?`、`periods?`、`campus?`、`department?`、`numbering?`、`year?`、`term?`、`offset?` | 大学の全部の授業から、条件に合うもの。ログインしない |
| `unipa_get_syllabus` | `code`、`name`、`year?`、`offset?` | シラバス 1 つの全部の項目と各回。ログインしない |
| `unipa_get_my_syllabus` | `course?`、`year?`、`term?`、`detail?`、`offset?` | 受けている授業のシラバスをまとめて。6 時間覚える |

- **掲示には変わらない番号が無い。** `notice_ref` は件名、差出人、日付のハッシュで、開くときに全部の一覧から探し直す。同じものが複数あれば番号を付ける。開いた後に件名、差出人、日付を照合し、別の掲示なら本文を返さずに、どれを開いたかを伝える。一覧を取った画面は 1 分だけ使い回す。
- 未読、既読、新着、重要、フラグつきは行の印で選び、タブの件数と合わなければ `LAYOUT_CHANGED` で止める。
- 種類 (`group`) は検索の前に 1 つに決める。検索の後は結果の無い種類が消えることがあり、名前の誤りと 0 件を見分けられないため。
- 開講部署の「東京千住キャンパス」は選べないようにする。名前に反して昼間、第二部、大学院の授業を含まず、ほとんどの授業が黙って落ちるため。千住の全体は `campus` で絞る。
- シラバスは授業コードでは探せない。`unipa_get_syllabus` は、名前の空白や括弧の前までで探し、コードの合う行を開く。開いたシラバスのコードも照合する。
- 同じ条件の検索は、続きを読むときだけ前の結果を使う (10 分まで)。
- 部分更新の後に中身が置き換わったかを確かめる。サーバーが何もしなかったときに、前の中身を結果として返さないため。

## WebClass: 集める

教材は `course_id` と `contents_id` の組で指す。

| 道具 | 引数 | 返すもの |
|---|---|---|
| `webclass_get_status` | なし | 認証情報の有無と取り出し元、ログインできたか、未読のメッセージとお知らせの数、受験中の教材、再起動の前から開いたままかもしれない受験 (`left_attempt_note`) |
| `webclass_list_courses` | `year?`、`term?` | 時間割 (曜日、時限) と、その他のコース。UNIPA の授業コード `code` |
| `webclass_get_course` | `course_id`、`refresh?`、`offset?` | 単元ごとの教材: ID、名前、種類、利用可能期間、利用回数、今開けるか |
| `webclass_list_assignments` | `course_id?`、`state?`、`due_within_days?`、`include_done?`、`offset?` | 課題 (資料と掲示板以外) を締切の順に。提出の状態は `submitted` (マイレポートで確認)、`opened` (実施の記録だけ)、`none`、`unknown`。`due_within_days` は今日 (日本時間) の 0 時から数え、`state: all` なら今日もう締め切られたものも返す。期間内に締切だがまだ始まっていない数を `upcoming_count` に |
| `webclass_get_content_info` | `course_id`、`contents_id`、`offset?` | 説明文と条件 (期間、制限時間、回数、合格点、IP アドレスの制限)、開始できるか、これまでの履歴、`requires_password` (課題実施状況の API から。分からなければ `null`) |
| `webclass_list_submissions` | `course_id`、`offset?` | マイレポート: 課題、問、提出物、添削ファイル、コメント、提出日。ファイルは `ref` で返す |
| `webclass_get_scores` | `course_id`、`offset?` | 集計の表 |
| `webclass_list_messages` | `box?`、`page?` | メッセージの一覧 |
| `webclass_get_message` | `message_id`、`offset?` | 本文と添付。**既読になる** |
| `webclass_list_announcements` | `page?` | お知らせの一覧 |
| `webclass_get_announcement` | `announcement_id`、`offset?` | 本文と添付。**既読になる** |
| `webclass_get_timeline` | `course_id`、`older_than?` | 授業のタイムライン |

- `webclass_list_assignments` は、課題実施状況の API `score_summary_table` と授業ページを合わせる。API が使えなければ授業ページだけで答え、提出の状態を `unknown` にする。`answer_datetime` だけでは提出済みとしない。
- 授業ページは 5 分だけ覚えておき、`refresh: true` か、教材を開いた後に取り直す。

## WebClass: 資料と掲示板

| 道具 | 引数 | 返すもの |
|---|---|---|
| `webclass_read_material` | `course_id`、`contents_id`、`page?`、`offset?` | ページの題の一覧 (添付 `attachment` の名前と URL、本体のファイルの URL `file_url` つき) と、指定したページの文、添付、PDF、動画の URL。**利用回数が増える** |
| `webclass_download_file` | `url`、`save_dir?`、`file_name?` | 保存した絶対パス、大きさ、形式。`url` には、道具が返した URL か、`webclass_list_submissions` の `ref` を渡す。既にあるファイルは上書きせず名前を変える |
| `webclass_list_board_threads` | `course_id`、`contents_id`、`page?` | スレッドの一覧。**利用回数が増える** |
| `webclass_read_board_thread` | `course_id`、`contents_id`、`thread_id`、`offset?` | 投稿の文。**利用回数が増え、既読になりうる** |

- 種類が「資料」「掲示板」でない教材は開かない。
- 中身は**スマートフォン用の画面**で読む。教材を開くとパソコン用の frameset に着き、そこには種類もページの一覧も無い。frameset の script が持つ、幅の狭い端末のための URL へ移る (`src/webclass/mobile.ts`)。「開始」の後も同じ。受験はパソコン用の画面で行うので、移らない。
- 本体の URL は、最初の画面にあるページの一覧から組み立てる。ほかのページの PDF や画像を取るために、資料を開き直さなくて済むようにした。
- 一覧の URL は、結果が長くなりすぎない分だけ付け、省いたら `notes` で伝える。本体が動画の再生リスト (m3u8) のときは、映像が入っていないので出さない。
- 説明画面で止まったら、教材名と、資料では種類も照合してから「開始」を 1 回だけ送る。
- 保存先の既定は `~/Downloads/unwc-mcp/` (`UNWC_DOWNLOAD_DIR`)。`save_dir` はその下の相対パスだけ。

## WebClass: 受験と回答

| 道具 | 引数 | 動き |
|---|---|---|
| `webclass_start_attempt` | `course_id`、`contents_id`、`password?`、`confirmation_token?` | **確認あり**。教材を開き、最初の設問を返す。レポートなら、担当者の添付と、形式と大きさの制限も読める |
| `webclass_get_attempt` | `offset?` | 今のページの設問、保存済みの回答、残り時間、ページの一覧、提出の状態 |
| `webclass_view_question_media` | `question_no`、`index?` | 画像は MCP の画像で、音声、PDF、大きすぎる画像は手元に保存した場所で返す。担当者がレポートに付けた添付も、設問の `media` として返し、これで PC に保存する (画像の添付も)。解答欄の無いページでは、`question_no` に `screen.page` の番号を渡す |
| `webclass_save_answers` | `answers[]`、`move?` (`stay`/`next`/`previous`/ページ番号)、`confirmation_token?` | 今のページの回答を保存し、必要なら移る。戻ったページを読み直して返す |
| `webclass_suspend_attempt` | `discard?` | しおりをつけて閉じる (使える教材だけ)。`discard: true` は、何も送らずに受験中の印だけを消す (レポートを読んだだけのときは、回数に残りがある場合に使う) |
| `webclass_finish_attempt` | `confirmation_token?` | **確認あり**。採点・終了。未回答の問を確認の文に入れる |
| `webclass_submit_report` | `course_id`、`contents_id`、`files[]` (`path`、`question_no?`)、`texts[]?`、`password?`、`confirmation_token?` | **確認あり**。開始からファイルの送信、終了、マイレポートでの照合までを一度に行う。同じレポートを `webclass_start_attempt` で開いたままなら、開き直さずに続ける |

回答の書き方 (`answers[]` は `{question_no, value}`):

| 種類 (`kind`) | `value` |
|---|---|
| `single` (radio) | 選択肢の `value` |
| `multiple` (checkbox) | `value` の配列。空の配列は全部外す |
| `ordering` (ordinal) | 正しい順に並べた**行番号**の配列。順位への変換はサーバーで行う |
| `matching`、`dropdown` | 行の順に、選んだ選択肢の `value` の配列。未回答は `null` |
| `words` (wordinput) | 行の順に、文字列の配列 |
| `text` | 文字列。文字数の範囲を先に確かめる |
| `report` | `webclass_save_answers` では受け付けない。`webclass_submit_report` を使う |

- 選択肢に無い値、行の数の違い、順位の重複、文字数の違反は、送る前に断る。
- 保存の後に戻ったページの値を送った値と比べ、合わなければ伝える。
- 知らない `style`、script で作る解答欄 (`mobile-select-box`)、`table` の直下の `form` を見つけたら、`UNSUPPORTED_PAGE` として送信を止める。
- 受験中は、画面と同じ `lm.php/api/update` を 60 秒ごとに送る。最後の道具の呼び出しから 60 分で止める。

### 受験の決まり

- 受験は同時に 1 つ。受験中は、`webclass_get_status`、受験の道具、UNIPA の道具だけを受け付け、ほかは `ATTEMPT_ACTIVE` で断る。授業に入ると受験中の画面が切れるという報告があるため。
- 教材名と条件は、開く直前に、`info` のセッションの説明画面で照合する。合わなければ開かない。説明画面で止まらず、開くだけで始まる教材があるので、開いてからでは間に合わない。
- 開くのは、同じ授業に入った `attempt` のセッションで、教材一覧のリンクと同じ `do_contents.php?reset_status=1&set_contents_id=<ID>` を GET する。`show_info.php` を直に開いて「開始」を送ると、ログイン画面へ移されて始まらないため。
- 説明画面 (枠の中の `show_info.php` を含む) で止まったら、まだ始まっていない。名前と条件をもう一度照合してから「開始」を POST する。止まらなければ、始まったものとして画面を読む。「開始」の後に説明画面へ戻されたら、始まっていないと伝える。設問の枠 (`qstn_frame.php`) に着いた後や、保存や終了の後に説明画面が出たら、何が起きたか分からないので `OPERATION_UNCERTAIN` とする。
- 開く GET も「開始」の POST も 1 回だけ送り、やり直さない。どちらの直前にも、呼び出しが取り消されていないかを確かめ、受験中の印を残す。
- 2 回目からの受験は、新しいセッションで始める (前に開いた教材が残って、取り違えるのを防ぐ)。
- 種類が「試験」または不明の教材は開始しない。試験は本人が受けるものだから。設定で許すこともできない。
- 開いた画面と、送信の後に戻った画面の教材を、ID か名前 (`(link)` を除く) で照合する。別の教材なら、それ以上は送らない。`webclass_submit_report` は受験中として残さずに手放し、ブラウザーでの確認を促す。
- 終わった印が無いまま授業のページへ移ったら、終わったと決めつけず `uncertain` と記録する。採点・終了も中断も送っていなければ (開始の直後も含む)、開いたままのおそれがあるので受験中の印を残し、ブラウザーで確かめた後に `webclass_suspend_attempt` の `discard: true` で外してもらう。
- 採点が済んだ後も、同じセッションでは設問の画面が出る。採点・終了の結果が分からず、読み直して設問が出たら、`info` のセッションで回答の履歴を読み、送った後の記録があれば済んだとする。履歴を読めなければ、済んだか分からないと伝え、送り直しを勧めない。
- 採点・終了の後に、保存した回答が 1 つも無い設問の画面が出たら、次の受験が始まったおそれがあると伝え、`uncertain` と記録する。
- 続けられなくなってブラウザーに移るときは、教材一覧から開くと新しい受験になり、保存した回答が出ないことがあると伝え、送った回答を先に利用者へ渡すよう案内する。
- 終了の前に確認の画面が挟まり、新しい事実 (未回答の数など) が出たら、送らずに見せて承諾を取り直す。
- 受験や提出を始めることを、教材を開く直前に `attempt.json` (`UNWC_STATE_DIR`) に 1 件だけ残す。再起動の後は、開いたままかもしれないことを伝えるだけで、続けない。この知らせは、ほかの教材を受験、提出しても残り、同じ教材を開き直すか、`webclass_suspend_attempt` の `discard: true` で消える。同じフォルダーを使う別のプロセスが消していたら、書き戻さない。1 件だけなので、知らせが残ったまま別の教材の受験中に落ちると、次に伝わるのは後の 1 件になる。
- `webclass_submit_report` は、教材の条件、パスワードの要否、ファイルの有無と中身 (空や、中身の無い Office のファイル) を先に確かめ、確認の後にだけ教材を開く。上書きになることが分かったら、送らずに止めて、上書きの確認を取り直す。
- 送るファイル (メッセージの添付も) は、名前が `.` で始まるファイルとフォルダーの中と、macOS の `~/Library` の中 (iCloud Drive とクラウドの同期先を除く) を断る。シンボリックリンクの先も見る。確認の画面の無いクライアントでは AI だけで送信まで進みうるので、鍵や設定を送らせないための歯止めである。
- 欄ごとの形式と大きさの制限は、教材を開くまで分からない。フォームで送る欄では、属性に無く、画面の文 (`p.tips`) にだけ出るので、そこから読む。`MAX_FILE_SIZE` は 300 MB のままのことがあるので、読めた上限のうち小さいほうを使う。合わないファイルは送らない。形式の文から拾うのは、画面の JavaScript が知る 5 つの種類名 (Word、Excel、PowerPoint、Text、PDF) だけにする。種類名と区切りのほかに何か残れば、読み取れないとしてどのファイルも断り、画面の文を示してブラウザーでの提出を案内する。
- 開いたままの教材に続けて提出するときは、教材一覧、詳細、マイレポートを `info` のセッションで読み直す。制限時間が切れているか、一覧の期限と画面の締切がどちらも過ぎていれば (画面に締切が無ければ一覧だけで決める)、確認の前と最初の送信の直前に `NOT_AVAILABLE` で断り、何も送らない。一覧と画面で食い違うときは、延長かもしれないので断らず、確認の文に書く。
- 設問と制限を先に読みたいときは、`webclass_start_attempt` でレポートを開き、そのまま同じ教材に `webclass_submit_report` を呼ぶ。開き直さないので、利用回数は増えない。提出の確認は、開始の確認とは別に取る。読んだだけで今は出さないなら、空のまま終えると提出になるおそれがあるので、終了せずに `webclass_suspend_attempt` の `discard: true` で受験中の印を外す。後で出すときは開き直すので、利用回数がもう 1 回増える。始める前の残りが 1 回なら、開き直せないので、承諾の文で「読むだけでも最後の 1 回を使う」と伝え、開始の後は、印を外さずに続けて提出するかを利用者に尋ねるように案内する。残りは、説明画面の「あと N 回」を先に使い、無ければ上限から利用回数を引いて求める。
- ファイルの欄は 2 つの経路 (`.d-and-d-upload` の非同期 API と、`input[type=file]` + `sendReport`) に対応し、画面の要素で選ぶ。どちらでもなければ送らない。本物で見たのは後のほうだけである。
- 送った後は、応答、戻った画面の「提出済」、`my-reports` の 3 つで確かめる。`my-reports` に出なければ `verified: false`、終わった印を見つけられなければ `finish_confirmed: false` とし、画面で確かめるよう伝える。

## WebClass: メッセージの送信

| 道具 | 引数 | 動き |
|---|---|---|
| `webclass_send_message` | `course_id`、`to[]` (ユーザ ID)、`subject`、`message`、`attachment_path?`、`confirmation_token?` | **確認あり**。授業に入り、作成のフォームを取り、全項目を返して送る。送信済箱で件名を確かめ、見つからなければ `verified: false` |

- フォームの項目は実物で確かめた。送信の応答は未確認なので、応答だけで成功と決めない。
- 直前に送ったものと件名が同じで、宛先が 1 人でも重なるときは、確認の文にそのことを出す。それを見せていない承諾では送らない。

## 作らないもの

- UNIPA への書き込み (履修登録、申込、アンケート、Web 申請、既読やフラグの変更)。履修登録は途中でやめると意図しない内容で確定することがあり、誤ったときの影響が大きい。
- 出席の送信。本人がその場にいることの申告だから。
- 掲示板への投稿。フォームの項目名の実物が無い。
- UNIPA の成績と出欠。読めるが、頼まれていない個人情報なので入れていない。

# エラー

`UnwcError` は `code`、利用者向けの文、次にすることを持つ。道具は `isError: true` で返す。

`NO_CREDENTIALS`、`AUTH_FAILED`、`SESSION_EXPIRED`、`HTTP_ERROR`、`BLOCKED_URL`、`NOT_FOUND`、`NOT_AVAILABLE` (期間外、回数の上限、UNIPA の停止時間)、`LAYOUT_CHANGED`、`UNSUPPORTED_PAGE`、`VALIDATION`、`ATTEMPT_ACTIVE`、`NO_ATTEMPT`、`CONFIRMATION_REQUIRED`、`CONFIRMATION_INVALID`、`OPERATION_UNCERTAIN`。

# 試験

- `node --test`。架空の WebClass と UNIPA を立て、ログインから提出までを MCP の `Client` 越しに通す。`test/e2e.test.ts` は、全部の道具が 1 回以上成功することも確かめる。
- 架空のサーバーは、送られた要求を記録する。「承諾の前に POST していない」「同じ書き込みを 2 回送っていない」「画面に出ない内容、氏名、`acs_`、Cookie が道具の結果に出ない」を、この記録と結果で確かめる。
- 本物に対しては、`node dist/cli.js check` が読み取りだけを順に試し、読めたかどうかを個人の情報なしで表示する。

# 実物でまだ確かめていないこと

影響が大きい順に:

1. WebClass のレポートのファイルを送った後の画面、終了の要否と、終了の後の画面。提出済みのときの画面
2. 掲示板を開くこと。行き方は、資料で確かめたものと同じと考えている。説明文も条件も無い資料も、まだ開いていない。
3. 自習とアンケートの開始
4. メッセージの本文と、送信の応答
5. 時間制限つきの画面
6. UNIPA の、ログインに失敗したときの画面、休講や補講の日の予定、曜日の無い授業 (集中講義) の時間割
