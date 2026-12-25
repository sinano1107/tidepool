import { createHash } from "node:crypto";
import type { Db } from "./db.js";
import { BOARD_APP_LOGIN, type Issue, type IssueLabelEvent, type IssueLabels, type IssueReadRef, issueTextWriter, issueTitleWriter } from "./github.js";
import type { IssueTextVerdict, IssueWriter } from "./issue-text-verdict.js";
import type { TaskContent } from "./tasks.js";

export type { IssueTextVerdict, IssueWriter } from "./issue-text-verdict.js";

type WorkerVerbWriter = { task_id: string; agent: string };

/** A worker as the board's record names it, with the session an edit scope is judged by (ADR 0495 決定3). */
export type SessionWriter = WorkerVerbWriter & { session_id: number };

/** GitHub matches label names without case. */
const sameLabel = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export const lastLabelEvent = (events: readonly IssueLabelEvent[], name: string) => events.filter(({ label }) => sameLabel(label, name)).at(-1);

/** The workers behind the issue's own fields, by the board's record (ADR 0495 決定3・7). Every writer is undefined when it is not a worker
 *  the record names: a human, another App user, or an App edit matching no record or more than one. */
export function issueRecords(db: Db, ref: Pick<IssueReadRef, "issueRepo" | "number">) {
  const creation = db.prepare(`
    SELECT c.task_id, c.session_id, e.actor_id AS agent, c.arguments FROM github_verb_calls c JOIN events e ON e.id = c.session_id
    WHERE c.issue_repo = ? AND c.issue_number = ? AND c.verb = 'gh_issue_create'
  `).get(ref.issueRepo, ref.number) as (SessionWriter & { arguments: string }) | undefined;
  const rows = db.prepare(`
    SELECT c.task_id, c.session_id, e.actor_id AS agent, edit.field, edit.label, edit.previous_event_id, edit.edited_at, edit.text_hash
    FROM github_issue_edits edit JOIN github_verb_calls c ON c.id = edit.call_id JOIN events e ON e.id = c.session_id
    WHERE c.issue_repo = ? AND c.issue_number = ? AND edit.failure IS NULL
  `).all(ref.issueRepo, ref.number) as Array<SessionWriter & {
    field: string; label: string | null; previous_event_id: number | null; edited_at: string | null; text_hash: string | null;
  }>;
  const edits = new Map<string, SessionWriter | undefined>();
  const put = (key: string, writer: SessionWriter) => edits.set(key, edits.has(key) ? undefined : writer);
  const labelKey = (change: string, label: string, previousEventId: number | null) => `${change}:${previousEventId}:${label.toLowerCase()}`;
  const textKey = (field: string, at: string, hash: string) => `${field}:${at}:${hash}`;
  const createdWith = new Set(((JSON.parse(creation?.arguments ?? "{}") as { label?: string[] }).label ?? []).map((label) => label.toLowerCase()));
  for (const label of createdWith) put(labelKey("add_label", label, null), creation!);
  for (const row of rows) put(row.label === null ? textKey(row.field, row.edited_at!, row.text_hash!) : labelKey(row.field, row.label, row.previous_event_id), row);
  const creator = (issue: Pick<Issue, "author">) => (issue.author === BOARD_APP_LOGIN ? creation : undefined);
  return {
    titleWriter({ title, titleRenamed, author }: Pick<Issue, "title" | "titleRenamed" | "author">): SessionWriter | undefined {
      if (!titleRenamed) return creator({ author });
      return titleRenamed.by === BOARD_APP_LOGIN ? edits.get(textKey("title", titleRenamed.at, textHash(title))) : undefined;
    },
    bodyWriter({ body, author, editor, lastEditedAt }: Pick<Issue, "body" | "author" | "editor" | "lastEditedAt">): SessionWriter | undefined {
      if (lastEditedAt === null) return creator({ author });
      return editor === BOARD_APP_LOGIN ? edits.get(textKey("body", lastEditedAt, textHash(body))) : undefined;
    },
    /** Who last added or removed the label; a label nobody touched was left off by whoever filed the issue. The answer to a write names no
     *  event, so an App event is matched as the one that followed the event the record saw last. An event list that does not explain
     *  whether the label is on —— a renamed label keeps its old name in past events, and a new event can lag (measured on issue #4590) ——
     *  names nobody. Nor does a label the issue was filed with whose event is unseen: a change recorded then would match no later event. */
    labelWriter(name: string, { names, events }: IssueLabels, issue: Pick<Issue, "author">): SessionWriter | undefined {
      const on = names.some((label) => sameLabel(label, name));
      const own = events.filter(({ label }) => sameLabel(label, name));
      const last = own.at(-1);
      if (!last) return on || createdWith.has(name.toLowerCase()) ? undefined : creator(issue);
      if ((last.action === "labeled") !== on || last.actor !== BOARD_APP_LOGIN) return undefined;
      return edits.get(labelKey(on ? "add_label" : "remove_label", name, own.at(-2)?.id ?? null));
    },
  };
}

