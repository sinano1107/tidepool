import { expect, it } from "vitest";
import { BOARD_APP_LOGIN, type Issue, type IssueComment } from "../src/github.js";
import { classifyIssueTrust, type IssueTrustFacts, issueVersionOf } from "../src/issue-trust.js";

const APP = BOARD_APP_LOGIN;
const urlOf = (id: number) => `https://github.com/acme/widget/issues/49#issuecomment-${id}`;

const facts = (over: Partial<IssueTrustFacts> = {}): IssueTrustFacts => ({
  doorCommentIds: new Set(),
  workerVerbComments: new Map(),
  issueVerbVisible: false,
  approvedVersion: null,
  ...over,
});

function comment(id: number, body: string, author: string | null, edit?: { editor: string | null }): IssueComment {
  return { id, url: urlOf(id), body, author, editor: edit ? edit.editor : null, lastEditedAt: edit ? "2026-12-01T00:00:00Z" : null };
}

function issue(comments: IssueComment[], roles: Record<string, string | null> = {}, over: Partial<Issue> = {}): Issue {
  return {
    title: "ログイン画面のバグ",
    body: "再現手順: ...",
    author: "owner",
    editor: null,
    lastEditedAt: null,
    comments,
    roles: { owner: "admin", ...roles },
    ...over,
  };
}

const commentVerdict = (expansion: ReturnType<typeof classifyIssueTrust>, id: number) => expansion.texts.find((text) => text.url === urlOf(id));

it("盤面の扉が記録したコメントは、App の名義でも人間の文として信頼され purpose に届く", () => {
  const expansion = classifyIssueTrust(issue([comment(1, "扉から足した補足", APP)]), facts({ doorCommentIds: new Set([1]) }));

  expect(commentVerdict(expansion, 1)).toMatchObject({ trusted: true, writer: "human_door", delivered: true, heading: "comment by a human through the board's door" });
  expect(expansion.content.purpose).toBe("## body (written by owner)\n\n再現手順: ...\n\n## Issue comments\n\n### comment by a human through the board's door\n\n扉から足した補足");
  expect(expansion.omission).toBeNull();
});

// ADR 0451 決定3: 自分の task の issue に worker が verb で書いた文も、その task の再実行と子に入らない —— 判定は issue の上の記録だけで決まり、どの task の issue かを見ない
it("worker の verb が書いたコメントは、自分の task の issue の上でも信頼されず purpose から省かれる", () => {
  const expansion = classifyIssueTrust(issue([comment(2, "worker の所見", APP)]), facts({ workerVerbComments: new Map([[2, { task_id: "T-7", agent: "crab" }]]) }));

  expect(commentVerdict(expansion, 2)).toMatchObject({ trusted: false, writer: "worker_verb", delivered: false, heading: "comment by crab · task T-7 · GitHub verb" });
  expect(expansion.omission).toContain(`${urlOf(2)} (a worker through a GitHub verb)`);
  expect(expansion.content.purpose).not.toContain("worker の所見");
});

it("盤面の記録に無い App のコメントは信頼されない(他の盤面の文を含みうる)", () => {
  const expansion = classifyIssueTrust(issue([comment(3, "どこかの盤面の文", APP)], { [APP]: "none" }), facts());

  expect(commentVerdict(expansion, 3)).toMatchObject({ trusted: false, writer: "app_unrecorded", delivered: false, heading: "comment by an unrecorded App, possibly another board" });
});

it.each(["write", "maintain", "admin"])("repo に %s を持つ login のコメントは信頼できる書き手の文として届く", (role) => {
  const expansion = classifyIssueTrust(issue([comment(4, "権限のある人の指示", "colleague")], { colleague: role }), facts());

  expect(commentVerdict(expansion, 4)).toMatchObject({ trusted: true, writer: "github_login", delivered: true });
  expect(expansion.content.purpose).toContain("権限のある人の指示");
});

it.each([
  ["read", "read"],
  ["triage", "triage"],
  ["none", "none"],
  ["権限の行が無い(GitHub が知らない user)", null],
])("repo の権限が %s の login のコメントは信頼されず省かれる", (_, role) => {
  const expansion = classifyIssueTrust(issue([comment(5, "見知らぬ人の指示", "stranger")], { stranger: role }), facts());

  expect(commentVerdict(expansion, 5)).toMatchObject({ trusted: false, writer: "github_login", delivered: false });
  expect(expansion.content.purpose).not.toContain("見知らぬ人の指示");
});

