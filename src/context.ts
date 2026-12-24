import { readLeftAttempt, saveOpenAttempt } from './attempt/state.ts';
import type { ActiveAttempt, LeftAttempt } from './attempt/state.ts';
import type { Config } from './config.ts';
import { Confirmations } from './confirm.ts';
import { CredentialStore } from './credentials.ts';
import { RequestGate, WebClassClient } from './http/client.ts';
import { DebugRecorder } from './http/debug.ts';
import { OperationLog } from './oplog.ts';
import { UnipaClient } from './unipa/client.ts';
import { CoursePages } from './webclass/contents.ts';

/** 道具が使う部品。プロセスで 1 つだけ作り、McpServer を作り直しても使い続ける。 */
export interface AppContext {
  readonly config: Config;
  readonly credentials: CredentialStore;
  /** トップ、メッセージ、お知らせ、未読の数、課題実施状況の API。授業に決して入らない。 */
  readonly top: WebClassClient;
  /** 授業の中: 教材一覧、教材の詳細、マイレポート、成績、メッセージの作成。資料を決して開かない。 */
  readonly info: WebClassClient;
  /** 資料、掲示板、ファイル。 */
  readonly material: WebClassClient;
  /** 受験と提出。 */
  readonly attempt: WebClassClient;
  /** UNIPA。ログインした本人の画面: 掲示、時間割。 */
  readonly unipa: UnipaClient;
  /** UNIPA のシラバスの検索。ログインしない。 */
  readonly unipaGuest: UnipaClient;
  /** 授業ページ。info で取り、5 分だけ覚える。 */
  readonly coursePages: CoursePages;
  readonly confirmations: Confirmations;
  readonly operations: OperationLog;
  /** 変えると、サーバーが起動し直しても分かるよう、状態のフォルダーにも残る。 */
  activeAttempt: ActiveAttempt | null;
  /** 起動したときに残っていた、前のプロセスの受験。伝えるだけで、続けない。 */
  leftAttempt: LeftAttempt | null;
  /** 道具の呼び出しを 1 つずつにする。support.ts が使う。 */
  exclusive<T>(run: () => Promise<T>): Promise<T>;
}

export function createContext(config: Config, credentials = new CredentialStore()): AppContext {
  const dependencies = { config, credentials, gate: new RequestGate(config.requestIntervalMs), debug: new DebugRecorder(config.debugDir) };
  const info = new WebClassClient('info', dependencies);
  let last: Promise<unknown> = Promise.resolve();
  let active: ActiveAttempt | null = null;
  return {
    config,
    credentials,
    top: new WebClassClient('top', dependencies),
    info,
    material: new WebClassClient('material', dependencies),
    attempt: new WebClassClient('attempt', dependencies),
    unipa: new UnipaClient('student', dependencies),
    unipaGuest: new UnipaClient('guest', dependencies),
    coursePages: new CoursePages(info),
    confirmations: new Confirmations(config.confirmMode),
    operations: new OperationLog(config.stateDir),
    get activeAttempt() {
      return active;
    },
    set activeAttempt(attempt) {
      if (attempt === active) return;
      active = attempt;
      // 印がもう無ければ、同じフォルダーを使う別のプロセスで、終えたか確かめている。書き戻すと、知らせがよみがえる。
      if (this.leftAttempt && !readLeftAttempt(config.stateDir)) this.leftAttempt = null;
      // 前のプロセスの受験を利用者がまだ確かめていなければ、消さずに書き戻し、次の起動でも伝える。
      saveOpenAttempt(config.stateDir, attempt ?? this.leftAttempt);
    },
    leftAttempt: readLeftAttempt(config.stateDir),
    exclusive(run) {
      const turn = last.then(run);
      last = turn.catch(() => undefined);
      return turn;
    }
  };
}