/** Read the thread once. A later App edit must match exactly one recorded version (ADR 0495). */
export function commentRecords(db: Db, ref: Pick<IssueReadRef, "issueRepo" | "number">) {
  const doorCommentIds = new Set(db.prepare("SELECT comment_id FROM door_issue_comments WHERE issue_repo = ? AND issue_number = ?")
    .pluck().all(ref.issueRepo, ref.number) as number[]);
  const writes = db.prepare(`
    SELECT c.comment_id, c.task_id, c.session_id, e.actor_id AS agent, edit.edited_at, edit.body_hash
    FROM github_verb_calls c JOIN events e ON e.id = c.session_id
    LEFT JOIN github_comment_edits edit ON edit.call_id = c.id
    WHERE c.issue_repo = ? AND c.issue_number = ? AND c.comment_id IS NOT NULL
  `).all(ref.issueRepo, ref.number) as Array<SessionWriter & { comment_id: number; edited_at: string | null; body_hash: string | null }>;
  const originals = new Map<number, SessionWriter>();
  const edits = new Map<string, SessionWriter | undefined>();
  for (const write of writes) {
    if (write.edited_at === null) originals.set(write.comment_id, write);
    else {
      const key = `${write.comment_id}:${write.edited_at}:${write.body_hash}`;
      edits.set(key, edits.has(key) ? undefined : write);
    }
  }
  function lastWriter(comment: Issue["comments"][number]) {
    if (comment.lastEditedAt === null) return comment.author === BOARD_APP_LOGIN ? originals.get(comment.id) : undefined;
    if (comment.editor !== BOARD_APP_LOGIN) return undefined;
    return edits.get(`${comment.id}:${comment.lastEditedAt}:${textHash(comment.body)}`);
  }
  return { doorCommentIds, originals, lastWriter };
}

/** The board's record and the reader's situation the classifier judges an issue against (ADR 0451 決定2・4). */
export interface IssueTrustFacts {
  /** Comments a board door posted on this issue (ADR 0451 決定2). */
  doorCommentIds: ReadonlySet<number>;
  /** Original worker posts (ADR 0451 決定3). */
  workerVerbComments: ReadonlyMap<number, WorkerVerbWriter>;
  /** Worker edits matching GitHub's current version (ADR 0495 決定7). */
  workerCommentEdits?: ReadonlyMap<number, WorkerVerbWriter>;
  /** The worker whose verb wrote the current title and body, by filing the issue (ADR 0450 決定6) or by the edit GitHub shows last (ADR 0495 決定7). */
  workerVerbText?: { title?: WorkerVerbWriter; body?: WorkerVerbWriter };
  /** Whether the reading worker can read the issue through a verb (ADR 0451 決定4). */
  issueVerbVisible: boolean;
  /** The title and body versions a human approved for the task, null when none was recorded (counted as unapproved, ADR 0451 決定6). */
  approvedVersion: IssueVersion | null;
}

/** ADR 0451 決定6: approval binds to the title and body versions read. #4200 adds text hashes to distinguish edits in the same second.
 *  The edit record distinguishes a later restoration of identical text, as with instruction files in ADR 0454 決定1. */
export interface IssueVersion {
  /** The title's latest rename; null when it was never renamed. */
  title: { by: string | null; at: string; hash?: string } | null;
  /** The body's last editor and edit time; an unedited body's writer is its author, with a null time. Older records omit both hashes. */
  body: { by: string | null; at: string | null; hash?: string };
}