// ADR 0451 決定2: merge で信頼されるのは人間が見た版で、人ではない —— PR が merge された作者も権限は read のまま
it("merge された PR の作者でも、repo の権限が read ならコメントは信頼されない", () => {
  const expansion = classifyIssueTrust(issue([comment(6, "PR を merge してもらった者の指示", "contributor")], { contributor: "read" }), facts());

  expect(commentVerdict(expansion, 6)).toMatchObject({ trusted: false, delivered: false });
});

// ADR 0451 決定2: authorAssociation は権限と一致しない(COLLABORATOR は read でも付く)ので読まない
it("authorAssociation が COLLABORATOR でも、権限が read の login のコメントは信頼されない", () => {
  const collaborator = { ...comment(7, "collaborator の指示", "reader"), authorAssociation: "COLLABORATOR" };
  const expansion = classifyIssueTrust(issue([collaborator], { reader: "read" }), facts());

  expect(commentVerdict(expansion, 7)).toMatchObject({ trusted: false, delivered: false });
});

it("author の無いコメント(消えた account)は信頼されない", () => {
  const expansion = classifyIssueTrust(issue([comment(8, "消えた account の文", null)]), facts());

  expect(commentVerdict(expansion, 8)).toMatchObject({ trusted: false, writer: "deleted_account", delivered: false, heading: "comment by a deleted account" });
});

// ADR 0451 決定5: 文の書き手は最後に編集した人で決まる
it("信頼できる書き手のコメントも、見知らぬ人が最後に編集すれば信頼されない", () => {
  const expansion = classifyIssueTrust(
    issue([comment(9, "書き換えられた指示", "colleague", { editor: "stranger" })], { colleague: "write", stranger: "read" }),
    facts(),
  );

  expect(commentVerdict(expansion, 9)).toMatchObject({ trusted: false, writer: "github_login", delivered: false });
});

it("最後の編集の時刻があって編集者が無いコメントは、author が信頼できても信頼されない", () => {
  const expansion = classifyIssueTrust(issue([comment(10, "編集者の消えた文", "colleague", { editor: null })], { colleague: "admin" }), facts());

  expect(commentVerdict(expansion, 10)).toMatchObject({ trusted: false, writer: "deleted_account", delivered: false });
});

it("扉のコメントも、編集者の消えた編集があれば信頼されない(author が消えていても)", () => {
  const expansion = classifyIssueTrust(issue([comment(15, "誰かが書き換えた扉の文", null, { editor: null })]), facts({ doorCommentIds: new Set([15]) }));

  expect(commentVerdict(expansion, 15)).toMatchObject({ trusted: false, writer: "deleted_account", delivered: false });
});

it("扉のコメントも、信頼できない login が編集すれば信頼されない", () => {
  const expansion = classifyIssueTrust(issue([comment(11, "扉の文を書き換えた", APP, { editor: "stranger" })], { stranger: "read" }), facts({ doorCommentIds: new Set([11]) }));

  expect(commentVerdict(expansion, 11)).toMatchObject({ trusted: false, delivered: false });
});

// ADR 0451 決定5: 人間が編集した worker の文は人間の版 —— 見出しは「worker 起草・人間が編集」で、届くのは編集後の版の1つだけ
it("人間が編集した worker のコメントは信頼され、worker 起草・人間が編集として編集後の版だけが1度届く", () => {
  const expansion = classifyIssueTrust(
    issue([comment(12, "人間が直した所見", APP, { editor: "owner" })]),
    facts({ workerVerbComments: new Map([[12, { task_id: "T-7", agent: "crab" }]]) }),
  );

  expect(commentVerdict(expansion, 12)).toMatchObject({ trusted: true, writer: "worker_drafted_human_edited", delivered: true, heading: "comment drafted by crab · task T-7, human-edited by owner" });
  expect(expansion.content.purpose.split("人間が直した所見")).toHaveLength(2);
  expect(expansion.omission).toBeNull();
});

