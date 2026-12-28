/** worker の GitHub の verb(ADR 0450): どれが面に出るか、伏せる理由、執行と1呼び出し1行の記録、書いた本文の帰属の段落。 */

import type { Db } from "./db.js";
import { DomainError } from "./domain-error.js";
import { BOARD_APP_LOGIN, type GitHubClient, IssueGoneError, type IssueReadRef, IssueRepoMismatchError, type IssueSearch, type IssueView, PullRequestSearchError, UnknownLabelError, UnreadCommentIdError, UnreadIssueUrlError } from "./github.js";
import { recordedForm } from "./github-auth.js";
import { GITHUB_BODY_MAX } from "./github-body.js";
import { commentRecords, issueRecords, issueVersionOf, lastLabelEvent, type SessionWriter, textHash } from "./issue-trust.js";
import { type AuthorityProfile, EDIT_OPERATIONS, type EditOperation, type GitHubOperation } from "./registry.js";
import { parseGitHubRepo } from "./repo-access.js";
import { whyBlank } from "./required-text.js";
import { packItems, readPosition } from "./response-budget.js";
import { effectiveAuthority, effectiveGitHubOperations, roleOfTask } from "./role.js";
import { ancestorsFromTop, expandIssue, reviewWalkAbove, type Task, taskIssueRef } from "./tasks.js";
import type { DependencyWrite, GitHubWrite, IssueEditWrite } from "./wire-contract.js";
import { gitFailureText, type WorkspaceConfig } from "./workspace.js";

/** 編集の段を狭い順に(ADR 0495 決定3)。 */
const EDIT_SCOPES = ["session", "task", "agent", "any"] as const;
type EditScope = (typeof EDIT_SCOPES)[number];

/** 開いた操作のうち、直す操作 `operation` が届く最も上の段。 */
export function editScope(operations: readonly GitHubOperation[], operation: EditOperation): EditScope | undefined {
  return EDIT_SCOPES.filter((scope) => operations.includes(`${operation}:${scope}`)).at(-1);
}

/** GitHub の verb と、それぞれが運ぶ操作(ADR 0495 決定2)。どの操作が開けば面に出るかは `verbsCarrying`。 */
export const GITHUB_VERB_OPERATIONS = {
  gh_issue_list: ["issue_list"],
  gh_issue_view: ["issue_view"],
  gh_issue_create: ["issue_create", "dependency_add"],
  gh_issue_comment: ["issue_comment", "comment_edit:session", "comment_edit:task", "comment_edit:agent", "comment_edit:any"],
  gh_issue_edit: [
    "issue_edit:session", "issue_edit:task", "issue_edit:agent", "issue_edit:any", "dependency_add",
    "dependency_remove:session", "dependency_remove:task", "dependency_remove:agent", "dependency_remove:any",
  ],
} as const satisfies Record<string, readonly GitHubOperation[]>;
export type GitHubVerb = keyof typeof GITHUB_VERB_OPERATIONS;
export const isGitHubVerb = (name: unknown): name is GitHubVerb => typeof name === "string" && Object.hasOwn(GITHUB_VERB_OPERATIONS, name);

/** `operations` が開く verb: どれかを運ぶもの。ただし起票の依存の欄は起票に添えるものなので、`gh_issue_create` は `issue_create` が要る。 */
export const verbsCarrying = (operations: readonly GitHubOperation[]): GitHubVerb[] =>
  (Object.keys(GITHUB_VERB_OPERATIONS) as GitHubVerb[]).filter((verb) =>
    verb === "gh_issue_create" ? operations.includes("issue_create") : GITHUB_VERB_OPERATIONS[verb].some((operation) => operations.includes(operation)),
  );

/** 要求した編集の段を上限で削った場合と、開く操作を伏せる3つの場合(ADR 0450 決定2)。`no_declared_repo` は GitHub の repo の宣言が無い —— GitHub でない
 *  repo の宣言も verb には読む先が無いので同じ。 */
type GitHubOperationHiding = "ceiling" | "no_declared_repo" | "no_github_identity" | "issue_repo_mismatch";

/** spawn の記録に残す、伏せた操作とその理由(ADR 0450 決定2 / ADR 0495 決定2)。 */
export interface GitHubOperationsHidden {
  operations: GitHubOperation[];
  reason: GitHubOperationHiding;
}

/** 面を決める材料: agent 定義の要求と、その task を走らせる agent の profile(ADR 0450 決定4)、task の workspace の宣言(解けなければ
 *  undefined)と盤面に GitHub 身元があるか(ADR 0450 決定2)。 */
export interface GitHubVerbInputs {
  requested: readonly string[] | undefined;
  profile: AuthorityProfile | undefined;
  workspace: WorkspaceConfig | undefined;
  identity: boolean;
}

/** 書いた文の帰属に名指す agent(registry の icon があれば icon も)。 */
export interface VerbAuthor {
  name: string;
  icon?: string;
}

