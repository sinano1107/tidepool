// #4149 / spec #4144: 盤面が GitHub に書く本文の組み立て —— agent の書いた中身では issue の参照と @ を効かなくし、定型フッタ・Closes・帰属の段落は素のまま足す。

/** GitHub が issue と PR の本文に取る字数の上限 —— code point で数える(#3273・#3577 の実測)。コメントの上限は UTF-8 で 262,144 バイトで、
 *  この値で切れば UTF-16 の単位でも code point でも収まる(#3577 の実測。拒否の文言はコメントでも `maximum is 65536 characters`)。 */
export const GITHUB_BODY_MAX = 65536;
export const GITHUB_PR_TITLE_MAX = 256;

/** issue と PR の参照(URL・owner/repo#N・GH-N・#N)と @ の名指し(個人と team)—— 前に閉じるキーワードがあるかを問わず全部(spec #4144
 *  user story 28)。URL は scheme も host も無い `owner/repo/issues/N` でも GitHub が参照にする。`\b` は `_` を語の字に数えて `_@x_` を
 *  見逃すので、境界は英数字で取る。英数字の後の @ はメールアドレス。パスの形は語の頭からだけ試す —— 長い語の各位置から試すと字数の2乗で遅い。 */
export const REFERENCE =
  /(?<![\w.-])(?:https?:\/\/)?(?:[\w.-]+\/){1,2}[\w.-]+\/(?:issues|pull)\/\d+|(?<![\w.-])[\w.-]+\/[\w.-]+#\d+|(?<![A-Za-z0-9])GH-\d+|#\d+|(?<![A-Za-z0-9])@[A-Za-z0-9][A-Za-z0-9-]*(?:\/[A-Za-z0-9-]+)?/gi;

/** ADR 0462 決定1・3: 参照を前から順に backtick で包む(commit message と PR title)。直前と直後が backtick の参照は包まれていて、包み直さない
 *  —— backtick の対は数えないので、閉じていない backtick の後でも包んだ出力と判定が食い違わない。原文の上で1度に置き換えないのは、包んだ閉じの
 *  backtick が後ろの参照の前読みの壁を外すから(`#1@x` の `@x`)。commit-msg hook は同じ手順を写して持つ(`commitMsgHook`)。 */
function wrapInBackticks(text: string): { text: string; wrapped: string[] } {
  const reference = new RegExp(REFERENCE);
  const wrapped: string[] = [];
  for (let match = reference.exec(text); match; match = reference.exec(text)) {
    const end = match.index + match[0].length;
    if (text[match.index - 1] === "`" && text[end] === "`") continue;
    wrapped.push(match[0]);
    text = `${text.slice(0, match.index)}\`${match[0]}\`${text.slice(end)}`;
    reference.lastIndex = end + 2;
  }
  return { text, wrapped };
}

export const wrapReferencesInBackticks = (text: string): string => wrapInBackticks(text).text;

/** 包まれていない参照 —— 包めば包まれる分。 */
export const unwrappedReferences = (text: string): string[] => wrapInBackticks(text).wrapped;

/** 文字参照の `&` —— `&#35;12` や `&commat;x` は描画で `#` や `@` になり参照として効く。 */
const CHARACTER_REFERENCE = /&(?=#\d+;|#x[0-9a-f]+;|[a-z][a-z0-9]*;)/gi;

/** 参照を `<code>` で包む。backtick の span と違い、包みが中身の backtick と組むことも、HTML block の中で字面に落ちることも無いので、
 *  地の文・fence・span・HTML のどこでも包む(code の中では `<code>` の字面が見えるだけ)。`\` の直後だと `<` が escape されるので空白で離す。
 *  `<code>` の中でも `https://` と `www.` は自動リンクになり issue を指すので、`:` と `.` は文字参照で書く(描画の字面は同じ)。 */
function neutralize(text: string): string {
  return text.replace(CHARACTER_REFERENCE, "&amp;").replace(REFERENCE, (match: string, at: number, whole: string) => {
    const inert = match.replace(/[:.]/g, (c) => `&#${c.charCodeAt(0)};`);
    return `${whole[at - 1] === "\\" ? " " : ""}<code>${inert}</code>`;
  });
}

/** agent の書いた中身(`content`)→ 盤面の段落(`trailer`、包まない)。GitHub の上限を超えるなら、中身の頭を切って fenced code に入れ、
 *  `taskId` を名指す印を付ける —— code の中では参照も効かず、中身の構文が後ろの段落を呑むこともない。字数は UTF-16 の単位で数える:
 *  code point 以上になるので、GitHub がどちらで数えても超えない。 */
export function composeGitHubBody({ content, trailer, taskId }: { content: string | null; trailer: string[]; taskId: string }): string {
  const join = (text: string) => [...(text ? [text] : []), ...trailer].join("\n\n");
  const whole = join(neutralize(content ?? ""));
  if (whole.length <= GITHUB_BODY_MAX) return whole;
  const chars = [...(content ?? "")];
  const marker = `[Cut at GitHub's limit of ${GITHUB_BODY_MAX} characters. The full text is in board task ${taskId}.]`;
  const cut = (keep: number) => {
    const kept = chars.slice(0, keep).join("");
    // 中身のどの backtick の連なりより長い fence —— 中身のどの行も fence を閉じない
    const fence = "`".repeat((kept.match(/`+/g) ?? []).reduce((longest, run) => Math.max(longest, run.length + 1), 3));
    return join(`${fence}\n${kept}\n${fence}\n\n${marker}`);
  };
  // 本文の長さは残す字数について単調 —— 収まる最大を二分探索で取る。包む分で超えた中身は、丸ごと fence に収まることもある
  let [fits, over] = [0, chars.length + 1];
  while (over - fits > 1) {
    const mid = Math.floor((fits + over) / 2);
    if (cut(mid).length <= GITHUB_BODY_MAX) fits = mid;
    else over = mid;
  }
  return cut(fits);
}