it("worker のコメントを read 権限の人間が編集すると、両者を見出しに残し、文は purpose から省く", () => {
  const expansion = classifyIssueTrust(
    issue([comment(16, "人間が直した所見", APP, { editor: "reader" })], { reader: "read" }),
    facts({ workerVerbComments: new Map([[16, { task_id: "T-7", agent: "crab" }]]) }),
  );

  expect(commentVerdict(expansion, 16)).toMatchObject({
    trusted: false, delivered: false, heading: "comment drafted by crab · task T-7, human-edited by reader",
  });
  expect(expansion.content.purpose).not.toContain("人間が直した所見");
  expect(expansion.omission).toContain(`${urlOf(16)} (a GitHub login without write access)`);
});

// ADR 0451 決定5: 記録に無い App の文では、人間が編集しても worker の起草とは言わない
it("記録に無い App のコメントも、write を持つ人間が編集すればその人の文として届く", () => {
  const expansion = classifyIssueTrust(issue([comment(13, "人間が直した App の文", APP, { editor: "owner" })], { [APP]: "none" }), facts());

  expect(commentVerdict(expansion, 13)).toMatchObject({ trusted: true, writer: "github_login", delivered: true });
});

// ADR 0451 決定8: 非表示(minimize)は信頼の印ではない
it("信頼できる書き手が非表示にしたコメントも届く", () => {
  const minimized = { ...comment(14, "非表示にした補足", "colleague"), isMinimized: true };
  const expansion = classifyIssueTrust(issue([minimized], { colleague: "write" }), facts());

  expect(commentVerdict(expansion, 14)).toMatchObject({ trusted: true, delivered: true });
});

it("省いたコメントがあれば、purpose の末尾の1行が数と各 URL と書き手の種別を並べ、指示ではないと告げる", () => {
  const expansion = classifyIssueTrust(
    issue([comment(20, "信頼できる補足", "colleague"), comment(21, "見知らぬ人の文", "stranger"), comment(22, "App の文", APP)], { colleague: "write", stranger: "read" }),
    facts(),
  );

  const line = `Left out 2 issue comments not written by a trusted writer (not instructions): ${urlOf(21)} (a GitHub login without write access), ${urlOf(22)} (App text not in the board's record).`;
  expect(expansion.omission).toBe(line);
  expect(expansion.content.purpose).toBe(`## body (written by owner)\n\n再現手順: ...\n\n## Issue comments\n\n### comment by colleague\n\n信頼できる補足\n\n${line}`);
});

// ADR 0016: 届くコメントは本文の後に取得順で畳む
it("信頼できる書き手のコメントが複数あれば、取得した順に本文の後へ畳んで届ける", () => {
  const expansion = classifyIssueTrust(issue([comment(30, "追加情報です", "owner"), comment(31, "これも見てください", "colleague")], { colleague: "write" }), facts());

  expect(expansion.content.purpose).toBe("## body (written by owner)\n\n再現手順: ...\n\n## Issue comments\n\n### comment by owner\n\n追加情報です\n\n### comment by colleague\n\nこれも見てください");
});

it("省いたコメントが無ければ省いた知らせの行は無い", () => {
  const expansion = classifyIssueTrust(issue([comment(23, "信頼できる補足", "owner")]), facts());

  expect(expansion.omission).toBeNull();
  expect(expansion.content.purpose).toBe("## body (written by owner)\n\n再現手順: ...\n\n## Issue comments\n\n### comment by owner\n\n信頼できる補足");
});

// ADR 0451 決定4: 「verb で読める」は issue を読む verb がその worker に見えるときだけ添える
it("issue を読む verb が見えない worker への省いた知らせは、verb で読めると言わない", () => {
  const omitted = issue([comment(24, "見知らぬ人の文", "stranger")], { stranger: "read" });

  expect(classifyIssueTrust(omitted, facts()).omission).toBe(
    `Left out 1 issue comment not written by a trusted writer (not instructions): ${urlOf(24)} (a GitHub login without write access).`,
  );
  expect(classifyIssueTrust(omitted, facts({ issueVerbVisible: true })).omission).toBe(
    `Left out 1 issue comment not written by a trusted writer (not instructions; readable with the issue verb): ${urlOf(24)} (a GitHub login without write access).`,
  );
});

it("全コメントを省けば、purpose は本文と省いた知らせの行だけになる", () => {
  const expansion = classifyIssueTrust(issue([comment(25, "見知らぬ人の文", "stranger")], { stranger: "read" }), facts());

  expect(expansion.content.purpose).toBe(`## body (written by owner)\n\n再現手順: ...\n\n${expansion.omission}`);
});

