import { HUMAN_ACTOR_ID } from "./actor-id.js";
import { allowlistRefusalSummary } from "./allowlist-refusals.js";
import type { Db } from "./db.js";
import { getLogCursor, withCheckoutLocationsHidden } from "./events.js";
import type { HumanSurfaceDeps } from "./human-surface-deps.js";
import { blockingRootOf, landingAnnotation, landingState, settledByObservation } from "./landing.js";
import { movedPins } from "./memory.js";
import { roomRcaChoice } from "./quarantine.js";
import { questionKindOf } from "./question-kind.js";
import { approvalAnnotation, type BoardTask, directCancelDiscards, getTask, heldCheckoutTotals, holdsCheckout, interviewRoomPath, isFixedChoiceQuestion, latestPosedProbe, listBoard, needsComment, optionDescriptions, passedCompletionId, placedRoots, presentTask, questionBlocking, questionCancelDiscards, type RecipientRegistry, recipientAnnotation, type Task, type TierRef, taskHistoryRows } from "./tasks.js";
import { listLog } from "./triage.js";
import type { AllowlistRefusalSummary } from "./wire-contract.js";
import { buildWorkspaceResolver, humanWorkbenchDisplay, resolveWorkspacesBaseDir } from "./workspace.js";

/** 口が欄を返さないこと(ADR 0525 決定1)か、返す欄に説明が無いこと(決定8)の出所: そう決めた ADR の番号か、どうするかを決める issue の番号。 */
export type OmissionSource = { kind: "decided"; adr: string } | { kind: "undecided"; issue: number };

/** 人間面の口が、ある読みから返さない欄の宣言。宣言した欄は計算もされず、行を消せばその欄が応答に載る(ADR 0525 決定1)。 */
export type Omissions<Field extends string> = Readonly<Record<Field, OmissionSource>>;

/** 宣言されていない欄だけを計算する(ADR 0525 決定1)。その行に当たらない条件つきの欄は、宣言でなく `fields` に入れないことで表す。 */
function undeclaredFields<Fields extends { [field: string]: (() => unknown) | undefined }, Omitted extends keyof Fields & string>(fields: Fields, omitted: Omissions<Omitted>) {
  return Object.fromEntries(Object.entries(fields).flatMap(([field, read]) => (read && !(field in omitted) ? [[field, read()]] : []))) as {
    [Field in keyof Fields as Exclude<Field, Omitted>]: ReturnType<NonNullable<Fields[Field]>>;
  };
}

/** 盤面の一覧の読みが使う依存。 */
type BoardReadDeps = Pick<HumanSurfaceDeps, "db" | "workspace" | "resolveWorkspace" | "registryCandidates" | "defaultAgentName" | "auditorName" | "interviewerName">;

const blockingRootFor = ({ db, resolveWorkspace, workspace }: BoardReadDeps) => blockingRootOf(db, buildWorkspaceResolver(resolveWorkspace, workspace));

/** 人間面の盤面の一覧の読み。行の全部の欄をここで組む(ADR 0525 決定1)—— task 1件の読みだけの欄は足さない。同期で、何も書かない。
 *  宣言は行の種類で分ける: `discards` は question の注釈にもあり、question でない行の宣言が question の行の欄を落とさない。 */
export function readBoard<Omitted extends "landing_state" | "discards" = never>(deps: BoardReadDeps, omitted: { nonQuestion: Omissions<Omitted> }) {
  const { db } = deps;
  const blockingRoot = blockingRootFor(deps);
  return listBoard(db, deps.defaultAgentName, deps.auditorName, deps.interviewerName).map((row) =>
    row.type === "question"
      ? { ...row, ...questionAnnotations(db, row, deps) }
      : {
          ...row,
          ...undeclaredFields(
            {
              landing_state: () => landingState(db, row),
              // 直接の cancel が捨てる成果(ADR 0271 決定5)。その門は保存された行で判定する —— 応答の行の status と assignee は表示用に導いた値
              discards: () => directCancelDiscards(db, getTask(db, row.id)!, blockingRoot),
            },
            omitted.nonQuestion,
          ),
        },
  );
}

/** task 1件の読みが使う依存。 */
export type TaskReadDeps = BoardReadDeps & Pick<HumanSurfaceDeps, "workspacesDir">;

/** 人間面の task 1件の読み。`task` は保存された行で、注釈と条件はこれで判定する —— 応答の行の status と assignee は表示用に導いた値である。
 *  全部の欄をここで組む(ADR 0525 決定1)。同期で、何も書かない。無い task を断るのは口。 */
export function readTask<Omitted extends "landing_state" | "human_stops" | "placed_roots" | "blocking_root" | "interview_room" | "posed_head" = never>(
  deps: TaskReadDeps,
  task: Task,
  omitted: Omissions<Omitted>,
) {
  const { db } = deps;
  const blockingRoot = blockingRootFor(deps);
  const row = presentTask(db, task, deps.defaultAgentName, deps.auditorName, deps.interviewerName);
  return {
    ...row,
    ...(task.type === "question" ? questionAnnotations(db, task, deps) : { discards: directCancelDiscards(db, task, blockingRoot) }),
    ...undeclaredFields(
      {
        human_stops: () => taskHistoryRows(db, task.id).flatMap(({ id, entry }) => ("stopped_by_human" in entry ? [{ id, ...entry.stopped_by_human }] : [])),
        // ADR 0384 決定3: 分解元の側から、ここから別の workspace に置いた根を辿る(根の側は origin_task_id)
        placed_roots: () => placedRoots(db, task.id),
        ...(task.type !== "question" && { landing_state: () => landingState(db, task) }),
        // ADR 0413 決定3: 塞ぐ根の理由は、保存された status が todo の task に返す(キューは todo / skipped と見える行に当てる)。キューに載らない
        // 人間担当の task は走らせる側が盤面でないので返さない(`listQueue` と同じ線)。question には述語が当たらない
        ...(task.status === "todo" && task.assignee !== HUMAN_ACTOR_ID && { blocking_root: () => blockingRoot(task) ?? undefined }),
        // 見えないことだけが穴(ADR 0082 の線): Interview の root の面接室のホスト上の在り処と、受験者が分岐する出題の head(ADR 0273 決定1・3)
        ...(task.type === "interview" && {
          interview_room: () => interviewRoomPath(db, task.id) ?? null,
          posed_head: () => latestPosedProbe(db, task.id)?.head ?? null,
        }),
      },
      omitted,
    ),
    // ADR 0374 決定2: 人間担当の work 自身の作業台の在り処(完了の dialog が text C4 で言う)と、開いている間のコマンド
    ...(row.has_task_branch && humanWorkbenchDisplay(resolveWorkspacesBaseDir(deps.workspacesDir), task)),
  };
}