/** 1呼び出しの材料: 面の材料と、書き込みの帰属に名指す、その session が帰属する agent。 */
export type GitHubVerbCallInputs = GitHubVerbInputs & { author: VerbAuthor };

/** 開いた GitHub の操作とそれを運ぶ面の verb、要求 ∩ 上限が空でないのに伏せたときはその記録。MCP の登録と床、両 Harness の spawn が同じこれを読む —— 効く上限は
 *  profile と task の役の交わり(ADR 0450 決定5)。 */
export function githubVerbSurface(db: Db, task: Task, inputs: GitHubVerbInputs): { operations: GitHubOperation[]; verbs: GitHubVerb[]; hidden?: GitHubOperationsHidden } {
  const operations = effectiveGitHubOperations(inputs.requested, effectiveAuthority(inputs.profile, roleOfTask(db, task)).github_operation_ceiling);
  const reason = operations.length === 0 ? undefined : whyHidden(db, task, inputs);
  if (reason) return { operations: [], verbs: [], hidden: { operations, reason } };
  // 上限が `read` なら削ったのではなく届かない(`:agent` も開かない)—— 他の操作と同じく伏せた記録は残さない
  const hidden = EDIT_OPERATIONS
    .filter((operation) => inputs.requested?.includes(`${operation}:any`) && !operations.includes(`${operation}:any`) && operations.includes(`${operation}:agent`))
    .map<GitHubOperation>((operation) => `${operation}:any`);
  return { operations, verbs: verbsCarrying(operations), ...(hidden.length > 0 && { hidden: { operations: hidden, reason: "ceiling" as const } }) };
}

function whyHidden(db: Db, task: Task, { workspace, identity }: GitHubVerbInputs): GitHubOperationHiding | undefined {
  if (workspace === undefined || parseGitHubRepo(workspace.repo) === undefined) return "no_declared_repo";
  if (!identity) return "no_github_identity";
  // ADR 0430 決定2: 番号は repo を跨いで同じ issue を指さない —— issue に連動した木(自身と祖先のうち issue を持つもの)の記録と今の宣言の比較
  const tree = [...ancestorsFromTop(db, task), task];
  const drifted = tree.some((t) => t.github_issue_number !== null && taskIssueRef(db, t.id, t.github_issue_number, workspace) instanceof IssueRepoMismatchError);
  return drifted ? "issue_repo_mismatch" : undefined;
}

/** 盤面が GitHub に書く文の末尾に足す、agent と task を名指す段落 —— verb の起票・コメント(ADR 0450 決定3)と、着地の PR 本文(spec #4077
 *  user story 14)。形は #2717 の `<icon> <name> · task <id> · tidepool`。 */
export function attribution(author: VerbAuthor, taskId: string): string {
  return `${author.icon ? `${author.icon} ` : ""}${author.name} · task ${taskId} · tidepool`;
}

/** 帰属の段落を足した本文。足して上限を超えるなら、worker が使える字数を告げて拒む —— 本文を縮めれば通る失敗(ADR 0424 決定1)。
 *  字数は code point で数える —— issue の本文は GitHub も code point で数え、コメントは UTF-8 で 262,144 バイトまでなので 65,536 code point
 *  なら収まる(#3577 の実測)。 */
function signedBody(body: string, author: VerbAuthor, taskId: string): string {
  const signed = `${body}\n\n${attribution(author, taskId)}`;
  const length = [...signed].length;
  const appended = length - [...body].length;
  if (length > GITHUB_BODY_MAX) {
    throw new DomainError(
      `the body is too long: GitHub takes at most ${GITHUB_BODY_MAX} characters and the board appends ${appended} characters naming you and this task, so pass at most ${GITHUB_BODY_MAX - appended} characters`,
    );
  }
  return signed;
}

/** 直した文の本文: `gh_issue_view` で読んだ文を直して渡すと前の帰属の段落がついてくるので、外してから直した agent の名で付け直す
 *  (ADR 0495 決定6)。 */
function resignedBody(body: string, author: VerbAuthor, taskId: string): string {
  return signedBody(body.replace(/(?:\r?\n\r?\n[^\n]+ · task \S+ · tidepool)+\s*$/, ""), author, taskId);
}

/** ADR 0495 決定3: 最後の書き手 `writer`(盤面の記録に無ければ undefined)の文を直すのに要る段が、開いた段 `open` を超えれば拒む。 */
function assertWithinScope(
  what: string, operation: EditOperation, open: EditScope | undefined, writer: SessionWriter | undefined, editor: { sessionId: number; taskId: string; agent: string }, hint = "",
): void {
  if (!open) throw new DomainError(`editing ${what} requires ${operation}:session or higher`);
  const needed: EditScope = !writer ? "any"
    : writer.session_id === editor.sessionId ? "session"
    : writer.task_id === editor.taskId ? "task"
    : writer.agent === editor.agent ? "agent" : "any";
  if (EDIT_SCOPES.indexOf(open) < EDIT_SCOPES.indexOf(needed)) throw new DomainError(`editing ${what} requires ${operation}:${needed}${hint}`);
}