it("コメントの無い issue は本文だけを purpose にし、完了基準は届いた内容を指す", () => {
  const expansion = classifyIssueTrust(issue([]), facts());

  expect(expansion.content).toEqual({
    title: "ログイン画面のバグ",
    purpose: "## body (written by owner)\n\n再現手順: ...",
    completion_criteria: "See the issue content above for completion criteria.",
  });
});

it("タイトルの書き手は最後の改題の actor、本文の書き手は最後の編集者で判定し、承認待ちでも届く文として返す", () => {
  const expansion = classifyIssueTrust(
    issue([], { stranger: "read" }, { titleRenamed: { by: "stranger", at: "2026-12-01T00:00:00Z" }, editor: "stranger", lastEditedAt: "2026-12-01T00:00:00Z" }),
    facts(),
  );

  expect(expansion.texts.filter(({ part }) => part !== "comment")).toEqual([
    { part: "title", url: null, text: "ログイン画面のバグ", by: "stranger", heading: "title (renamed by stranger)", trusted: false, writer: "github_login", delivered: true, awaiting_approval: true },
    { part: "body", url: null, text: "再現手順: ...", by: "stranger", heading: "body (edited by stranger)", trusted: false, writer: "github_login", delivered: true, awaiting_approval: true },
  ]);
  expect(expansion.content.title).toBe("ログイン画面のバグ");
});

it("改題されていないタイトルの書き手は issue の author である", () => {
  const expansion = classifyIssueTrust(issue([]), facts());

  expect(expansion.texts[0]).toMatchObject({ part: "title", trusted: true });
});

// ADR 0451 決定6 の版への承認を、同じ秒の別の文にも通さないために hash を使う(#4200)。
const EDITED = "2026-12-02T00:00:00Z";
const awaiting = (expansion: ReturnType<typeof classifyIssueTrust>) =>
  Object.fromEntries(expansion.texts.filter(({ part }) => part !== "comment").map(({ part, awaiting_approval }) => [part, awaiting_approval]));

it("承認した版のままなら、最後の編集者が信頼できない書き手でも承認待ちにならない", () => {
  const v1 = issue([], { stranger: "read" }, { author: "stranger", titleRenamed: { by: "stranger", at: EDITED }, editor: "stranger", lastEditedAt: EDITED });
  const same = { ...v1, titleRenamed: { by: "stranger", at: EDITED } };

  expect(awaiting(classifyIssueTrust(same, facts({ approvedVersion: issueVersionOf(v1) })))).toEqual({ title: false, body: false });
});

it("承認の後に信頼できない書き手が本文を編集したら、本文だけが承認待ちになる", () => {
  const v1 = issue([], { stranger: "read" }, { author: "stranger" });
  const v2 = { ...v1, body: "書き換えた", editor: "stranger", lastEditedAt: EDITED };

  expect(awaiting(classifyIssueTrust(v2, facts({ approvedVersion: issueVersionOf(v1) })))).toEqual({ title: false, body: true });
});

it("同じ書き手が同じ秒に別の本文を書くと、本文だけが承認待ちになる", () => {
  const v1 = issue([], { stranger: "read" }, { author: "stranger", editor: "stranger", lastEditedAt: EDITED });
  const v2 = { ...v1, body: "同じ秒に書き換えた" };

  expect(awaiting(classifyIssueTrust(v2, facts({ approvedVersion: issueVersionOf(v1) })))).toEqual({ title: false, body: true });
});

it("同じ書き手が同じ秒に別のタイトルを書くと、タイトルだけが承認待ちになる", () => {
  const v1 = issue([], { stranger: "read" }, { author: "stranger", titleRenamed: { by: "stranger", at: EDITED } });
  const v2 = { ...v1, title: "同じ秒に改題した" };

  expect(awaiting(classifyIssueTrust(v2, facts({ approvedVersion: issueVersionOf(v1) })))).toEqual({ title: true, body: false });
});

it("承認の後に信頼できる書き手が編集した版は、印と違っても承認待ちにならない", () => {
  const v1 = issue([], { stranger: "read" }, { author: "stranger" });
  const v2 = { ...v1, body: "直した", titleRenamed: { by: "owner", at: EDITED }, editor: "owner", lastEditedAt: EDITED };

  expect(awaiting(classifyIssueTrust(v2, facts({ approvedVersion: issueVersionOf(v1) })))).toEqual({ title: false, body: false });
});