export const textHash = (text: string) => createHash("sha256").update(text).digest("hex");

export function issueVersionOf(issue: Issue): IssueVersion {
  return {
    title: issue.titleRenamed ? { ...issue.titleRenamed, hash: textHash(issue.title) } : null,
    body: { by: issueTextWriter(issue), at: issue.lastEditedAt, hash: textHash(issue.body) },
  };
}

export interface IssueExpansion {
  content: TaskContent;
  /** The line telling the worker which comments were left out, null when none was. */
  omission: string | null;
  texts: [title: IssueTextVerdict, body: IssueTextVerdict, ...comments: IssueTextVerdict[]];
}

const DELETED_ACCOUNT = "a deleted account";

/** ADR 0451 決定2: write 以上 —— a custom role's name is none of these and is not trusted. */
const WRITE_OR_ABOVE = new Set(["write", "maintain", "admin"]);

/** The writer kinds a comment can be left out under —— the other two are always trusted. */
type UntrustedWriter = Exclude<IssueWriter, "human_door" | "worker_drafted_human_edited">;

/** How the omission line names an omitted comment's writer. */
const OMITTED_WRITER: Record<UntrustedWriter, string> = {
  worker_verb: "a worker through a GitHub verb",
  app_unrecorded: "App text not in the board's record",
  deleted_account: DELETED_ACCOUNT,
  github_login: "a GitHub login without write access",
};

/** The one place trust in an issue's texts is judged (ADR 0451 決定1〜5): every reader of an issue-backed task's content —— the spawn,
 *  a child's read of its parent, the registration gate's inspection, the task detail —— takes its content and verdicts from here.
 *  Pure: GitHub's answer and the board's record are resolved by the caller. `authorAssociation` and minimizing are never read.
 *  The content is never stored, it is derived fresh at every use (issue #49, ADR 0016); completion_criteria is a fixed template
 *  deferring to the content above, since an issue has no such field. */
export function classifyIssueTrust(issue: Issue, facts: IssueTrustFacts): IssueExpansion {
  const version = issueVersionOf(issue);
  const approved = facts.approvedVersion?.body.hash === undefined ? null : facts.approvedVersion;
  // ADR 0451 決定6: a trusted writer's version passes; an untrusted one only as the version approved (no marker approves nothing)
  const issuePart = (part: "title" | "body", by: string | null, approved: boolean) => {
    const worker = facts.workerVerbText?.[part];
    const judged: Judged = worker ? { trusted: false, writer: "worker_verb" } : judgeLogin(by, issue);
    return verdictOf(issue, part, null, issue[part], by, judged, true, !judged.trusted && !approved, worker);
  };
  const title = issuePart("title", issueTitleWriter(issue), approved !== null && sameEdit(approved.title, version.title));
  const body = issuePart("body", version.body.by, approved !== null && sameEdit(approved.body, version.body));
  const comments = issue.comments.map((comment) => {
    const original = facts.workerVerbComments.get(comment.id);
    const edit = facts.workerCommentEdits?.get(comment.id);
    const worker = edit ?? original;
    const judged = judgeComment(comment, issue, facts.doorCommentIds.has(comment.id), original !== undefined, edit !== undefined);
    return verdictOf(issue, "comment", comment.url, comment.body, issueTextWriter(comment), judged, judged.trusted, false, worker);
  });
  const delivered = comments.filter((comment) => comment.delivered).map(({ heading, text }) => `### ${heading}\n\n${text}`);
  const omitted = comments.filter((comment) => !comment.delivered);
  const omission = omitted.length === 0
    ? null
    : `Left out ${omitted.length} issue comment${omitted.length === 1 ? "" : "s"} not written by a trusted writer ` +
      `(not instructions${facts.issueVerbVisible ? "; readable with the issue verb" : ""}): ` +
      `${omitted.map((comment) => `${comment.url} (${OMITTED_WRITER[comment.writer as UntrustedWriter]})`).join(", ")}.`;
  const purpose = [`## ${body.heading}\n\n${body.text}`, ...(delivered.length > 0 ? [`## Issue comments\n\n${delivered.join("\n\n")}`] : []), ...(omission ? [omission] : [])].join("\n\n");
  return {
    content: { title: issue.title, purpose, completion_criteria: "See the issue content above for completion criteria." },
    omission,
    texts: [title, body, ...comments],
  };
}

