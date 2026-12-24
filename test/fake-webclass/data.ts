import { createHash } from 'node:crypto';

/** 値はすべて架空。 */
export interface FakeContent {
  id: string;
  name: string;
  kind: string;
  /** `2026/04/01 09:00` の形。両方あるときだけ、利用可能期間が出る。 */
  start?: string;
  end?: string;
  execCount?: number;
  /** 説明画面の説明文 (HTML)。 */
  description?: string;
  /** 説明画面の条件。 */
  restrict?: string[];
  absolute?: string[];
  /** 開始のボタンを出さない (回数の上限など)。 */
  notStartable?: boolean;
  /** 開始に要るパスワード。 */
  password?: string;
  latestPost?: string;
  unitContents?: string[];
}

export interface FakeFolder {
  id: string;
  title: string;
  contents: FakeContent[];
}

export interface FakeCourse {
  id: string;
  name: string;
  /** 月曜日 = 1。空なら「その他のコース」に出る。 */
  slots: { day: number; period: number }[];
  category?: string;
  term?: string;
  memo?: string;
  notice?: string;
  folders: FakeFolder[];
}

/** 名前から決まる、架空の 32 桁の ID。試験からも同じ ID を求められる。 */
export const fakeId = (name: string): string => createHash('md5').update(`fake:${name}`).digest('hex');

export const COURSE_ID = '202699X0000P0A0201';
export const OTHER_COURSE_ID = '202699Y0000P0B0201';
export const MERGED_COURSE_ID = fakeId('合同クラス');
/** 受験と提出の試験で使う教材がある授業。教材の癖の表は routes/attempt.ts にある。 */
export const ATTEMPT_COURSE_ID = fakeId('その他のコース');

/** 今から days 日後の、画面と同じ形の日時 (日本時間)。 */
export function fakeDate(days: number, time = '23:59'): string {
  const date = new Date(Date.now() + 9 * 3_600_000 + days * 86_400_000);
  return `${date.toISOString().slice(0, 10).replaceAll('-', '/')} ${time}`;
}

const content = (name: string, kind: string, more: Partial<FakeContent> = {}): FakeContent => ({ id: fakeId(name), name, kind, ...more });

export function createCourses(): FakeCourse[] {
  return [
    {
      id: COURSE_ID,
      name: '架空学概論(1X)',
      slots: [
        { day: 1, period: 2 },
        { day: 3, period: 3 }
      ],
      notice: '締切が近い課題があります。',
      folders: [
        {
          id: fakeId('単元 資料'),
          title: '資料と連絡',
          contents: [
            content('第1回 スライド', '資料', { execCount: 3 }),
            content('第2回 スライド', '資料', { description: '<div>印刷して持ってくること。</div>', execCount: 0 }),
            content('質問の部屋', '掲示板', { latestPost: '最新の投稿 3日前', execCount: 1 }),
            content('会議', '')
          ]
        },
        {
          id: fakeId('単元 課題'),
          title: '',
          contents: [
            content('第1回 レポート', 'レポート', {
              start: fakeDate(-7, '09:00'),
              end: fakeDate(3),
              description: '感想を <b>A4 で 1 枚</b> 書く。<br>PDF で出すこと。',
              absolute: [`利用可能時間 [${fakeDate(-7, '09:00')}〜${fakeDate(3)}]`]
            }),
            content('第2回 レポート', 'レポート(成績非公開)', { start: fakeDate(5, '09:00'), end: fakeDate(12) }),
            content('第0回 レポート', 'レポート', { start: fakeDate(-30, '09:00'), end: fakeDate(-20), execCount: 1 }),
            content('用語の確認 & 練習', '自習', {
              execCount: 2,
              restrict: ['実行回数 [3 回まで]', '制限時間 [10 分]', '合格点 [80点]'],
              absolute: ['あと 1 回実施できます。']
            }),
            content('回数を使い切った自習', '自習', {
              execCount: 1,
              restrict: ['実行回数 [1 回まで]'],
              absolute: ['利用可能な回数に達しました'],
              notStartable: true
            }),
            content('中間試験', '試験', { password: 'himitsu', restrict: ['指定されたパスワードを入力してください。'] }),
            content('授業アンケート', 'アンケート'),
            content('第1週のまとめ', 'ユニット', { unitContents: ['第1回 スライド', '用語の確認'] })
          ]
        }
      ]
    },
    { id: OTHER_COURSE_ID, name: '架空実験', slots: [{ day: 5, period: 1 }], folders: [] },
    { id: MERGED_COURSE_ID, name: '架空実験（合同）', slots: [{ day: 5, period: 1 }], folders: [] },
    {
      id: fakeId('その他のコース'),
      name: '架空の安全講習2026',
      slots: [],
      category: '架空センター',
      term: '2026 通年 - -',
      memo: '全員が受けること。',
      folders: [
        {
          id: fakeId('単元 受験'),
          title: '受験の練習',
          contents: [
            content('全種類の自習', '自習'),
            content('全問1ページの自習', '自習'),
            content('部品の自習', '自習'),
            content('音声と画像の自習', '自習'),
            content('前へ戻れない自習', '自習'),
            content('しおりの無い自習', '自習'),
            content('回答で進む自習', '自習'),
            content('全部答えるまで終われない自習', '自習'),
            content('移されて終わる自習', '自習'),
            content('確認が挟まる自習', '自習'),
            content('時間制限の自習', '自習', { restrict: ['制限時間 [5 分]'] }),
            content('1 回だけの自習', '自習', { restrict: ['実行回数 [1 回まで]'], absolute: ['あと 1 回実施できます。'] }),
            content('パスワードの自習', '自習', { password: 'kakuu-pass', restrict: ['指定されたパスワードを入力してください。'] }),
            content('知らない種類の自習', '自習'),
            content('選択部品の自習', '自習'),
            content('架空のユニット', 'ユニット')
          ]
        },
        {
          id: fakeId('単元 提出'),
          title: '提出の練習',
          contents: [
            content('フォームのレポート', 'レポート'),
            content('添付のあるレポート', 'レポート(成績非公開)', {
              description: '解答用紙に書く。<br />PDF で出すこと。',
              absolute: [`利用可能時間 [${fakeDate(-7, '18:00')}〜${fakeDate(60)}]`]
            }),
            content('非同期のレポート', 'レポート'),
            content('複数のファイルのレポート', 'レポート'),
            content('複数の問のレポート', 'レポート'),
            content('2 ページのレポート', 'レポート'),
            content('確認が挟まるレポート', 'レポート')
          ]
        }
      ]
    }
  ];
}