type GitHubVerbOutcome = "ok" | "refused" | "failed";

/** 書き込みの行の欄: 書いた先の repo(ADR 0378 決定4 の形)、作った issue・コメントした issue・欄を直した issue の番号、コメントの id、URL。gh の出力が
 *  読めなかった書き込みは、分かっていることだけを持つ(番号・id・URL は null)。 */
interface Written {
  issue_repo: string;
  issue_number: number | null;
  comment_id: number | null;
  url: string | null;
}

/** 1呼び出しの記録の行(ADR 0450 決定3)を書いて、その id を返す。盤面の状態を変えない外の読み・外への書き込みの記録 —— 状態の変化が
 *  commit したかに依らず真なので、他の記録の transaction に入れない(ADR 0405 決定3(a))。 */
function recordCall(
  db: Db,
  call: { taskId: string; sessionId: number; verb: GitHubVerb; args: object; outcome: GitHubVerbOutcome; detail: string | null; written?: Written; at: Date },
): number | bigint {
  return db.prepare(
    "INSERT INTO github_verb_calls (task_id, session_id, verb, arguments, outcome, detail, issue_repo, issue_number, comment_id, url, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    call.taskId,
    call.sessionId,
    call.verb,
    JSON.stringify(call.args),
    call.outcome,
    call.detail,
    call.written?.issue_repo ?? null,
    call.written?.issue_number ?? null,
    call.written?.comment_id ?? null,
    call.written?.url ?? null,
    call.at.toISOString(),
  ).lastInsertRowid;
}

/** 呼び出しが触れた edge 1本の子の行(ADR 0495 決定6)。これも外への書き込みの記録(ADR 0405 決定3(a))で、edge の結果が分かるたびに
 *  書く —— edge の帰属はこの行だけが持つので、残りの edge を待つ間に盤面が止まっても失わない。 */
