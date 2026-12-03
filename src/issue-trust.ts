import type { Db } from "./db.js";
import { BOARD_APP_LOGIN, type Issue, type IssueAuthorship, type IssueReadRef } from "./github.js";
import type { TaskContent } from "./tasks.js";

/** The board's record and the reader's situation the classifier judges an issue against (ADR 0451 決定2・4). */
export interface IssueTrustFacts {
  /** The board App's login, in the `[bot]` form the issue read gives. */
  appLogin: string;
  /** Comments a board door posted on this issue (ADR 0451 決定2). */
  doorCommentIds: ReadonlySet<number>;
  /** Comments a worker posted through a GitHub verb (ADR 0451 決定3). */
  workerVerbCommentIds: ReadonlySet<number>;
  /** Whether the reading worker can read the issue through a verb (ADR 0451 決定4). */
  issueVerbVisible: boolean;
}

/** The writer kind of a text (ADR 0451 / ADR 0450 決定6): a human through a board door, a worker through a GitHub verb (and a worker
 *  text a human edited), App text not in the board's record, a deleted account, or a GitHub login. */
export type IssueWriter = "human_door" | "worker_verb" | "worker_drafted_human_edited" | "app_unrecorded" | "deleted_account" | "github_login";

export interface IssueTextVerdict {
  part: "title" | "body" | "comment";
  /** The comment's URL; null for the title and the body. */
  url: string | null;
  text: string;
  trusted: boolean;
  writer: IssueWriter;
  /** Whether the text reaches the worker. The title and the body still do whoever wrote them (the stop on an untrusted edit is #4087). */
  delivered: boolean;
}

export interface IssueExpansion {
  content: TaskContent;
  /** The line telling the worker which comments were left out, null when none was. */
  omission: string | null;
  texts: IssueTextVerdict[];
}

/** ADR 0451 決定2: write 以上 —— a custom role's name is none of these and is not trusted. */
const WRITE_OR_ABOVE = new Set(["write", "maintain", "admin"]);

/** How the omission line names an omitted comment's writer —— only untrusted writers are named there. */
const OMITTED_WRITER: Record<IssueWriter, string> = {
  human_door: "a human through a board door",
  worker_verb: "a worker through a GitHub verb",
  worker_drafted_human_edited: "drafted by a worker, edited by a human",
  app_unrecorded: "App text not in the board's record",
  deleted_account: "a deleted account",
  github_login: "a GitHub login without write access",
};

/** The one place trust in an issue's texts is judged (ADR 0451 決定1〜5): every reader of an issue-backed task's content —— the spawn,
 *  a child's read of its parent, the registration gate's inspection, the task detail —— takes its content and verdicts from here.
 *  Pure: GitHub's answer and the board's record are resolved by the caller. `authorAssociation` and minimizing are never read.
 *  The content is never stored, it is derived fresh at every use (issue #49, ADR 0016); completion_criteria is a fixed template
 *  deferring to the content above, since an issue has no such field. */
export function classifyIssueTrust(issue: Issue, facts: IssueTrustFacts): IssueExpansion {
  const titleWriter = issue.titleRenamedBy === undefined ? issue.author : issue.titleRenamedBy;
  const title = verdictOf("title", null, issue.title, judgeLogin(titleWriter, issue, facts), true);
  const body = verdictOf("body", null, issue.body, judgeLogin(writerOf(issue), issue, facts), true);
  const comments = issue.comments.map((comment) => {
    const judged = judgeComment(comment, issue, facts);
    return verdictOf("comment", comment.url, comment.body, judged, judged.trusted);
  });
  const delivered = comments.filter((comment) => comment.delivered).map((comment) => comment.text);
  const omitted = comments.filter((comment) => !comment.delivered);
  const omission = omitted.length === 0
    ? null
    : `Left out ${omitted.length} issue comment${omitted.length === 1 ? "" : "s"} not written by a trusted writer ` +
      `(not instructions${facts.issueVerbVisible ? "; readable with the issue verb" : ""}): ` +
      `${omitted.map((comment) => `${comment.url} (${OMITTED_WRITER[comment.writer]})`).join(", ")}.`;
  const purpose = [issue.body, ...(delivered.length > 0 ? [`## Issue comments\n\n${delivered.join("\n\n")}`] : []), ...(omission ? [omission] : [])].join("\n\n");
  return {
    content: { title: issue.title, purpose, completion_criteria: "See the issue content above for completion criteria." },
    omission,
    texts: [title, body, ...comments],
  };
}

