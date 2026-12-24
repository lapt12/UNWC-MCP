/** 架空の UNIPA の状態。画面ごとの値は、screens/ の担当が持つ。 */
export interface FakeUnipaState {
  username: string;
  password: string;
  /** 届いた要求。試験は、これで「書き込みを送っていない」などを確かめる。 */
  requests: FakeUnipaRequest[];
  /** true にすると、次の要求に「別の画面で操作されたため…」の Error Page を返し、セッションを捨てる。 */
  expireNext: boolean;
  /** 入れると、次の要求にこの応答をそのまま返す。cut は、本文の途中で切る。 */
  replyNext?: FakeReply | undefined;
  /** 入れると、パスワードの届いた要求に、いつもこの応答を返す。 */
  replyLogin?: FakeReply | undefined;
}

export interface FakeReply {
  status?: number;
  headers?: Record<string, string>;
  body?: string;
  cut?: boolean;
}

export interface FakeUnipaSession {
  kind: 'none' | 'guest' | 'student';
  /** 今開いている画面。null はホームか、まだ開いていない。 */
  screen: FakeScreen | null;
  /** 画面が覚えている値 (選んだタブ、検索の条件など)。画面を開き直すと空になる。 */
  memory: Record<string, unknown>;
}

export interface FakeUnipaRequest {
  method: string;
  path: string;
  /** フォームの項目を、届いた順に並べたもの。 */
  fields: [name: string, value: string][];
  /** 部分更新 (Faces-Request: partial/ajax) か。 */
  partial: boolean;
  /** 部分更新なら jakarta.faces.source、そうでなければ空。 */
  source: string;
  session: FakeUnipaSession;
}

/** 1 つの画面。メニューから開く。 */
export interface FakeScreen {
  /** メニューの文字。ホームは ''。 */
  menu: string;
  /** フォームの action。 */
  path: string;
  /** funcForm の中と、funcForm の外に置くダイアログの HTML。トークンと ViewState は index.ts が、全部の form に付ける。 */
  render(session: FakeUnipaSession, state: FakeUnipaState): { form: string; dialogs?: string };
  /**
   * 部分更新の応答。id と、その要素ごと (outerHTML) の組。undefined なら、実物と同じく ViewState だけを返す。
   * funcForm だけは、render の form と同じく中身だけでもよい。form のトークンは index.ts が付け、ViewState は付けない。
   */
  partial(request: FakeUnipaRequest, state: FakeUnipaState): Record<string, string> | undefined;
  /** ボタンを押したふつうの POST でファイルを返すとき。 */
  file?(request: FakeUnipaRequest, state: FakeUnipaState): { name: string; type: string; data: Buffer } | undefined;
}