type Judged = Pick<IssueTextVerdict, "trusted" | "writer">;

function verdictOf(
  issue: Issue, part: IssueTextVerdict["part"], url: string | null, text: string, by: string | null, judged: Judged, delivered: boolean,
  awaiting_approval: boolean, worker?: WorkerVerbWriter,
): IssueTextVerdict {
  const verdict = { part, url, text, by, ...judged, delivered, awaiting_approval };
  return { ...verdict, heading: writerOfPart(issue, verdict, worker) };
}

function sameEdit(a: IssueVersion["body"] | null, b: IssueVersion["body"] | null): boolean {
  return a === null || b === null ? a === b : a.by === b.by && a.at === b.at && a.hash === b.hash;
}

/** ADR 0495 決定7: a matching replacement names the editing worker, even on another author's post. Only an unedited door post inherits door trust. */
function judgeComment(comment: Issue["comments"][number], issue: Issue, fromDoor: boolean, fromWorker: boolean, editedByWorker: boolean): Judged {
  const writer = issueTextWriter(comment);
  if (comment.lastEditedAt === null && fromDoor) return { trusted: true, writer: "human_door" };
  if (comment.lastEditedAt === null ? fromWorker : editedByWorker) return { trusted: false, writer: "worker_verb" };
  const judged = judgeLogin(writer, issue);
  return judged.trusted && fromWorker ? { trusted: true, writer: "worker_drafted_human_edited" } : judged;
}

/** ADR 0451 決定2: App text outside the record, then a missing writer, then the writer's repository role. */
function judgeLogin(login: string | null, issue: Issue): Judged {
  if (login === BOARD_APP_LOGIN) return { trusted: false, writer: "app_unrecorded" };
  if (login === null) return { trusted: false, writer: "deleted_account" };
  return { trusted: WRITE_OR_ABOVE.has(issue.roles[login] ?? ""), writer: "github_login" };
}

/** ADR 0451 決定2: a board door's record of the comment it posted. ADR 0405 決定3(a): the record of an outside write —— true whether or
 *  not anything commits, so it sits in no transaction; the door reports its failure to the human. */
export function recordDoorComment(db: Db, ref: Pick<IssueReadRef, "issueRepo" | "number">, commentId: number, now: Date): void {
  db.prepare("INSERT OR IGNORE INTO door_issue_comments (issue_repo, issue_number, comment_id, at) VALUES (?, ?, ?, ?)")
    .run(ref.issueRepo, ref.number, commentId, now.toISOString());
}

/** ADR 0450 決定6 / ADR 0451 決定5: name the current writer, using the board's record when the verdict calls for it. */
function writerOfPart(issue: Issue, { part, by, writer }: Pick<IssueTextVerdict, "part" | "by" | "writer">, worker?: WorkerVerbWriter): string {
  const login = writer === "worker_verb" && worker ? `${worker.agent} · task ${worker.task_id} · GitHub verb`
    : writer === "app_unrecorded" ? "an unrecorded App, possibly another board" : by ?? DELETED_ACCOUNT;
  if (part === "comment") {
    if (writer === "human_door") return "comment by a human through the board's door";
    // ADR 0451 決定5: the heading names the editor independently of their permission to write instructions.
    if (worker && (writer === "worker_drafted_human_edited" || (writer === "github_login" && by !== null && !by.endsWith("[bot]")))) {
      return `comment drafted by ${worker.agent} · task ${worker.task_id}, human-edited by ${login}`;
    }
    return `comment by ${login}`;
  }
  const verb = part === "title" ? (issue.titleRenamed ? "renamed" : "written") : issue.lastEditedAt === null ? "written" : "edited";
  return `${part} (${verb} by ${login})`;
}

/** The texts a worker receives, in the issue's shape —— what the registration gate inspects (ADR 0451 決定1). */
export interface DeliveredIssue {
  title: string;
  body: string;
  comments: string[];
}

export function deliveredIssue({ content, texts: [, body, ...comments] }: IssueExpansion): DeliveredIssue {
  return {
    title: content.title,
    body: body.text,
    comments: comments.filter(({ delivered }) => delivered).map(({ text }) => text),
  };
}