function recordDependency(db: Db, callId: number | bigint, edge: DependencyWrite, additionEventId: string | null, removalAttempted = false): void {
  db.prepare("INSERT INTO github_verb_dependencies (call_id, waiting_issue, blocking_issue, action, failure, addition_event_id, removal_attempted) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(callId, edge.waiting_issue, edge.blocking_issue, edge.action, edge.failure, additionEventId, Number(removalAttempted));
}

// ADR 0495 決定3: GitHub の書き込みが成功しても、event が読めなければ :any だけが外せる。
async function addDependency(github: GitHubClient, ref: IssueReadRef, blocker: number) {
  await github.addBlockedBy(ref, blocker);
  return github.blockedByEvent(ref, blocker).catch(() => null);
}

async function dependencyWriter(db: Db, github: GitHubClient, ref: IssueReadRef, blocker: number) {
  const last = db.prepare(
    `SELECT call.task_id, call.session_id, pickup.actor_id AS agent, edge.addition_event_id
     FROM github_verb_dependencies edge JOIN github_verb_calls call ON call.id = edge.call_id JOIN events pickup ON pickup.id = call.session_id
     WHERE call.issue_repo = ? AND edge.waiting_issue = ? AND edge.blocking_issue = ? AND (edge.failure IS NULL OR edge.removal_attempted = 1)
     ORDER BY edge.id DESC LIMIT 1`,
  ).get(ref.issueRepo, ref.number, blocker) as (SessionWriter & { addition_event_id: string | null }) | undefined;
  if (!last?.addition_event_id) return undefined;
  const current = await github.blockedByEvent(ref, blocker).catch(() => null);
  return current === last.addition_event_id ? last : undefined;
}

/** 直した欄1つの子の行(ADR 0495 決定3・7)。タイトルと label には帰属の段落が無く、最後の書き手はこの行だけが言う。
 *  届かなかった欄の行(`recordIssueEditFailure`)とともに外への書き込みの記録で、盤面の状態の変化が commit したかに依らず真なので、状態の変化の
 *  transaction に入れない(ADR 0405 決定3(a))。一緒に書くのは親の呼び出しの行だけ。 */
function recordIssueEdit(db: Db, callId: number | bigint, edit: IssueFieldEdit): void {
  const [label, previous, at, hash] = "label" in edit ? [edit.label.toLowerCase(), edit.previousEventId, null, null] : [null, null, edit.editedAt, textHash(edit.text)];
  db.prepare("INSERT INTO github_issue_edits (call_id, field, label, previous_event_id, edited_at, text_hash) VALUES (?, ?, ?, ?, ?, ?)")
    .run(callId, edit.field, label, previous, at, hash);
}

function recordIssueEditFailure(db: Db, callId: number | bigint, field: string, label: string | null, reason: string): void {
  db.prepare("INSERT INTO github_issue_edits (call_id, field, label, failure) VALUES (?, ?, ?, ?)").run(callId, field, label?.toLowerCase() ?? null, reason);
}

/** task の GitHub の verb の呼び出しの記録を呼んだ順に(ADR 0450 決定3)。`session_id` はその session の `task_picked_up` の event id。
 *  書き込みが届いた行だけが `written` を持つ。 */
export function githubVerbCalls(db: Db, taskId: string) {
  const rows = db
    .prepare("SELECT id, session_id, verb, arguments, outcome, detail, issue_repo, issue_number, comment_id, url FROM github_verb_calls WHERE task_id = ? ORDER BY id")
    .all(taskId) as Array<{ id: number; session_id: number; verb: GitHubVerb; arguments: string; outcome: GitHubVerbOutcome; detail: string | null; issue_repo: string | null } & Omit<Written, "issue_repo">>;
  return rows.map(({ issue_repo, issue_number, comment_id, url, ...row }) => ({
    ...row,
    arguments: JSON.parse(row.arguments) as Record<string, unknown>,
    ...(issue_repo !== null && { written: { issue_repo, issue_number, comment_id, url } }),
  }));
}

/** `taskIds` が verb で書いた issue・コメント・編集・依存の edge を、1呼び出し1件で呼んだ順に(ADR 0450 決定7 / ADR 0495 決定6)。
 *  `exceptSession` の書いたものは除く。何も変えず edge も試さなかった編集は載せない。 */
function writesOf(db: Db, taskIds: readonly string[], exceptSession?: number): GitHubWrite[] {
  const edgesOf = db.prepare("SELECT waiting_issue, blocking_issue, action, failure FROM github_verb_dependencies WHERE call_id = ? ORDER BY id");
  const editsOf = db.prepare("SELECT field, label, failure FROM github_issue_edits WHERE call_id = ? ORDER BY id");
  return taskIds
    .flatMap((taskId) =>
      githubVerbCalls(db, taskId).flatMap(({ id, session_id, verb, arguments: args, written }): GitHubWrite[] => {
        if (!written || session_id === exceptSession) return [];
        const { issue_repo: repo, issue_number: number, comment_id, url } = written;
        const on = { id, task_id: taskId, repo, number, url };
        if (verb === "gh_issue_comment") {
          if (args.comment_id === undefined) return [{ ...on, kind: "comment" }];
          // 同じ文を渡した編集の行は comment_id を持たない
          return comment_id === null ? [] : [{ ...on, kind: "comment_edit" }];
        }
        const edges = edgesOf.all(id) as DependencyWrite[];
        const dependencies = edges.length > 0 && { dependencies: edges };
        if (verb === "gh_issue_create") return [{ ...on, kind: "issue", title: args.title as string, ...dependencies }];
        const edits = (editsOf.all(id) as Array<Omit<IssueEditWrite, "value"> & { label: string | null }>).map(({ field, label, failure }) => ({
          field, value: field === "title" ? (args.title as string).trim() : label, failure,
        }));
        return edits.length + edges.length === 0 ? [] : [{ ...on, kind: "issue_edit", ...(edits.length > 0 && { edits }), ...dependencies }];
      }),
    )
    .sort((a, b) => a.id - b.id);
}

/** task が全 session で書いたもの(人間の task 詳細)。 */
export const githubWrites = (db: Db, taskId: string): GitHubWrite[] => writesOf(db, [taskId]);

/** `sessionId` の worker に見せる一覧: task の前の session が書いたものと、統合レビューの段の上の task が書いたもの。 */
export const githubWritesShownTo = (db: Db, task: Task, sessionId: number): GitHubWrite[] => writesOf(db, [task.id, ...reviewWalkAbove(db, task)], sessionId);

/** issue に触れた依存の edge の記録を張った順に(ADR 0495 決定6)。`agent` と `session_id` は、張った session のもの。 */
export function issueDependencyWrites(db: Db, { issueRepo, number }: Pick<IssueReadRef, "issueRepo" | "number">) {
  return db
    .prepare(
      `SELECT call.task_id, call.session_id, pickup.actor_id AS agent, edge.waiting_issue, edge.blocking_issue, edge.action, edge.failure
       FROM github_verb_dependencies edge JOIN github_verb_calls call ON call.id = edge.call_id JOIN events pickup ON pickup.id = call.session_id
       WHERE call.issue_repo = ? AND ? IN (edge.waiting_issue, edge.blocking_issue) ORDER BY edge.id`,
    )
    .all(issueRepo, number) as Array<{ task_id: string; session_id: number; agent: string } & DependencyWrite>;
}

export type GitHubVerbInput =
  | { verb: "gh_issue_list"; args: IssueSearch & { next?: string } }
  | { verb: "gh_issue_view"; args: { number?: number; next?: string } }
  | { verb: "gh_issue_create"; args: { title: string; body: string; label?: string[]; blocked_by?: number[]; blocking?: number[] } }
  | { verb: "gh_issue_comment"; args: { number: number; body: string; comment_id?: string } }
  | { verb: "gh_issue_edit"; args: IssueEditArgs };
const dependencyFields = ["add_blocked_by", "add_blocking", "remove_blocked_by", "remove_blocking"] as const;
type IssueEditArgs = Partial<Record<(typeof dependencyFields)[number], number[]>> & { number: number; title?: string; body?: string; add_label?: string[]; remove_label?: string[] };

/** 直した欄1つの記録。label は GitHub の event の id が応答に無いので、直す前の最後の event を持ち、その次の event として引く(ADR 0495 決定3)。 */
type IssueFieldEdit =
  | { field: "title" | "body"; editedAt: string; text: string }
  | { field: "add_label" | "remove_label"; label: string; previousEventId: number | null };

/** `gh_issue_edit`: 欄をすべて判定してから、label を足す・外す・タイトルと本文の順に書く。知らない label は最初の書き込みで分かるので、何も
 *  書かずに拒める。最初に届いた書き込みより後の失敗は投げず `not_edited` に理由を返す —— 直った欄はもうある(ADR 0495 決定6 と同じ形)。
 *  `keep` は届いた書き込みを、待つ前に記録する。 */
async function editIssue(
  { db, github, ref, args, operations, author, taskId, sessionId, view, keep }: {
    db: Db; github: GitHubClient; ref: IssueReadRef; args: IssueEditArgs; operations: readonly GitHubOperation[]; author: VerbAuthor; taskId: string; sessionId: number;
    view: () => Promise<IssueView>; keep: (url: string, edits: IssueFieldEdit[], failure?: { fields: string[]; labels?: string[]; reason: string }) => number | bigint;
  },
): Promise<Record<string, unknown>> {
  const title = args.title?.trim();
  if (title !== undefined && whyBlank(title)) throw new DomainError("title must not be blank");
  if (args.body !== undefined && whyBlank(args.body)) throw new DomainError("body must not be blank");
  const add = labelNames(args.add_label);
  const remove = labelNames(args.remove_label);
  const open = editScope(operations, "issue_edit");
  if (!open && (args.title !== undefined || args.body !== undefined || args.add_label || args.remove_label)) throw new DomainError("these fields require issue_edit:session or higher");
  const dependencies = dependencyFields.filter((field) => args[field]?.length);
  const removal = editScope(operations, "dependency_remove");
  if (!removal && (args.remove_blocked_by || args.remove_blocking)) throw new DomainError("removing dependencies requires dependency_remove:session or higher");
  if ((args.add_blocked_by || args.add_blocking) && !operations.includes("dependency_add")) throw new DomainError("adding dependencies requires dependency_add");
  if (title === undefined && args.body === undefined && add.size + remove.size === 0 && !dependencies.length) throw new DomainError("pass at least one issue field or dependency");
  const both = [...add.keys()].find((key) => remove.has(key));
  if (both !== undefined) throw new DomainError(`label "${both}" is in both add_label and remove_label`);

  const issue = await view();
  const records = issueRecords(db, ref);
  const editor = { sessionId, taskId, agent: author.name };
  if (title !== undefined) assertWithinScope("this title", "issue_edit", open, records.titleWriter(issue), editor);
  if (args.body !== undefined) assertWithinScope("this body", "issue_edit", open, records.bodyWriter(issue), editor);
  const body = args.body === undefined ? undefined : resignedBody(args.body, author, taskId);

  // GitHub は同じ文の保存や付いている label の追加を編集にしない(#4590 の実測)—— 書けば前の書き手の編集を自分のものと記録してしまう
  const text = { ...(title !== undefined && title !== issue.title && { title }), ...(body !== undefined && body !== issue.body && { body }) };
  const steps: Array<{ fields: string[]; labels?: string[]; write: () => Promise<IssueFieldEdit[]> }> = [];
  const unchanged: string[] = [];
  if (add.size + remove.size > 0) {
    const labels = await github.readIssueLabels(ref);
    for (const name of [...add.values(), ...remove.values()]) {
      assertWithinScope(`label "${name}"`, "issue_edit", open, records.labelWriter(name, labels, issue), editor, "; if this label changed seconds ago, GitHub may not show that yet, so retry once");
    }
    const on = labelNames(labels.names);
    for (const [change, wanted] of [["add", add], ["remove", remove]] as const) {
      const names: string[] = [];
      for (const [key, name] of wanted) (on.has(key) === (change === "add") ? unchanged : names).push(name);
      if (names.length === 0) continue;
      const field = `${change}_label` as const;
      steps.push({
        fields: [field],
        labels: names,
        write: async () => {
          await github.changeIssueLabels(ref, change, names);
          return names.map((label) => ({ field, label, previousEventId: lastLabelEvent(labels.events, label)?.id ?? null }));
        },
      });
    }
  }
  if (Object.keys(text).length > 0) {
    steps.push({
      fields: Object.keys(text),
      write: async () => {
        // GitHub has no documented conditional issue PATCH. A correction after this read can still be overwritten.
        const current = await view();
        // The version carries no title until a rename event is visible, so the title text is compared as well.
        if (current.title !== issue.title || JSON.stringify(issueVersionOf(current)) !== JSON.stringify(issueVersionOf(issue))) {
          throw new DomainError("the title or body changed since the scope check; read the issue again before editing");
        }
        const edited = await github.editIssue(ref, text);
        return (["title", "body"] as const).filter((field) => field in text).map((field) => ({ field, editedAt: edited.editedAt, text: edited[field] }));
      },
    });
  }

  let callId: number | bigint | undefined;
  const notEdited: Array<{ fields: string[]; reason: string }> = [];
  for (const { fields, labels, write } of steps) {
    let edits: IssueFieldEdit[];
    try {
      edits = await write();
    } catch (err) {
      if (callId === undefined) throw err instanceof UnknownLabelError ? new DomainError(`${err.message}; nothing was edited`) : err;
      const failure = { fields, reason: gitFailureText(err) };
      keep(issue.url, [], { ...failure, labels });
      notEdited.push(failure);
      continue;
    }
    callId = keep(issue.url, edits);
  }
  callId ??= keep(issue.url, []);
  const results: DependencyWrite[] = [];
  for (const field of dependencies) {
    for (const other of new Set(args[field])) {
      const [waiting, blocker] = field.endsWith("_blocked_by") ? [ref.number, other] : [other, ref.number];
      const action = field.startsWith("add_") ? "add" : "remove";
      let failure: string | null = null;
      let additionEventId: string | null = null;
      let removalAttempted = false;
      try {
        const waitingRef = { ...ref, number: waiting };
        if (action === "add") additionEventId = await addDependency(github, waitingRef, blocker);
        else {
          const writer = removal === "any" ? undefined : await dependencyWriter(db, github, waitingRef, blocker);
          assertWithinScope("this dependency", "dependency_remove", removal, writer, editor);
          // A timeout can follow a committed removal. A scope refusal never reached GitHub.
          removalAttempted = true;
          await github.removeBlockedBy(waitingRef, blocker);
        }
      } catch (err) {
        failure = gitFailureText(err);
      }
      const edge: DependencyWrite = { waiting_issue: waiting, blocking_issue: blocker, action, failure };
      recordDependency(db, callId, edge, additionEventId, removalAttempted);
      results.push(edge);
    }
  }
  return {
    number: ref.number, url: issue.url,
    ...(results.length && { dependencies: results }),
    ...(unchanged.length > 0 && { labels_unchanged: unchanged }),
    ...(notEdited.length > 0 && { not_edited: notEdited }),
  };
}

/** label の名前を、GitHub と同じく大文字小文字を区別しない鍵で引く。 */
const labelNames = (names: readonly string[] = []) => new Map(names.map((name) => [name.toLowerCase(), name]));

/** GitHub の verb の1呼び出し(ADR 0450 決定1・2・3): 面の材料を `inputsOf` で読み直して面に無い verb は床で拒み、宣言の repo に盤面の
 *  client で撃つ。読みは予算で切って `next` を付け(ADR 0195)、書き込みは本文の末尾に帰属の段落を足してそのまま出す(ラベルもメンションも
 *  書かれたまま、件数の上限なし)。どの結末も1行記録する。
 *
 *  失敗の写し方は他の verb と同じ(ADR 0424 / 0442 / 0433)で、GitHub だけの規則は置かない: agent が入力を直せば通る失敗(無い番号・知らない
 *  ラベル・PR を探す検索語・空の題・長すぎる本文・壊れた next)は `DomainError`、それ以外(材料の読みの失敗を含む)はそのまま投げる —— 呼び手が回収する
 *  (ADR 0424 決定2)。rate limit も回収の側: ADR 0424 決定1 の「直せる」は worktree・commit・入力を直すか別の verb を選べば通るものだけで、
 *  待つことはどれにも当たらず、ADR 0450 は「天候で返す」案を退けた。rate limit で断られた書き込みは GitHub に出ていないので、撃ち直す
 *  session は重ねて書かない。上限で切った gh(timeout)はそうとは限らない —— 書き込みが届いた後に切れていれば、撃ち直しは重ねて書きうる。
 *  gh が書き込みを終えて出力だけが読めなかったもの(`UnreadIssueUrlError`・`UnreadCommentIdError`)は失敗でない: 分かっていることで ok の行を
 *  残し、書いたことを worker に告げる(扉の `unrecorded` と同じ扱い)。
 *  起票に添えた edge の失敗も例外: agent に直せないものも投げず、`dependencies_not_added` の理由として返す(ADR 0495 決定6)—— issue は
 *  もうあるので、拒否や回収にすると起票し直して重複を作る。`gh_issue_edit` の、最初の欄が届いた後の欄の失敗も同じで、`not_edited` の理由として
 *  返す —— 直った欄はもうある。 */
export async function runGitHubVerb({
  db,
  task,
  inputsOf,
  github,
  sessionId,
  call: { verb, args },
  now,
}: {
  db: Db;
  task: Task;
  inputsOf: () => GitHubVerbCallInputs;
  github: GitHubClient | undefined;
  sessionId: number;
  call: GitHubVerbInput;
  now: () => Date;
}): Promise<Record<string, unknown>> {
  const record = (outcome: GitHubVerbOutcome, detail: string | null, written?: Written) =>
    recordCall(db, { taskId: task.id, sessionId, verb, args, outcome, detail, written, at: now() });
  // 起票は edge を張る前に記録する —— その後で何が投げても、呼び出しの行は1本のまま
  let callId: number | bigint | undefined;
  try {
    const inputs = inputsOf();
    const { workspace } = inputs;
    const surface = githubVerbSurface(db, task, inputs);
    if (!surface.verbs.includes(verb) || !github || !workspace) throw new DomainError(`${verb} is not available in this session`);
    // 宛先は宣言の repo そのもの —— 記録として渡すので、token を待つ間に宣言が変われば client が撃たずに拒む(ADR 0430 決定2)
    const issueRepo = recordedForm(workspace)!;
    const notFound = (number: number) => (err: unknown) => {
      if (err instanceof IssueGoneError && err.reason === "not_found") throw new DomainError(`issue #${number} does not exist in this repository`);
      throw err;
    };
    let result: Record<string, unknown>;
    let written: Written | undefined;
    if (verb === "gh_issue_list") {
      const read = readPosition<IssueSearch>(verb, args);
      // `next` の digest は先頭の範囲の鍵で照らす —— gh の `--search` の並びは呼ぶたびに入れ替わりうるので番号の降順に揃える
      const found = await github.searchIssues({ workspace }, read.args).catch((err: unknown) => {
        throw err instanceof PullRequestSearchError ? new DomainError(err.message) : err;
      });
      const issues = found
        .sort((a, b) => b.number - a.number)
        .map(({ number, title, state, stateReason, url }) => ({ number, title, state, state_reason: stateReason, url }));
      result = packItems(read, "issues", issues, {}, { keyOf: (issue) => issue.number });
    } else if (verb === "gh_issue_view") {
      const read = readPosition<{ number?: number }>(verb, args);
      const number = read.args.number;
      if (number === undefined) throw new DomainError("pass number, or next alone");
      const ref = { workspace, number, issueRepo };
      const issue = await github.viewIssue(ref).catch(notFound(number));
      const { title, body, state, stateReason, url, author, duplicateOf } = issue;
      const { texts: [titleText, bodyText, ...commentTexts] } = expandIssue(db, issue, ref, task.id);
      // ADR 0451 決定9: the verb returns the whole thread as data and marks texts from untrusted writers.
      const warning = "not human-approved";
      const verdictByUrl = new Map(commentTexts.map((text) => [text.url, text]));
      const comments = issue.comments.map((comment) => {
        const verdict = verdictByUrl.get(comment.url);
        if (!verdict) throw new Error(`issue comment ${comment.id} has no trust verdict`);
        return {
          id: comment.nodeId, author: comment.author, body: comment.body, heading: verdict.heading,
          ...(!verdict.trusted && { approval_warning: warning }),
        };
      });
      result = packItems(read, "comments", comments, {
        number, title, state, state_reason: stateReason, duplicate_of: duplicateOf, url, author, body,
        title_heading: titleText.heading,
        ...(titleText.awaiting_approval && { title_approval_warning: warning }),
        body_heading: bodyText.heading,
        ...(bodyText.awaiting_approval && { body_approval_warning: warning }),
      });
    } else if (verb === "gh_issue_create") {
      // ADR 0495 決定2: `tools/call` は verb の欄をすべて登録するので、開いていない操作の欄はここで拒む
      if ((args.blocked_by || args.blocking) && !surface.operations.includes("dependency_add")) {
        throw new DomainError("blocked_by and blocking need the GitHub operation dependency_add, which is not open in this session; no issue was created");
      }
      if (whyBlank(args.title)) throw new DomainError("title must not be blank");
      const draft = { title: args.title, body: signedBody(args.body, inputs.author, task.id), label: args.label ?? [] };
      try {
        const created = await github.createIssue({ workspace }, draft);
        result = { ...created };
        written = { issue_repo: issueRepo, issue_number: created.number, comment_id: null, url: created.url };
      } catch (err) {
        if (err instanceof UnknownLabelError) throw new DomainError(`${err.message}; no issue was created`);
        if (!(err instanceof UnreadIssueUrlError)) throw err;
        result = { unrecorded: "the issue was created, but the board could not read its number or URL from gh's output; do not file it again" };
        written = { issue_repo: issueRepo, issue_number: null, comment_id: null, url: null };
      }
      callId = record("ok", null, written);
      const created = written.issue_number;
      const notAdded: Array<{ blocked_by?: number; blocking?: number; reason: string }> = [];
      for (const field of ["blocked_by", "blocking"] as const) {
        for (const other of new Set(args[field])) {
          const [waiting, blocker] = field === "blocked_by" ? [created, other] : [other, created];
          let failure: string | null = null;
          let additionEventId: string | null = null;
          if (waiting === null || blocker === null) failure = "the board could not read the new issue's number";
          else {
            try {
              additionEventId = await addDependency(github, { workspace, number: waiting, issueRepo }, blocker);
            } catch (err) {
              failure = gitFailureText(err);
            }
          }
          recordDependency(db, callId, { waiting_issue: waiting, blocking_issue: blocker, action: "add", failure }, additionEventId);
          if (failure !== null) notAdded.push({ [field]: other, reason: failure });
        }
      }
      if (notAdded.length > 0) result.dependencies_not_added = notAdded;
    } else if (verb === "gh_issue_edit") {
      const ref = { workspace, number: args.number, issueRepo };
      result = await editIssue({
        db, github, ref, args, operations: surface.operations, author: inputs.author, taskId: task.id, sessionId,
        view: () => github.viewIssue(ref).catch(notFound(args.number)),
        keep: (url, edits, failure) => {
          callId = db.transaction(() => {
            const id = callId ?? record("ok", null, { issue_repo: issueRepo, issue_number: args.number, comment_id: null, url });
            for (const edit of edits) recordIssueEdit(db, id, edit);
            for (const field of failure?.fields ?? []) {
              for (const label of failure!.labels ?? [null]) recordIssueEditFailure(db, id, field, label, failure!.reason);
            }
            return id;
          })();
          return callId;
        },
      });
    } else {
      if (whyBlank(args.body)) throw new DomainError("body must not be blank");
      const ref = { workspace, number: args.number, issueRepo };
      if (args.comment_id !== undefined) {
        const scope = editScope(surface.operations, "comment_edit");
        if (!scope) throw new DomainError("comment_edit is not available in this session");
        const issue = await github.viewIssue(ref).catch(notFound(args.number));
        const comment = issue.comments.find(c => c.nodeId === args.comment_id);
        if (!comment) throw new DomainError("unknown comment_id on this issue");
        const { doorCommentIds, originals, lastWriter } = commentRecords(db, ref);
        const worker = lastWriter(comment);
        // ADR 0495 決定7: a door post can lose its ID, so require evidence of a worker post for the shared App.
        if (doorCommentIds.has(comment.id) || (comment.author === BOARD_APP_LOGIN && !originals.has(comment.id))) {
          throw new DomainError("a possible board door comment cannot be edited");
        }
        assertWithinScope("this comment", "comment_edit", scope, worker, { sessionId, taskId: task.id, agent: inputs.author.name });
        const body = resignedBody(args.body, inputs.author, task.id);
        result = { id: comment.id, url: comment.url };
        if (body !== comment.body) {
          // GitHub has no documented conditional comment PATCH. A correction after this read can still be overwritten.
          const current = (await github.viewIssue(ref).catch(notFound(args.number))).comments.find(c => c.nodeId === comment.nodeId);
          if (!current || current.id !== comment.id || current.body !== comment.body ||
              current.lastEditedAt !== comment.lastEditedAt || current.editor !== comment.editor || current.author !== comment.author) {
            throw new DomainError("comment changed since the scope check; read it again before editing");
          }
          const at = await github.editIssueComment(ref, comment.id, body);
          written = { issue_repo: issueRepo, issue_number: args.number, comment_id: comment.id, url: comment.url };
          callId = db.transaction(() => {
            const id = record("ok", null, written);
            db.prepare("INSERT INTO github_comment_edits (call_id, edited_at, body_hash) VALUES (?, ?, ?)").run(id, at, textHash(body));
            return id;
          })();
        } else {
          // Saving identical text preserves the previous editor and timestamp on GitHub.
          written = { issue_repo: issueRepo, issue_number: args.number, comment_id: null, url: comment.url };
        }
      } else {
        if (!surface.operations.includes("issue_comment")) throw new DomainError("issue_comment is not available in this session");
        try {
          const posted = await github.addIssueComment(ref, signedBody(args.body, inputs.author, task.id)).catch(notFound(args.number));
          result = { ...posted };
          written = { issue_repo: issueRepo, issue_number: args.number, comment_id: posted.id, url: posted.url };
        } catch (err) {
          if (!(err instanceof UnreadCommentIdError)) throw err;
          result = { unrecorded: `the comment was posted to issue #${args.number}, but the board could not read its id or URL from gh's output; do not post it again` };
          written = { issue_repo: issueRepo, issue_number: args.number, comment_id: null, url: null };
        }
      }
    }
    callId ??= record("ok", null, written);
    return result;
  } catch (err) {
    callId ??= record(err instanceof DomainError ? "refused" : "failed", err instanceof Error ? err.message : String(err));
    throw err;
  }
}