type Judged = Pick<IssueTextVerdict, "trusted" | "writer">;

function verdictOf(part: IssueTextVerdict["part"], url: string | null, text: string, judged: Judged, delivered: boolean): IssueTextVerdict {
  return { part, url, text, ...judged, delivered };
}

/** ADR 0451 決定5: the last editor writes an edited text —— an edit whose editor is gone has no writer (null), never the author. */
function writerOf(text: IssueAuthorship): string | null {
  return text.lastEditedAt === null ? text.author : text.editor;
}

/** The board's record decides a comment only while its author is still its writer —— someone else's edit makes it theirs. */
function judgeComment(comment: Issue["comments"][number], issue: Issue, facts: IssueTrustFacts): Judged {
  const writer = writerOf(comment);
  // an edit by a gone account (null editor) is someone else's, even on a comment whose author is gone too
  const ownVersion = comment.lastEditedAt === null || (writer !== null && writer === comment.author);
  if (ownVersion && facts.doorCommentIds.has(comment.id)) return { trusted: true, writer: "human_door" };
  if (ownVersion && facts.workerVerbCommentIds.has(comment.id)) return { trusted: false, writer: "worker_verb" };
  const judged = judgeLogin(writer, issue, facts);
  return judged.trusted && facts.workerVerbCommentIds.has(comment.id) ? { trusted: true, writer: "worker_drafted_human_edited" } : judged;
}

/** ADR 0451 決定2: App text outside the record, then a missing writer, then the writer's repository role. */
function judgeLogin(writer: string | null, issue: Issue, facts: IssueTrustFacts): Judged {
  if (writer === facts.appLogin) return { trusted: false, writer: "app_unrecorded" };
  if (writer === null) return { trusted: false, writer: "deleted_account" };
  return { trusted: WRITE_OR_ABOVE.has(issue.roles[writer] ?? ""), writer: "github_login" };
}

/** ADR 0451 決定2: a board door's record of the comment it posted —— the record of an outside write, so it sits in no transaction; the door
 *  reports its failure to the human. */
export function recordDoorComment(db: Db, ref: Pick<IssueReadRef, "issueRepo" | "number">, commentId: number, now: Date): void {
  db.prepare("INSERT OR IGNORE INTO door_issue_comments (issue_repo, issue_number, comment_id, at) VALUES (?, ?, ?, ?)")
    .run(ref.issueRepo, ref.number, commentId, now.toISOString());
}

/** An issue read under `ref`, classified against the board's record as it stands now. */
export function expandIssue(db: Db, issue: Issue, ref: Pick<IssueReadRef, "issueRepo" | "number">): IssueExpansion {
  const doorCommentIds = db
    .prepare("SELECT comment_id FROM door_issue_comments WHERE issue_repo = ? AND issue_number = ?")
    .pluck()
    .all(ref.issueRepo, ref.number) as number[];
  return classifyIssueTrust(issue, {
    appLogin: BOARD_APP_LOGIN,
    doorCommentIds: new Set(doorCommentIds),
    // #4077 writes the worker-verb comment record and shows workers the issue verb; until then there is neither
    workerVerbCommentIds: new Set(),
    issueVerbVisible: false,
  });
}

/** The texts a worker receives, in the issue's shape —— what the registration gate inspects (ADR 0451 決定1). */
export interface DeliveredIssue {
  title: string;
  body: string;
  comments: string[];
}

export function deliveredIssue({ content, texts }: IssueExpansion): DeliveredIssue {
  return {
    title: content.title,
    body: texts.find(({ part }) => part === "body")!.text,
    comments: texts.filter(({ part, delivered }) => part === "comment" && delivered).map(({ text }) => text),
  };
}