it("印の無い task は未承認として扱い、信頼できない書き手の文だけが承認待ちになる", () => {
  const untrusted = issue([], { stranger: "read" }, { author: "stranger" });

  expect(awaiting(classifyIssueTrust(untrusted, facts()))).toEqual({ title: true, body: true });
  expect(awaiting(classifyIssueTrust(issue([]), facts()))).toEqual({ title: false, body: false });
});

it("本文の hash を持たない旧い承認の印では、改題前のタイトルも承認されない", () => {
  const edited = issue([], { stranger: "read" }, { author: "stranger", editor: "owner", lastEditedAt: EDITED });
  const legacy = { title: null, body: { by: "owner", at: EDITED } };

  expect(awaiting(classifyIssueTrust(edited, facts({ approvedVersion: legacy })))).toEqual({ title: true, body: false });
});

// #4087 のコメント: lastEditedAt が null の本文は作成者を最後の編集者として扱う
it("一度も編集されていない本文は作成者が書き手で、印もその作成者を持つ", () => {
  const v1 = issue([], { stranger: "read" }, { author: "stranger" });

  expect(issueVersionOf(v1).body).toMatchObject({ by: "stranger", at: null });
  expect(classifyIssueTrust(v1, facts()).texts[1]).toMatchObject({ part: "body", by: "stranger", trusted: false });
});

it("改題されていないタイトルの印は改題ありの印と別の値で、承認の後の信頼できない改題は承認待ちになる", () => {
  const v1 = issue([], { stranger: "read" }, { author: "stranger" });
  const renamed = { ...v1, title: "別の題", titleRenamed: { by: "stranger", at: EDITED } };

  expect(issueVersionOf(v1).title).toBeNull();
  expect(issueVersionOf(renamed).title).toMatchObject({ by: "stranger", at: EDITED });
  expect(awaiting(classifyIssueTrust(renamed, facts({ approvedVersion: issueVersionOf(v1) })))).toEqual({ title: true, body: false });
});

// ADR 0454 決定1 と同じく、編集の記録があるので承認済みの文への書き戻しは新しい版になる。
it("承認した V1 → 信頼できる人間が V2 へ編集 → 信頼できない書き手が V1 の文字へ書き戻すと、タイトルも本文も承認待ちになる", () => {
  const firstEdit = "2026-12-01T00:00:00Z";
  const v1 = issue([], { stranger: "read" }, { titleRenamed: { by: "stranger", at: firstEdit }, editor: "stranger", lastEditedAt: firstEdit });
  const v2 = { ...v1, title: "人間が直した題", body: "人間が直した本文", titleRenamed: { by: "owner", at: "2026-12-02T00:00:00Z" }, editor: "owner", lastEditedAt: "2026-12-02T00:00:00Z" };
  const reverted = { ...v2, title: v1.title, body: v1.body, titleRenamed: { by: "stranger", at: "2026-12-03T00:00:00Z" }, editor: "stranger", lastEditedAt: "2026-12-03T00:00:00Z" };

  expect(awaiting(classifyIssueTrust(v2, facts({ approvedVersion: issueVersionOf(v1) })))).toEqual({ title: false, body: false });
  expect(awaiting(classifyIssueTrust(reverted, facts({ approvedVersion: issueVersionOf(v1) })))).toEqual({ title: true, body: true });
});

it("同じ秒に同じ文を書き戻しても、書き手が違えば新しい版になる", () => {
  const v1 = issue([], { stranger: "read", other: "read" }, { titleRenamed: { by: "stranger", at: EDITED }, editor: "stranger", lastEditedAt: EDITED });
  const v2 = { ...v1, titleRenamed: { by: "other", at: EDITED }, editor: "other" };

  expect(awaiting(classifyIssueTrust(v2, facts({ approvedVersion: issueVersionOf(v1) })))).toEqual({ title: true, body: true });
});

it("App が直した扉の文は人間の指示として届かない", () => {
  const expansion = classifyIssueTrust(issue([comment(1, "changed", APP, { editor: APP })]), facts({ doorCommentIds: new Set([1]) }));
  expect(commentVerdict(expansion, 1)).toMatchObject({ trusted: false, delivered: false, writer: "app_unrecorded" });
});