/** 人間面の判断ログの読み(古い順)と未読カーソル。行の全部の欄をここで組む(ADR 0525 決定1)。同期で、何も書かない。 */
export function readDecisionLog<Omitted extends "unread" | "passed_completion" | "allowlist_refusals" = never>(
  db: Db,
  defaultWorkspaceName: string | undefined,
  omitted: Omissions<Omitted>,
) {
  const cursor = getLogCursor(db);
  // task ごとに1回だけ引く
  const passedIds = new Map<string, number | undefined>();
  const passedId = (taskId: string) => {
    if (!passedIds.has(taskId)) passedIds.set(taskId, passedCompletionId(db, getTask(db, taskId)!));
    return passedIds.get(taskId);
  };
  const allowlistRefusals = new Map<string, AllowlistRefusalSummary | null>();
  const allowlistRefusalsOf = (taskId: string) => {
    if (!allowlistRefusals.has(taskId)) allowlistRefusals.set(taskId, allowlistRefusalSummary(db, taskId));
    return allowlistRefusals.get(taskId)!;
  };
  // ADR 0485 決定3: 判断ログは event を人間に出す面 —— task の checkout の在り処を伏せる
  const entries = withCheckoutLocationsHidden(db, listLog(db, defaultWorkspaceName)).map((entry) => ({
    ...entry,
    ...undeclaredFields(
      {
        // ADR 0065 決定6: a human-authored entry remains in the log and can still be objected
        // to, but it is never new information to that same single human.
        unread: () => entry.actor_id !== HUMAN_ACTOR_ID && entry.id > cursor,
        // ADR 0466 決定6・9: WebUI の完了の行の展開は task の行の通した完了を描くので、task の行が持つ報告の行にだけ出す
        passed_completion: () => entry.payload.kind === "completion_reported" && passedId(entry.task_id) === entry.id,
        // ADR 0490 決定5: 完了報告の行は、その task の全 session の許可リストの拒否を載せる
        allowlist_refusals: () => (entry.payload.kind === "completion_reported" ? allowlistRefusalsOf(entry.task_id) : null),
      },
      omitted,
    ),
  }));
  return { entries, cursor };
}

/** question 行が読むときに運ぶ注釈(issue #1179・ADR 0092 決定4・ADR 0179 決定4・issue #1309・#1304・ADR 0265 決定7・ADR 0271 決定4・ADR 0385 決定5・ADR 0456 決定2・ADR 0490 決定5)。HTTP の `GET /api/tasks`・
 *  `GET /api/tasks/:id` と管理MCP の `list_board`・`get_task` がここを広げる。 */
export function questionAnnotations(
  db: Db,
  task: Task | BoardTask,
  /** 宛先の question の候補を読む registry(ADR 0459 決定5)。Absent → registry の無い盤面の候補。 */
  registry: RecipientRegistry = {},
) {
  // ADR 0456 決定2: 人間にだけ見せる Interview の文は、親が受験者という事実から示す —— purpose には入れない
  const examineeParent = task.parent_id !== null && getTask(db, task.parent_id)?.interview_target_id != null;
  return {
    only_this_target: examineeParent,
    cancel_may_end_interview: examineeParent && task.question_cancel_option !== null,
    landing: landingAnnotation(db, task),
    approval: approvalAnnotation(db, task),
    moved: movedPins(db, task.question_proposal),
    blocking: questionBlocking(db, task.id),
    needs_comment: needsComment(task),
    free_text: !isFixedChoiceQuestion(task),
    settled_by_observation: settledByObservation(db, task),
    discards: questionCancelDiscards(db, task),
    room_rca_choice: roomRcaChoice(db, task),
    option_descriptions: optionDescriptions(db, task),
    recipient: recipientAnnotation(task, registry),
    // ADR 0485 決定3: 取り置きの question の欄が、盤面が持つ checkout の数と大きさを出す
    held_checkout: task.question_kept_pickup !== null ? { held: holdsCheckout(db, task.parent_id!, task.question_kept_pickup), board: heldCheckoutTotals(db) } : null,
    allowlist_refusals: questionAllowlistRefusals(db, task),
  };
}

/** ADR 0490 決定5: worker の session を持つ task についての question は、結ばれた task(停止の理由は止められた task、ほかは親)の許可リストの拒否を載せる。 */
function questionAllowlistRefusals(db: Db, task: Task | BoardTask): AllowlistRefusalSummary | null {
  const kind = questionKindOf<TierRef>(task);
  if (kind.kind === "stop_reason") return allowlistRefusalSummary(db, kind.task_id);
  return (kind.kind === "escalation" || kind.kind === "failure" || kind.kind === "premise_breach") && task.parent_id !== null ? allowlistRefusalSummary(db, task.parent_id) : null;
}
