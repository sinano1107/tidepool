import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Router } from "express";
import { z } from "zod";
import { HUMAN_ACTOR_ID } from "./actor-id.js";
import { definitionsOf, withDefinitions } from "./board-terms.js";
import { listConversations, noConversation, noConversationSession, readConversation, readConversationSession } from "./conversations.js";
import { SUPPORTED_DISPLAY_LANGUAGES } from "./display-language.js";
import { DomainError } from "./domain-error.js";
import { listEventsForHumans } from "./events.js";
import {
  executionSettingsChangeSchema,
  interviewTargetSchema,
  PRIORITY_FIELD_DESCRIPTION,
  readExecutionSettingsWithQuarantine,
  tierFieldDescriptions,
  withAgentTiers,
} from "./execution-setting.js";
import { humanMemoryDoor } from "./human-memory-door.js";
import { moveThroughHumanDoor } from "./human-queue-door.js";
import { type OmissionSource, type questionAnnotations, readBoard, readQueue, readTask, readYourTasks } from "./human-reads.js";
import { humanSettingsDoor } from "./human-settings-door.js";
import type { HumanSurfaceDeps } from "./human-surface-deps.js";
import {
  addIssueCommentThroughHumanDoor,
  answerInputSchema,
  cancelThroughHumanDoor,
  completeThroughHumanDoor,
  decomposeThroughHumanDoor,
  editThroughHumanDoor,
  humanCompletionInputSchema,
  listMemoryEntriesForHuman,
  placeThroughHumanDoor,
  registerThroughHumanDoor,
  retryInterviewThroughHumanDoor,
  startWorkThroughHumanDoor,
  stopThroughHumanDoor,
  submitAnswer,
  takeInWorkThroughHumanDoor,
} from "./human-verbs.js";
import {
  JUDGED_AFTER_THE_EDIT,
  MEMORY_BRANCHES_DESCRIPTION,
  ONLY_WHERE_COMPLETION_REVIEW_FIRES,
  ONLY_WHERE_REVIEW_FIRES,
  REVIEW_FLAG_ONLY_ON_WORK_CHILDREN,
  REVIEW_TIER_BY_TYPE,
  REVIEWER_NAMES,
  toolError,
  toolResult,
} from "./mcp.js";
import {
  ANCHOR_FIELDS,
  CITABLE_EPISODE,
  changeMemorySettings,
  humanBehaviorSchema,
  humanDefinitionSchema,
  humanExemplarSchema,
  humanKnowledgeSchema,
  invalidationSchema,
  listMemoryBranches,
  memoryBranchMoveSchema,
  memoryFoldSchema,
  memoryListFilterSchema,
  memoryMoveSchema,
  memorySettingsChangeSchema,
  previewCaseWithLineIds,
  readMemorySettings,
  rebuildMemoryIndex,
  TOKENIZER,
} from "./memory.js";
import {
  changeMetaReviewSettings,
  firstMetaReviewSchema,
  metaReviewSettingsChangeSchema,
  readMetaReviewSettings,
  readMetaReviewStatus,
} from "./meta-review.js";
import { whyNotPositiveInteger } from "./positive-integer.js";
import { authorityProfileSchema, isBuiltInAgentName, itemsToAnswerDeclarationSchema, prBodyDeclarationSchema } from "./registry.js";
import { registryDoorRefusalOf } from "./registry-door-refusal.js";
import { requiredTextSchema } from "./required-text-schema.js";
import { nextDescription, packItems, type ReadPosition, readNext } from "./response-budget.js";
import { listHaltedRefires, markHaltedRefire, refireKeySchema } from "./retrospective.js";
import { createStatelessMcpRouter, wrapEveryVerb } from "./stateless-mcp.js";
import {
  type BoardTask,
  getTask,
  type Unstored,
} from "./tasks.js";
import { HAND_OVER_AFTER_TEXT } from "./triage.js";
import type { CreateWorkspaceInput } from "./workspace-create.js";

// issue #685: top-level の union は SDK が object と認識せず引数を1つも advertise
// しない。平らな object にして、mode と path / repo の組み合わせは refine で強制する
const createWorkspaceSchema = z
  .object({
    name: requiredTextSchema,
    notes: z.string().min(1).optional(),
    protected: z.boolean().optional(),
    mode: z.enum(["register", "clone", "create"]),
    path: requiredTextSchema.optional().describe("Required for register (the existing checkout); ignored otherwise."),
    repo: requiredTextSchema.optional().describe("Required for clone (anything git clone accepts); ignored otherwise."),
  })
  .superRefine((input, ctx) => {
    if (input.mode === "register" && input.path === undefined)
      ctx.addIssue({ code: "custom", path: ["path"], message: "register requires path" });
    if (input.mode === "clone" && input.repo === undefined)
      ctx.addIssue({ code: "custom", path: ["repo"], message: "clone requires repo" });
  });

/** refine 済みの平らな入力を mode の分だけのフィールドに narrow する — 旧 union が
 *  他 mode のキーを黙って剥がしていた挙動を保つ。 */
function toCreateWorkspaceInput({ path, repo, ...rest }: z.infer<typeof createWorkspaceSchema>): CreateWorkspaceInput {
  if (rest.mode === "register") return { ...rest, mode: "register", path: path! };
  if (rest.mode === "clone") return { ...rest, mode: "clone", repo: repo! };
  return { ...rest, mode: "create" };
}

const agentFieldsSchema = z.object({
  authority: requiredTextSchema,
  description: requiredTextSchema,
  provider: requiredTextSchema,
  icon: z.string().optional(),
  skills: z.array(z.string()),
  inject_skills: z.array(z.string()).optional(),
  unlock_skills: z.array(z.string()).optional(),
  system_prompt: z.string(),
  // ADR 0448 決定3: 立てるのは危険な値で、確認の無いこの扉では買えない(ADR 0088)
  instruction_maintainer: z.boolean().optional(),
});

/** ADR 0088: 危険な値の確認は WebUI 専用の扉 — 管理MCP に確認引数は無いので、この門はここでは絶対に開けない。理由コードを畳まず、案内だけ乗せる。 */
const dangerousValuesToolError = (reasons: string[]) =>
  toolError(`dangerous values (${reasons.join(", ")}) require human confirmation; confirm and save this in the WebUI's settings screen.`);

/** Maps a registry door's failure to a tool error by the kind it names (ADR 0538 決定1). What no door here can meet reads like a failure that
 *  names no kind: the confirmation of a deletion, a checkout in use that `register` did not take, and a saved change with a step left. */
function registryToolError(err: unknown) {
  const refusal = registryDoorRefusalOf(err);
  switch (refusal?.kind) {
    case "correctable":
    case "notFound":
    case "blocked":
    case "declarationChanged":
    case "notConfirmable":
    case "registryUnreadable":
      return toolError(refusal.message);
    case "boardNotConfigured":
      return toolError(`registry configuration missing: ${refusal.message}`);
    case "confirmationRequired":
      if (refusal.confirmation.of === "dangerousValues") return dangerousValuesToolError(refusal.confirmation.reasons);
  }
  return toolError(`registry upstream error: ${err instanceof Error ? err.message : String(err)}`);
}

export const MANAGEMENT_MCP_INSTRUCTIONS = `Tidepool is a personal task board that dispatches work to autonomous AI
workers. Humans register tasks (work or review, optionally backed by a GitHub
issue); the board queues them, spawns a worker per task, and records every
decision workers make in an append-only decision log. When a worker is
uncertain, it escalates by raising a question task, which only a human may
answer. A git-versioned registry defines agents (worker definitions),
authority profiles (what an agent may do), and workspaces (the repositories
workers operate on). ${definitionsOf("authority", "definition")}

You are connected to the Management MCP: a human-facing control surface equal
in rank to the WebUI. You operate it as an extension of the human you are in
conversation with (prosthetic-hand model). Every operation you perform here
is attributed to that human, not to you — exactly as if they had clicked the
WebUI themselves. This implies:

- Do not answer a question task or cancel a task unless the human has
  explicitly made that judgment in your conversation. When in doubt, show
  the human the task and ask. Answers you submit are counted as human
  decisions in the board's statistics.
- Registry changes you make (agents, profiles, workspaces) are committed to
  main as human-authored changes. Authority profile and workspace edits that
  carry a dangerous value (unattended merge, a wildcard, unprotecting, a
  non-empty allowlist, letting workers fetch any site, setting a workspace's head repo) are rejected here outright — confirm and save those in
  the WebUI's settings screen instead.
- Reading the decision log here does NOT mark it as read by the human. An
  entry becomes read only when the WebUI shows it to them. If the human relies
  on you for log awareness, relay what you read; the same entries will still
  appear the next time they read the log in the WebUI.`;

/** question の注釈の説明を欄ごとに持つ —— 欄を足して説明を書かなければ型検査が落ちる(ADR 0525 決定8)。説明の無い欄は出所を宣言する。文に並ぶのはこの順。 */
const QUESTION_ANNOTATION_DESCRIPTIONS: Record<keyof ReturnType<typeof questionAnnotations>, string | OmissionSource> = {
  landing: "null for a general question; for a landing question, `blocked_by` says why a `merge` answer would be rejected right now — `attached_children`, `live_receivers` (a merge conflict into a branch it lands is still unresolved: a conflict resolver is working on it, or its merge back workbench question is open) or `objections` (objections to the work it lands are not handed over to repair yet) — or null when none of these holds, which does not promise that `merge` is accepted: it is also refused while `content_left_behind` is present, and the PR's CI can refuse it too; `content_left_behind`, true and present only while the board holds finished work for this landing that is missing from what `merge` would land (the PR's head as the board last pushed it, or the local task branch) or cannot compare the two — `hold` can still be answered; `ci_repair`, present while a CI repair the board raised for the PR's red CI, or the question choosing its assignee, is unsettled, is that task's id; `ci_protected_branch_wait`, present while the board waits on the protected branch before rerunning the PR's red CI, has `base`, the protected branch commit the failed run tested, and `result`, why it waits — `failure`, `cancelled` or `unreported` (that commit's CI was red, cancelled, or reported nothing); `conflict_awaits_merge`, `true` while `blocked_by` is null, `content_left_behind` is absent, the PR conflicts with the protected branch and the board leaves that until a human answers `merge`: that answer is refused and makes the board resolve the conflict, and `merge` has to be answered again once CI is green on the result",
  approval: "for a child-approval question, whether approving raises the parent's risk; otherwise null",
  blocking: "the id of the parent task it holds up, or null",
  moved: "for a memory proposal, one element per pinned entry moved since the proposal was shown: `id` is the entry as pinned, `tail_id` is where it lives now with its current `path` / `scope`, and an answer applies to `tail_id`",
  needs_comment: "the answers that `answer_question` refuses without a non-blank comment; empty when every answer takes an optional one",
  free_text: "false when an answer must match one of the item's options verbatim, or for a recipient question one of `recipient.candidates`; true when free text is accepted",
  option_descriptions: "option → one line saying what that answer does and who acts next; empty when the question carries none",
  held_checkout: "on a question the board raised after setting a task checkout's work aside: `held`, whether the board holds this question's task checkout — while it does, the question takes only `discard` or `redo_set_aside`, and neither closes it — and `board`, how many task checkouts the board holds and their total size in bytes as recorded when it took them, `at_least` when a count stopped at its limit; otherwise null",
  allowlist_refusals: "for an escalation, failure or premise-breach question, those of its parent's worker sessions; for a stop-reason question, those of the stopped task: `command` for shell commands, `domain` for network destinations from the worker's own sandbox and `board_sandbox`, by host name, for those from the board sandbox, each present only when some session could be refused that way, with `refused`, each refused text and how many times it was refused, `unobserved`, true when the board did not observe some session for it, and `cut`, present when too many were refused to record each; null when none was observed or for any other question",
  recipient: "for a recipient question: `candidates`, the assignees that can take it now with the default agent first as the initial choice, and `description`, what answering with one of them does; answer_question takes one of `candidates` or the item's option, and refuses any other name; otherwise null",
  falling_roots: "placed roots the cancel option, or `drop this work` on a PR promotion question, cancels, by id and title, including nested placements",
  discards: "for a failure or premise-breach question, the done work that holds an artifact on its task branch, as `id` and `title`, which its cancel option discards; for a PR promotion question that offers `drop this work`, the same for the tasks that answer cancels; otherwise empty",
  only_this_target: "true when the question's parent is an Interview examinee: the answer and comment reach only this target of the Interview — tell the human so; otherwise false",
  cancel_may_end_interview: "true when, in addition, the question has a cancel option: if no other target of this Interview is done or still unsettled, the Interview ends too — tell the human so; otherwise false",
  settled_by_observation: { kind: "undecided", issue: 4277 },
  room_rca_choice: { kind: "undecided", issue: 4277 },
};

const describedAnnotations = Object.entries(QUESTION_ANNOTATION_DESCRIPTIONS).flatMap(([field, description]) =>
  typeof description === "string" ? [`\`${field}\` (${description})`] : [],
);
const TASK_ANNOTATIONS_DESCRIPTION =
  "`conversation_id` is the root_task_id with which read_decision_log returns the conversation the task or question is in, or null for a question that is in none. " +
  `A question also carries ${new Intl.ListFormat("en").format(describedAnnotations)}` +
  ". A non-question task carries `falling_roots` for direct cancellation and `discards`: the done work holding an artifact on its task branch that a direct cancel_task of it would discard, empty when it cannot be directly cancelled or nothing would be discarded. " +
  definitionsOf("recipientQuestion", "conflictResolver", "allowlistRefusal", "boardSandbox", "ciRepair");

const ORIGINAL_LANGUAGES = SUPPORTED_DISPLAY_LANGUAGES.join(", ");

/** 空白だけの原文は domain が無いものとして捨てる(normalizeText)ので、送ったことにしない。 */
const sent = (value: unknown) => typeof value === "string" && value.trim() !== "";

/** 原文を送るなら言語の申告は必須(ADR 0230 決定1)。WebUI は申告を送らない(言語は写しの一致か表示言語)ので、門は管理MCP の
 *  扉だけが持つ。書き込みの4つの verb と answer_question の修正値が同じ欄の名前で通る。 */
function requireOriginalLanguage<T extends Record<string, unknown>>(input: T): T {
  if ((sent(input.original_title) || sent(input.original_text)) && !input.original_language) {
    throw new DomainError(`an original needs original_language: the language the human wrote it in (${ORIGINAL_LANGUAGES})`);
  }
  if (Array.isArray(input.annotations) && input.annotations.some((a: { original?: unknown; original_language?: unknown }) => sent(a?.original) && !a.original_language)) {
    throw new DomainError(`an annotation's original needs its own original_language: the language the human wrote it in (${ORIGINAL_LANGUAGES})`);
  }
  return input;
}

/** 結果を返し、DomainError は tool error にする。 */
export const domainResult = async <R>(write: () => Unstored<R> | Promise<Unstored<R>>) => {
  try {
    return toolResult<unknown>(await write());
  } catch (err) {
    if (err instanceof DomainError) return toolError(err.message);
    throw err;
  }
};

/** 予算と続きで読む口(ADR 0195): 最初の引数か続き(next)のどちらか一方から読みの位置を作り、`read` が詰めた応答を返す。
 *  続きは最初の引数を自分の中から戻すので渡し直しは要らない。 */
export async function readBudgeted<A extends Record<string, unknown>, R>(
  verb: string,
  { next, ...args }: A & { next?: string },
  read: (position: ReadPosition<A>) => Unstored<R> | Promise<Unstored<R>>,
) {
  const given = Object.keys(args).filter((name) => args[name] !== undefined);
  if (next !== undefined && given.length > 0) return toolError(`pass ${given.join(", ")} or next, not both`);
  return domainResult(() => read(next === undefined ? { verb, args: args as unknown as A } : readNext<A>(verb, next)));
}

/** 書き込みの ack に載せる task の識別と状態(ADR 0195)。本文(purpose・完了基準など)は呼び手が持っているか get_task で読む。 */
const taskAck = ({ id, type, status, assignee, raw_assignee }: BoardTask) => ({ id, type, status, assignee, raw_assignee });
/** ADR 0516 決定8: 赤と分かっているのは変更ごとの知識なので、workspace でなく根に付ける。 */
const LEAVE_CI_RED =
  "Root work tasks only: refused, whatever its value, on a task with a parent or of any type other than work. true tells the board to leave red CI on this root's pull request alone: no rerun, no wait for the protected branch and " +
  "no CI repair; it asks you in the merge question at once (on an external pull request it says so in a comment). false or omitted: the board pursues red CI.";

/** ADR 0528 決定8 / ADR 0543 決定2: the one description of `waiting_on`, on every read that returns it. */
const WAITING_ON_DESCRIPTION =
  "`waiting_on` lists everything the task waits for, what needs a human first; the board starts the task only after every entry is gone. " +
  "An `execution` entry alone holds alternatives: no provider and model this task may use can run now, and the entry goes away as soon as any one item of `any_of` is over. " +
  "An item is over once every reason in its `all_of` is gone; it names its `provider`, and a provider is listed twice when its models are kept out for different reasons. In `all_of`, " +
  "`usage` means the provider's usage could not be read, so the board does not use it: `unauthorized` its credentials were refused, `absent` the board has none for it, `unobservable` any other failure; it goes away once a later read succeeds. " +
  "`window` means a usage limit is closed, and `opens_at` is when it opens as of now. `no_tier_row` means the execution-setting table has no row for that provider at `tier`, the tier this task asks for. " +
  "`undeclared` means the Interview target this task measures is on a provider its agent does not declare. `question` is an open question, as in the entry below, about something that keeps only that provider or model out: " +
  "`providerAuth` its authentication; `harnessContainment` the containment of the Harness (`harness`) it runs on; `harnessContainmentUnobservable` that check got no answer, and the question also closes by itself once the check passes; " +
  "`workerMcpReachability` workers on `harness` cannot reach the board; `workspaceContainment` `harness` in `workspace`; `tableRow` the provider refused `model`; `tableRowEffort` `model` does not run at `effort` as written (null means no effort); " +
  "`interviewTarget` and `interviewTargetEffort` the same two for an Interview target that is not a row of the table. " +
  "A `question` entry is an open question about something the board stopped, and goes away once that question (`question_id`) closes. `quarantine` says what is stopped: " +
  "`workspace` a workspace this task uses, or an interview room it opens, named by the id of its Interview; `agent` the agent that would run it; " +
  "`workspaceContainment` a Harness (`harness`) in `workspace`; `skillInjection` this `agent` in this `workspace`, because required skills are missing there; " +
  "`workspaceDeclaration` this `agent` in this `workspace`, because the workspace's registry entry declares something invalid; " +
  "`workerAllotment` this task, because its own session reached the limit the board sets on `resource` for one session (not a provider's usage limit); " +
  "`ghVersion` every task that reads GitHub at pickup, because the board's gh is not the pinned version, and that question also closes by itself once a gh call succeeds; " +
  "`proxiedServer` an MCP server (`server`) granted to the agent that would run this task, because the board cannot reach it or it does not offer a tool granted on it, and that question also closes by itself once a later check passes. " +
  "A `workspace` or `workspaceContainment` entry can name a workspace other than the task's own: a workspace the board has not recorded a baseline for yet waits for those questions too. " +
  "A `mcp_server` entry names an MCP server (`server`) granted to the agent that would run this task. `not_configured` means this board has no URL for it, or lacks the secret the server is reached with; a human sets it up on the machine the board runs on. " +
  "`in_use` means the running task `task_id` holds it and it takes one task at a time; the entry goes away once that task stops running. " +
  "A `remote` entry means that the board gets no answer from the remote `repo`. `issue_read` means it keeps failing to read that repo's issues, and this task reads GitHub at pickup; while one repo cannot be read, tasks that read another wait too. The board tries the failed read again every minute, and the entry goes away once GitHub answers it. " +
  "`workspace_fetch` means it cannot fetch a workspace this task opens. The board checks that remote every minute and fetches again once it answers; when the remote answers but the fetch still fails, the next fetch is ten minutes later. The entry goes away once the board can fetch again. " +
  "`since` is the first failure, `cause` what the latest one said, and `question_id` names the question the board opens after ten minutes of failures, null before that. " +
  "A `root` entry with `reason` `pr_closed` or `landing_dropped` names a finished task above this one (`task_id`) whose branch this task returns to, and its pull request (`pr_number`, null when a human dropped that task before the board recorded one). `pr_closed` means the pull request was closed outside the board; " +
  "the entry goes away once that branch's content reaches the protected branch, or once the human answers the board's open question about the work left under that pull request: `continue in a new PR` lets this task run, and `drop this work` cancels it. " +
  "While that question is open the board also checks the pull request about every ten minutes, and the entry goes away once it sees a merge. `landing_dropped` means a human dropped that task: its work that has not landed will not be delivered, and any pull request was left as it was. Because this task appeared under it afterwards, the board asks the human again: `continue in a new PR` or `continue this work`, whichever that question offers, lets this task run, and `drop this work` cancels it. While that question is open the board checks the pull request in the same way. " +
  "The other two reasons are on a task that resolves a merge conflict with the protected branch. `overlap_landing` names a finished task that changes some of the same files and whose pull request the board merges by itself; " +
  "the entry goes away once that pull request is merged or leaves the auto-merge queue, or once that landing waits for something other than CI and the merge. `overlap_resolver` names (`task_id`) an earlier task that resolves a conflict over some of the same files; the entry goes away once that task ends. " +
  "An `undelivered` entry is finished work that has yet to reach the branch this task starts from. `reason` `below` means the work of a task below this one, and `dependency` the work of a dependency that is already met; " +
  "`task_id` names the task whose branch the board carries it from, and null means the protected branch. The board carries the work by itself and the entry goes away once it arrives, unless `question_id` names an open question: " +
  "the board then failed to carry it, and carries it again only after that question is answered. " +
  "An `issue` entry is an open issue that this task's own issue waits for, or one that comes down from the issue of a task above it " +
  "(`inherited_from` names that task and its issue); it goes away by itself once the issue closes. It names the issue's `repo` and `number` and the newest `task` the board holds for it: null means no task on the " +
  "board has that issue, and `cancelled` means that task will not close it. On a `done` task, `yet_to_land` true means the finished work has yet to land (`landing_state` is null, " +
  "`merge_question`, `auto_merge_queue`, or `withdrawn` when the merge moved outside the board). False means its landing is over while the issue is still open, so a human may have to close " +
  "the issue: `landing_state` says how the landing went, and null means the task had nothing to land or landed with its parent's work. An entry whose `reason` is `unreadable` only counts issues the board cannot read.";

const TASK_ACK_DESCRIPTION = "Returns the task's id, type, status, assignee and raw_assignee only; read the rest with get_task.";

function buildManagementMcpServer(deps: HumanSurfaceDeps): McpServer {
  const tierDescriptions = tierFieldDescriptions(deps.db);
  const memoryDoor = humanMemoryDoor(deps, "mcp");
  const settingsDoor = humanSettingsDoor(deps, "mcp");
  const server = wrapEveryVerb(
    new McpServer({ name: "tidepool-management", version: "0.0.0" }, { instructions: MANAGEMENT_MCP_INSTRUCTIONS }),
    { db: deps.db, clock: deps.clock, surface: "management" },
  );
  server.registerTool(
    "list_board",
    {
      description: withDefinitions(`List the current task board as \`tasks\`, in board order. ${nextDescription("list_board", "tasks")} ${TASK_ANNOTATIONS_DESCRIPTION}`, "settled", "objection", "premiseBreach", "interview", "boardCall", "attachedChild", "heldCheckout"),
      inputSchema: { next: z.string().optional() },
    },
    async (input) =>
      readBudgeted("list_board", input, (read) =>
        packItems(read, "tasks", readBoard(deps, { nonQuestion: { landing_state: { kind: "undecided", issue: 3817 }, landing_wait: { kind: "undecided", issue: 3817 } } })),
      ),
  );
  // ADR 0068 決定3: the envelope is this ADR's real fix — an agent reading the
  // queue here receives "why is it quiet" in the same one read, since MCP has
  // no banner channel to fill the gap.
  server.registerTool(
    "list_queue",
    {
      description:
        withDefinitions("List the execution queue and pickup state: `halts` (plus `teardown` while a session is being torn down, " +
        "`pendingReclaim` while a force-reclaimed container has not been observed empty, and " +
        "`lastPollFailure` while the last poll that got past the gates threw) say why pickup is waiting. The halt `registryRemoteWait` has no question to answer: the registry's remote has given no answer since `since`, `cause` is what the latest try said, " +
        "and pickup resumes by itself once the remote answers. `tasks` " +
        "lists the queue in board order. A task shows as skipped when a reason of its own keeps it from starting while others run, and `waiting_on` lists every such reason: a question to answer, " +
        "no provider and model to run on, an MCP server that is not set up or is in use, unreadable GitHub, a task above it or another task that lands first, finished work yet to arrive, or an open issue. " +
        "A task shows as held while an open question on another task, or a premise breach still to be judged, keeps it from starting; when that question asks to approve an issue's text or is about kept work, " +
        "`awaiting_issue_version` or `awaiting_kept_work` names it (`question_id`) and the task it is on (`task_id`), and a held task with neither field waits on something else. " +
        `${WAITING_ON_DESCRIPTION} ${nextDescription("list_queue", "tasks", "`halts`, `teardown`, `pendingReclaim` and `lastPollFailure` come")}`, "tier", "keptWork", "premiseBreach", "quarantine", "interview"),
      inputSchema: { next: z.string().optional() },
    },
    async (input) =>
      readBudgeted("list_queue", input, async (read) => {
        const { tasks, ...frame } = await readQueue(deps, { providerUsage: { kind: "undecided", issue: 3817 } });
        return packItems(read, "tasks", tasks, frame);
      }),
  );
  server.registerTool(
    "list_your_tasks",
    {
      description: withDefinitions(`List unsettled tasks assigned to the human as \`tasks\`, in board order. ${WAITING_ON_DESCRIPTION} These tasks have only \`issue\` entries, and a wait does not stop the human from starting the task. ${nextDescription("list_your_tasks", "tasks")}`, "tier", "settled", "quarantine", "interview"),
      inputSchema: { next: z.string().optional() },
    },
    async (input) => readBudgeted("list_your_tasks", input, async (read) => packItems(read, "tasks", await readYourTasks(deps))),
  );
  const getTaskResumesByKey = true;
  server.registerTool(
    "get_task",
    {
      description: withDefinitions(`Get a task and its event history, newest first (event id descending). ${nextDescription("get_task", "events", "The task itself comes", getTaskResumesByKey)} ` +
        "A completion_reported event is a completion the actor reported: its completion field is the completion record of a task log, and a task of a kind that writes no task log has the text in completion_report instead. The fact_recorded, finding_recorded and finding_answered events, and the decision_logged events that carry a decision field, are the facts, findings, answers to findings and decisions of a task log, written by the call that ended a worker's session, whether or not it completed the task, or by the human's completion. When a worker completes a review, completion_reported also carries review_outcome (nothing_to_repair, repaired or repair_not_completed), and repair_filed names the finding_recorded and finding_answered events the review passed to its repair task. A finding_answered event is a worker's answer to a finding it was given: answered is the event it was given, and answered_finding the finding that goes back to, with its id and text. task_completed only records " +
        `that the task became done — the board writes it alone when a human lets through a completion it stopped. \`items_to_answer\`, on an unsettled task assigned to the human that is not a question, lists the items that complete_task's answers can take, each with its question; it is null while the workspace's declaration in the registry is invalid or cannot be read. \`pr_body_form\`, on such a task when it is a root that lands through a pull request and its workspace declares one, is the form of complete_task's pr_body: \`text\`, or the \`skill\` in the workspace's repository to follow. ${WAITING_ON_DESCRIPTION} ` +
        TASK_ANNOTATIONS_DESCRIPTION, "tier", "settled", "objection", "premiseBreach", "quarantine", "interview", "attachedChild", "heldCheckout"),
      inputSchema: { task_id: z.string().optional(), next: z.string().optional() },
    },
    async (input) =>
      readBudgeted("get_task", input, async (read) => {
        if (read.args.task_id === undefined) throw new DomainError("pass task_id, or next from a previous get_task");
        const task = getTask(deps.db, read.args.task_id);
        if (!task) throw new DomainError("task not found");
        // The history is read with the row, before what the task waits for is read from GitHub
        const events = listEventsForHumans(deps.db, task.id).reverse();
        const envelope = await readTask(deps, task, {
          landing_state: { kind: "undecided", issue: 3817 },
          landing_wait: { kind: "undecided", issue: 3817 },
          yet_to_land: { kind: "undecided", issue: 3817 },
          human_stops: { kind: "undecided", issue: 3817 },
          placed_roots: { kind: "undecided", issue: 3817 },
          github_writes: { kind: "undecided", issue: 3817 },
          interview_room: { kind: "undecided", issue: 3817 },
          posed_head: { kind: "undecided", issue: 3817 },
        });
        return packItems(read, "events", events, envelope, { resumeByKey: getTaskResumesByKey });
      }),
  );
  server.registerTool(
    "read_decision_log",
    {
      description: withDefinitions(
        "Read the decision log as conversations, one per root task: the records of that task and of every task below it. Reading does not mark anything read. " +
        "Without root_task_id, lists the conversations as `conversations`. Those whose `state` is `landing_decision` come first (a question about merging or landing the work waits for a human's answer), then `ended` (nothing in it goes on), " +
        "then `in_progress` (everything else, such as reviews or repairs that go on after the root task is done, or work that is to land without a human's answer); within each, the one with the newest unread entry comes first. " +
        "`waiting_for_answer` says that some other question in it is open, `cancelled` that its root task was cancelled, and `conclusion` is what the root task's own completion concluded, null until it is completed. " +
        "`unread` counts what the human has not read yet: `entries` in all, and of those the workers' `decisions` and `findings`, and the decisions that carry a caution as `cautions`; a count of zero is left out. " +
        "With root_task_id, returns that conversation: the same fields; `origin`, the task in another conversation that placed this root in this workspace; `placed_roots`, the roots its tasks placed in other workspaces, each a conversation of its own; " +
        "`tasks`, the tasks its entries name by `task_id`; `sessions`, the worker sessions of its tasks in the order they started; and `entries`, oldest first. " +
        "A session has the `provider`, `model` and `effort` it ran on, when it `started_at`, the number of its `notes`, and `operations`, which holds the `count` of its tool calls other than those that wrote a note (only those before the record reached its size limit when `cut` is true) " +
        "or says in `missing` why the board has no list of them: `not_yet` until the session has ended and its record is read, `no_list`, or `unreadable`. A missing list does not mean that the worker did nothing. " +
        "An entry's `worker_spawned_event_id` is the `id` of the session that wrote it, and its `notes` are the notes it comes from, each with its text and its `number` within the session that wrote it. " +
        "`kind` says what an entry is. `fact`, `decision`, `finding`, `finding_answer` and `completion` are the records of a task log. A `finding_answer` is a worker's answer to a finding it was given, which `answered_finding` holds with its `id` and its text; it is not counted in `unread.findings`. On a completion, `passed_completion` says that it is the one that completed the task (false also while a human has yet to approve it), " +
        "`instruction_files_reverted_by_board` names the commit and the paths with which the board put instruction files back after it, " +
        "`commits` lists the titles of the commits the task had put on its branch by then (null when the board could not read them), and `allowlist_refusals` holds the allowlist refusals of the task's sessions, under `command` for shell commands, under `domain` for network destinations from the worker's own sandbox and under `board_sandbox`, by host name, for those from the board sandbox; " +
        "`unobserved` means that some session was not observed, and `cut` that too many were refused to record each. `line` is one line of text: a notice of the board, the reason a human gave for a split, a parent's choice to continue after a premise breach, or a decision of a task of a kind that writes no task log. " +
        "`premise_breach` and `memory_write` are one line too, and the completion of a task of such a kind has `line` in place of its fields. All of these except facts carry `objections`, every objection ever raised against the entry, each with its `id`; its `status` — `awaiting_hand_over` until the human hands the conversation's objections over to repair in the WebUI, or the board does so " + HAND_OVER_AFTER_TEXT + " after the last one, then `handed_to_repair`, or `no_repair` when no repair was filed for it; and `answers`, the ids of the records that answer it — and once one is judged `cause` and `evidence`; " +
        "`no_work_repair` means that an objection to it files no repair of the work. The other kinds are for reading only: `question` and `answer`; `landing`, whose `result` says how a landing went; `cancelled`; and `session_ended`, a session that ended before any call that ends it, with what ended it in `by`. " +
        "With session_id as well, returns that session: the same fields as in `sessions`, and `steps`, those notes and tool calls in the order they happened. A `note` is a short text the worker wrote while working, on a point still open or on what answered it; " +
        "one whose place among the tool calls is unknown stays next to the note before it. An `operation` is one tool call, with the arguments the board copies from it in `args` (null when it copies none) and whether it `failed`. " +
        nextDescription("read_decision_log", "conversations, entries or steps", "The other fields of a conversation or session come"),
        "objection", "premiseBreach", "allowlistRefusal", "boardSandbox"),
      inputSchema: {
        root_task_id: z.string().optional().describe("The `id` of a conversation in the list, which is its root task's id. Any other task in a conversation opens the same conversation."),
        session_id: z.int().optional().describe("The `id` of one of that conversation's `sessions`."),
        next: z.string().optional(),
      },
    },
    async (input) =>
      readBudgeted("read_decision_log", input, (read) => {
        const { root_task_id, session_id } = read.args;
        if (root_task_id === undefined && session_id !== undefined) throw new DomainError("pass root_task_id with session_id");
        if (root_task_id === undefined) return packItems(read, "conversations", listConversations(deps, { conclusion_text: { kind: "decided", adr: "0552 決定11" } }));
        if (session_id !== undefined) {
          const session = readConversationSession(deps, root_task_id, session_id);
          if (!session) throw new DomainError(noConversationSession(root_task_id, session_id));
          const { steps, ...envelope } = session;
          return packItems(read, "steps", steps, envelope, { keyOf: (step) => (step.kind === "note" ? `note ${step.id}` : `operation ${step.index}`) });
        }
        // what an agent reads is the records themselves, in English (ADR 0015)
        const conversation = readConversation(deps, root_task_id, { texts: { kind: "decided", adr: "0552 決定11" }, missing_texts: { kind: "decided", adr: "0552 決定11" } });
        if (!conversation) throw new DomainError(noConversation(root_task_id));
        const { entries, ...envelope } = conversation;
        return packItems(read, "entries", entries, envelope);
      }),
  );
  server.registerTool(
    "create_workspace",
    {
      // ADR 0082 決定1: this gate decides and registers in one call, so the
      // landing place has to be readable before (the description) and after
      // (the result) — the WebUI's "see it, then decide" has no MCP shape.
      description:
        "Create a workspace in the human-managed registry. clone / create land at <workspaces dir>/<name> — read list_workspaces first for that directory and whether it is configured or the default. register goes through, with warnings that do not block it. The result includes those warnings and, for working-tree concerns, where the clone entrance would have landed if available.",
      inputSchema: createWorkspaceSchema,
    },
    async (args) => {
      if (!deps.workspaceAdmin?.create) return toolError("workspace administration is not configured");
      const input = toCreateWorkspaceInput(args);
      try {
        return toolResult({ path: await deps.workspaceAdmin.create(input) });
      } catch (err) {
        // issue #383: 「人間の生きた dev checkout」の信号は、ここでは拒否にしない
        // (ADR 0082 決定1 — 1回の呼び出しで登録まで進む面に「見せてから決める」形は
        // 無い)。通したうえで、観測した信号と clone 入口の提案を結果に載せる。
        // ADR 0088 の形(拒んで WebUI へ案内)は採らない: この信号はエージェントの
        // 権限を広げず、拒めば今日 MCP から通っている dirty checkout の register を
        // 通らなくする = issue が「やらないこと」に挙げた自動拒否そのものになる。
        // スキーマに `confirm` は生やさず、ここで内部的に立てる — 確認をエージェントに
        // 肩代わりさせる経路は作らない。信号の**判定**は domain が唯一の正本(ADR 0027)
        // だが、**文面**はこの扉が自分で綴る: `err.message` は HTTP の扉宛てで
        // 「confirm: true で出し直せ」と言っており、ここの読み手にとっては既に済んだ
        // 操作の指示であり、かつ渡す手段の無い引数の名指しである。
        const refusal = registryDoorRefusalOf(err);
        if (refusal?.kind === "confirmationRequired" && refusal.confirmation.of === "checkoutInUse" && input.mode === "register") {
          const { reasons, cloneLanding, settingsWarning } = refusal.confirmation;
          try {
            const path = await deps.workspaceAdmin.create({ ...input, confirm: true });
            return toolResult({
              path,
              notice:
                `Registered as asked. Registration warnings (${reasons.join(", ")})` +
                (cloneLanding === null
                  ? ". Tell the human what was observed."
                  : `. The clone entrance would have given the board its own checkout at ${cloneLanding} instead — tell the human, who may prefer that.`) +
                (settingsWarning ? `\n${settingsWarning}` : ""),
            });
          } catch (retried) {
            return registryToolError(retried);
          }
        }
        return registryToolError(err);
      }
    },
  );
  server.registerTool(
    "list_workspaces",
    { description: "List workspaces in the human-managed registry." },
    async () => {
      if (!deps.workspaceAdmin?.list) return toolError("workspace administration is not configured");
      try {
        return toolResult(deps.workspaceAdmin.list());
      } catch (err) {
        return registryToolError(err);
      }
    },
  );
  server.registerTool(
    "update_workspace",
    {
      description: "Update a workspace in the human-managed registry.",
      inputSchema: z.object({
        name: requiredTextSchema,
        notes: z.string().optional(),
        protected: z.boolean().optional(),
        // ADR 0061 / 0072: both workspace allowlists are editable here too —
        // `[]` removes one. Non-empty is a dangerous value (ADR 0088): this
        // door has no `confirm`, so the domain gate always rejects it.
        review_allowed_commands: z.array(z.string()).optional(),
        allowed_domains: z.array(z.string()).optional(),
        // ADR 0559 決定3: true is a dangerous value and this door has no confirm (ADR 0088), so only `false` gets through
        web_fetch_any_site: z
          .boolean()
          .optional()
          .describe(
            "Whether Claude workers that may use the web can fetch a page on any site in this workspace, beyond its allowed domains. false turns it off; " +
              "true is refused here, because it needs a human's confirmation.",
          ),
        // ADR 0327 決定3: non-empty is a dangerous value and this door has no confirm (ADR 0088), so only `[]` gets through
        accepted_third_party_servers: z
          .array(z.string())
          .optional()
          .describe("The third-party MCP servers this workspace accepts, by name. An empty list removes them all; a non-empty list is refused here, because accepting a server needs a human's confirmation."),
        // ADR 0395 決定2: setting it is a dangerous value and this door has no confirm (ADR 0088), so only `""` (remove) gets through
        head_repo: z.string().optional().describe("The PR head repo (a fork of the workspace's repo) as owner/name; an empty string removes it."),
        // ADR 0395 決定4: adding a human merge path is safe, removing one needs confirmation in the WebUI.
        human_merge_paths: z.array(z.string()).optional(),
        // ADR 0448 決定2: adding an instruction path is safe, removing one needs confirmation in the WebUI.
        instruction_paths: z.array(z.string()).optional(),
        expected_instruction_paths: z
          .array(z.string())
          .optional()
          .describe("The instruction_paths you read before this edit; the update is refused if they changed since."),
        issue_state_labels: z
          .boolean()
          .optional()
          .describe(
            "Whether the board puts labels on this workspace's delegated GitHub issues that say who is working on them and when a human must act, and " +
              "changes them as the work goes on. Off unless set; false takes the board's labels off again. No effect without a declared repo. In a public " +
              "repo anyone can see the agents' names, when they are running, and how long the work has waited for a human. GitHub Actions workflows in the " +
              "repo that run on label events will be started.",
          ),
        items_to_answer: itemsToAnswerDeclarationSchema
          .nullable()
          .optional()
          .describe(
            "The items a work task in this workspace has to answer when it completes, in the order they are shown: `item` (its name: lower-case letters, digits and " +
              "underscores, unique) and `question` (what the worker is asked). null removes the declaration, so the board's default items apply.",
          ),
        pr_body: prBodyDeclarationSchema
          .nullable()
          .optional()
          .describe(
            "The form of the PR bodies in this workspace, written by the root task that lands: exactly one of `skill` (the name of a skill in the workspace's " +
              "repository, whose text the root is given) or `text` (the instructions themselves). null removes the declaration, so the board renders the PR " +
              "body from the task log.",
          ),
      }),
    },
    async (input) => {
      if (!deps.workspaceAdmin?.update) return toolError("workspace administration is not configured");
      try {
        await deps.workspaceAdmin.update(input);
        return toolResult({});
      } catch (err) {
        return registryToolError(err);
      }
    },
  );
  server.registerTool(
    "publish_workspace",
    {
      // ADR 0066 決定2: the board creates nothing on GitHub — the destination
      // repository is one a human prepared and installed the App on.
      description:
        "Give a purely-local workspace a remote source of truth: push its protected branch to an empty repository the human prepared, then record it on the registry entry. Task branches are not pushed; setting a head repo (a fork) on the workspace afterwards sends them there.",
      inputSchema: z.object({
        name: requiredTextSchema,
        repo: requiredTextSchema,
      }),
    },
    async (input) => {
      if (!deps.workspaceAdmin?.publish) return toolError("workspace administration is not configured");
      try {
        return toolResult({ message: await deps.workspaceAdmin.publish(input) });
      } catch (err) {
        return registryToolError(err);
      }
    },
  );
  server.registerTool(
    "open_workbench",
    {
      // spec #3273 group A: 名前だけでは task に効くように読めるので、何のためかを言う
      description:
        "For the protected branch of a purely-local workspace: open a workbench (a checkout the board makes for you) where you commit on the protected branch yourself — human-only paths included — and raise an intake question whose `take in` answer writes your tip to the protected branch. A second call opens nothing new. Refused for a remote-backed workspace, whose protected branch is changed on origin.",
      inputSchema: z.object({ name: requiredTextSchema }),
    },
    async (input) => {
      if (!deps.workspaceAdmin?.openWorkbench) return toolError("workspace administration is not configured");
      try {
        return toolResult({ message: await deps.workspaceAdmin.openWorkbench(input, "mcp") });
      } catch (err) {
        if (err instanceof DomainError) return toolError(err.message);
        return registryToolError(err);
      }
    },
  );
  server.registerTool(
    "create_agent",
    {
      description: "Create an agent in the human-managed registry.",
      inputSchema: agentFieldsSchema.extend({ name: requiredTextSchema }),
    },
    async ({ system_prompt, inject_skills, unlock_skills, instruction_maintainer, ...input }) => {
      if (!deps.agentAdmin?.create) return toolError("agent administration is not configured");
      try {
        await deps.agentAdmin.create({ ...input, systemPrompt: system_prompt, injectSkills: inject_skills, unlockSkills: unlock_skills, instructionMaintainer: instruction_maintainer });
        // 静かな shadow は作らない(ADR 0117 決定2) —— WebUI の 201 と同じ通知を
        // この扉にも置く。真のときだけ載せる
        return toolResult(isBuiltInAgentName(input.name) ? { shadows_built_in: true } : {});
      } catch (err) {
        return registryToolError(err);
      }
    },
  );
  server.registerTool(
    "list_agents",
    {
      description: withDefinitions(
        "List agents and available authority profiles in the human-managed registry. Each agent's tier is its default tier on the board " +
        "(absent: it runs on the board's default tier); orphan_tiers are default tiers the board still holds for names no longer in the registry, " +
        "removable with change_execution_settings (`agent_tier` with tier null).",
        "tier",
        "authority",
      ),
    },
    async () => {
      if (!deps.agentAdmin?.list) return toolError("agent administration is not configured");
      try {
        const { agents, orphanTiers } = withAgentTiers(deps.db, deps.agentAdmin.list());
        return toolResult({
          agents,
          orphan_tiers: orphanTiers,
          authority_profiles: deps.agentAdmin.authorityProfiles?.() ?? [],
        });
      } catch (err) {
        return registryToolError(err);
      }
    },
  );
  server.registerTool(
    "update_agent",
    {
      description: "Update an agent in the human-managed registry.",
      inputSchema: agentFieldsSchema.extend({ name: requiredTextSchema }),
    },
    async ({ system_prompt, inject_skills, unlock_skills, instruction_maintainer, ...input }) => {
      if (!deps.agentAdmin?.update) return toolError("agent administration is not configured");
      try {
        await deps.agentAdmin.update({ ...input, systemPrompt: system_prompt, injectSkills: inject_skills, unlockSkills: unlock_skills, instructionMaintainer: instruction_maintainer });
        return toolResult({});
      } catch (err) {
        return registryToolError(err);
      }
    },
  );
  server.registerTool(
    "create_profile",
    {
      description: withDefinitions("Create an authority profile in the human-managed registry.", "authority"),
      inputSchema: authorityProfileSchema.extend({ name: requiredTextSchema }),
    },
    async (input) => {
      if (!deps.profileAdmin?.create) return toolError("profile administration is not configured");
      try {
        await deps.profileAdmin.create(input);
        return toolResult({});
      } catch (err) {
        return registryToolError(err);
      }
    },
  );
  server.registerTool(
    "list_profiles",
    { description: withDefinitions("List authority profiles in the human-managed registry.", "authority") },
    async () => {
      if (!deps.profileAdmin?.list) return toolError("profile administration is not configured");
      try {
        return toolResult({ profiles: deps.profileAdmin.list() });
      } catch (err) {
        return registryToolError(err);
      }
    },
  );
  server.registerTool(
    "update_profile",
    {
      description: withDefinitions("Update an authority profile in the human-managed registry. Fields omitted from the request are left unchanged.", "authority"),
      // 部分パッチ(issue #266 / ADR 0086)— create 扉は全フィールド必須のまま
      inputSchema: authorityProfileSchema.partial().extend({ name: requiredTextSchema }),
    },
    async (input) => {
      if (!deps.profileAdmin?.update) return toolError("profile administration is not configured");
      try {
        await deps.profileAdmin.update(input);
        return toolResult({});
      } catch (err) {
        return registryToolError(err);
      }
    },
  );
  // ADR 0110 決定5 / issue #545: the execution settings are the one settings
  // surface the Management MCP carries — "keep Claude for me this week, prefer
  // Codex" is a Provider-rank write the human's session makes in their name.
  server.registerTool(
    "read_execution_settings",
    {
      description: withDefinitions(
        "Read the board's execution settings: the model table (rows of provider, model, tier, effort, price_in / price_out in USD per MTok, " +
        "and quarantine_question_id — the id of the open question that keeps the row out of pickup and Board calls, or null), " +
        "the Provider rank, the default priorities (quality / cost) — `priority` for work tasks that request none and `reviewPriority` for every review task — whether the learner is promoted, " +
        "the default tier (tasks requesting no tier whose agent has no default tier, and the board's drafts run on it), " +
        "the judgement tier — the board's own judgement tier, shared by its retrospective Board calls (allocation review, attribution, Behavior candidate drafting) and its periodic meta-reviews — " +
        "the board's tiers in order (lowest first), each with its one-line description, " +
        "and agentTiers — each agent's default tier, including names no longer in the registry.",
        "tier",
        "behavior",
        "learner", "metaReview", "boardCall", "attribution", "quarantine"),
    },
    async () => toolResult(readExecutionSettingsWithQuarantine(deps.db)),
  );
  server.registerTool(
    "change_execution_settings",
    {
      description: withDefinitions("Apply one change to the board's execution settings as the human: add a table row (`row`; a model has at most one row per tier and one per effort; " +
        "`seed: { comment }` starts the added row as observed in its tier, so the learner may move to it before any production session, weighed as one accepted session; " +
        "the comment records why, and edits refuse it), edit one (`row` with `key`, " +
        "the provider + model + effort of the row to replace), delete one (`delete_row`, named by provider + model + effort — deleting " +
        "every row of a provider × tier just excludes that provider for tasks of that tier), " +
        "insert a tier (`insert_tier`: name — a lowercase letter, then a-z / 0-9 / - / _ — a one-line description, and position, an index into the tier list, 0 = lowest), " +
        "edit one (`edit_tier`, named by name: a new description and/or position), rename one (`rename_tier`: name, and to — the new name, checked like insert_tier's), " +
        "delete one (`delete_tier`; refused with the reasons while the tier has table rows, " +
        "is the default or judgement tier, an unsettled task requests it, or it is an agent's default tier, including the default tier of an agent no longer in the registry), " +
        "set or unset an agent's default tier (`agent_tier`: agent, and tier — a tier name from the board's list, or null to unset it so the agent runs on the board's default tier; " +
        "setting it is refused unless the agent is a non-built-in agent of the registry and the registry can be read; unsetting works for an agent no longer in the registry), " +
        "or set `provider_rank` (every provider exactly once, first = preferred), the default `priority` (quality / cost, for work tasks that request none), `review_priority` (quality / cost, how every review task orders its models), `default_tier` " +
        "(a tier name from the board's list — the tier of tasks that request none and whose agent has no default tier, and of the board's drafts), or `judgement_tier` " +
        "(a tier name from the board's list — the tier the board's own judgement runs on: retrospective Board calls resolve on its anthropic row, and periodic meta-reviews request it), " +
        "or demote the learner (`learner_promoted: false` — promotion only comes from approving a routing meta-review's proposal). " +
        "Takes effect at the next pickup or Board call.", "tier", "settled", "learner", "metaReview", "boardCall", "builtInAgent"),
      inputSchema: { change: executionSettingsChangeSchema },
    },
    async ({ change }) => domainResult(() => settingsDoor.changeExecutionSettings(change)),
  );
  server.registerTool(
    "read_memory_settings",
    {
      description:
        "Read the board's memory settings: injection_token_cap, the token cap on the memory section injected into a worker at spawn.",
    },
    async () => toolResult(readMemorySettings(deps.db)),
  );
  server.registerTool(
    "change_memory_settings",
    {
      description: `Change the board's memory settings as the human. injection_token_cap: a positive integer, counted with ${TOKENIZER.id}, takes effect at the next spawn.`,
      inputSchema: memorySettingsChangeSchema.shape,
    },
    async (change) => {
      changeMemorySettings(deps.db, change, "mcp", deps.clock.now());
      return toolResult(readMemorySettings(deps.db));
    },
  );
  server.registerTool(
    "read_meta_review_settings",
    {
      description:
        withDefinitions("Read the board's periodic meta-review settings: period_days, the minimum number of days between two periodic meta-reviews of the same subject (memory or routing).", "metaReview"),
    },
    async () => toolResult(readMetaReviewSettings(deps.db)),
  );
  server.registerTool(
    "change_meta_review_settings",
    {
      description:
        withDefinitions("Change the board's periodic meta-review settings as the human. period_days: a positive integer, the minimum days between periodic meta-reviews of the same subject (memory or routing).", "metaReview"),
      inputSchema: metaReviewSettingsChangeSchema.shape,
    },
    async (change) => {
      changeMetaReviewSettings(deps.db, change, "mcp", deps.clock.now());
      return toolResult(readMetaReviewSettings(deps.db));
    },
  );
  server.registerTool(
    "read_meta_review_status",
    {
      description:
        withDefinitions("Read, per subject (memory and routing), where its meta-reviews stand. The period only registers a subject's meta-reviews after its first " +
        "meta-review, which the human starts with start_first_meta_review once the material looks enough to judge from. Before that: material, the " +
        "number of the subject's events since the board started that open a review, and first_material_at. After it: last_registered_at, next_earliest_at " +
        "(when the period can register the next one), and material_since, the number of events since the last registration that open the next one.", "metaReview"),
    },
    async () => toolResult(readMetaReviewStatus(deps.db)),
  );
  server.registerTool(
    "start_first_meta_review",
    {
      description: withDefinitions("Start the first meta-review of a subject (memory or routing) as the human; from then on the period registers the next ones. " +
        "Refused when a meta-review of the subject was ever registered (cancelled ones included), when the subject has no material, or while an " +
        "unsettled task or proposal question of the subject is open. Returns the id of the registered meta-review.", "settled", "metaReview"),
      inputSchema: firstMetaReviewSchema.shape,
    },
    async (input) => domainResult(() => settingsDoor.startFirstMetaReview(input)),
  );
  // spec #586 F / issue #593: the human's memory surface. No approve verb (ADR 0152):
  // wording the human writes here is approved on write, and AI-drafted wording is approved
  // only through a proposal question. Domain errors come back as tool errors (domainResult).
  const writtenAs =
    "Written as the human, approved at once. The original_* fields, when given, are the human's own wording that the English was " +
    `made from, translated or cleaned up, and need original_language: the language the human wrote it in (${ORIGINAL_LANGUAGES}). ` +
    "workspace null = the whole board.";
  const supersedesEffect =
    "supersedes optionally lists approved entries the new one replaces: each is invalidated as superseded by it in the same step " +
    "(candidates are refused; Behavior and Exemplar entries replace each other, Knowledge and Definitions only their own kind).";
  server.registerTool(
    "list_memory_entries",
    {
      description:
        "List the board's memory entries, including candidates, invalidated ones (with invalidation_reason and successor_id) and the ids each entry replaced (replaced_ids). " +
        "workspace matches exactly; board_wide lists only board-wide entries; " +
        "state invalidated lists invalidated entries, approved / candidate the rest. On a board with a registry each entry carries orphaned: " +
        "\"addressee\", \"scope\" or \"both\" when its addressee agent or scope workspace is no longer registered, null otherwise. " +
        "path lists only the entries at that branch or under it (path/…). Entries come as `entries`, oldest first (id ascending). " +
        `${nextDescription("list_memory_entries", "entries")} \`next\` keeps the filters of the first call: pass it alone.`,
      inputSchema: memoryListFilterSchema.extend({ board_wide: z.boolean().optional(), next: z.string().optional() }).shape,
    },
    async (input) =>
      readBudgeted("list_memory_entries", input, (read) => {
        const { workspace, board_wide, ...filter } = read.args;
        return packItems(read, "entries", listMemoryEntriesForHuman(deps, { ...filter, scope: board_wide ? null : workspace }));
      }),
  );
  server.registerTool(
    "list_memory_branches",
    {
      description:
        withDefinitions(`${MEMORY_BRANCHES_DESCRIPTION} Each Definition carries the human's original wording (original) when it has one. ` +
        nextDescription("list_memory_branches", "branches"), "definition"),
      inputSchema: { next: z.string().optional() },
    },
    // 枝の行は id を持たない —— 続きの境目は path(木の中で1行1つ)
    async (input) => readBudgeted("list_memory_branches", input, (read) => packItems(read, "branches", listMemoryBranches(deps.db), {}, { keyOf: (row) => row.path })),
  );
  server.registerTool(
    "record_knowledge",
    {
      description: withDefinitions(`Record a Knowledge entry: what you know, filed under path (a "/"-separated hierarchy such as build/tests). title and text are the ` +
        `English canonical wording; original_title and original_text go together (both or neither). ${supersedesEffect} ${writtenAs}`, "behavior", "exemplar", "knowledge", "definition"),
      inputSchema: humanKnowledgeSchema.shape,
    },
    async (input) => domainResult(() => memoryDoor.recordKnowledge(requireOriginalLanguage(input))),
  );
  server.registerTool(
    "define_memory_branch",
    {
      description: withDefinitions("Define a memory branch: one line at the branch's path declaring what is filed under it. A branch has one definition per " +
        "workspace: to revise it, include the current one in supersedes. supersedes lists definitions at this path only; a " +
        "definition at another path is refused. To rename a branch or merge two, use move_memory_branch. A workspace definition is " +
        "refused at a path that holds whole-board entries at or under it, and a whole-board entry at or under a path a workspace " +
        "defines: to clear the way, write a whole-board definition at that path with the workspace definitions in supersedes. text is the English " +
        "canonical line; original_text is optional. " +
        `${supersedesEffect} ${writtenAs}`, "behavior", "exemplar", "knowledge", "definition"),
      inputSchema: humanDefinitionSchema.shape,
    },
    async (input) => domainResult(() => memoryDoor.defineBranch(requireOriginalLanguage(input))),
  );
  server.registerTool(
    "record_behavior",
    {
      description: withDefinitions("Record a Behavior entry: how agents should act, injected into the workers of addressee (an agent name, or null for every agent). " +
        "To edit an approved behavior, pass [its id] as supersedes. source_event_id optionally cites the episode the rule comes from: the id of " +
        `${CITABLE_EPISODE}; ` + "without it the entry keeps the cited source the superseded entries share (one " +
        "superseded entry always shares its own), and cites none otherwise. title and text are the English canonical wording; " +
        `original_title and original_text go together (both or neither). ${supersedesEffect} ${writtenAs}`, "objection", "behavior", "exemplar", "knowledge", "definition"),
      inputSchema: humanBehaviorSchema.shape,
    },
    async (input) => domainResult(() => memoryDoor.recordBehavior(requireOriginalLanguage(input))),
  );
  server.registerTool(
    "preview_case",
    {
      description: withDefinitions("Render the case an exemplar can cite: event_id is the id of " + `${CITABLE_EPISODE}. ` +
        "An entry renders its own text (the decision field, whatever its kind), the steering of its objections, and task_log, the records its " +
        "session wrote, one text each; a worker_spawned event renders that session's task_log alone. An " +
        "objection_attributed event (the source an exemplar candidate may carry) renders the entry objected to with only that attribution's steering. " +
        `steering and task_log come in event order. ${nextDescription("preview_case", "steering lines, or a session's task_log records,", "The rest of the case comes")}`, "objection", "exemplar", "attribution"),
      inputSchema: { event_id: z.number().int().positive().optional(), next: z.string().optional() },
    },
    async (input) =>
      readBudgeted("preview_case", input, (read) => {
        if (read.args.event_id === undefined) throw new DomainError("pass event_id, or next from a previous preview_case");
        // item は steering か、session の case の task_log の文(文字列で id を持たない)。続きの鍵はその行の event id —— 列の位置だと先頭の範囲の
        // digest が変化を表さない(ADR 0195 追記 #1399)
        const { rendered, lineIds } = previewCaseWithLineIds(deps.db, read.args.event_id);
        const keyOf = (_: string, i: number) => lineIds[i]!;
        if (rendered.decision === undefined) {
          const { task_log, ...envelope } = rendered;
          return packItems(read, "task_log", task_log, envelope, { keyOf });
        }
        const { steering, ...envelope } = rendered;
        return packItems(read, "steering", steering, envelope, { keyOf });
      }),
  );
  server.registerTool(
    "record_exemplar",
    {
      description: withDefinitions("Record an Exemplar entry: a concrete case agents should learn from, injected into the workers of addressee (an agent name, or null " +
        "for every agent). source_event_id is the case: the id of " + `${CITABLE_EPISODE} (see preview_case); it may be ` +
        `omitted only with supersedes whose entries share one source, which the exemplar then keeps. ${supersedesEffect} annotations is a ` +
        "non-empty list; each has a polarity (imitate or avoid), an English text, an optional original (the human's own wording that the " +
        `English was made from, translated or cleaned up) with its original_language (${ORIGINAL_LANGUAGES}: the language the human wrote it in), and an ` +
        `anchor: "whole" or { field, quote } where quote is a verbatim substring of that field (one of ${ANCHOR_FIELDS.join(", ")}) ` +
        "of the rendered case. title is the English one-line label. Written as the human, approved at once. workspace null = the whole board.", "objection", "behavior", "exemplar", "knowledge", "definition"),
      inputSchema: humanExemplarSchema.shape,
    },
    async (input) => domainResult(() => memoryDoor.recordExemplar(requireOriginalLanguage(input))),
  );
  server.registerTool(
    "fold_memory_entries",
    {
      description: withDefinitions("Fold the entries in replaces into successor_id, an existing approved, non-invalidated entry: each is invalidated as superseded " +
        "by it and nothing new is written. Behavior and Exemplar entries fold into each other; Knowledge only into Knowledge and " +
        "a Definition only into the Definition at the same path in another workspace (merge branches at different paths with " +
        "move_memory_branch). replaces may hold candidates as well as approved entries: a candidate an approved entry " +
        "already covers retires pointing at it. To replace entries with one you write now, pass them as supersedes on the write.", "behavior", "exemplar", "knowledge", "definition"),
      inputSchema: memoryFoldSchema.shape,
    },
    async (input) => domainResult(() => memoryDoor.fold(input)),
  );
  server.registerTool(
    "invalidate_memory_entry",
    {
      description:
        "Invalidate a memory entry with no successor, so it is no longer injected or pulled (nothing is deleted). reason is " +
        "capability (it was wrong), or environment / requirement_change (it went stale). To replace entries, pass them as " +
        "supersedes when you write the new one, or fold them into an existing entry with fold_memory_entries. To change where " +
        "an entry is filed, use move_memory_entry or move_memory_branch.",
      // strict な object ごと渡す —— .shape だと迷い込んだ successor_id が黙って捨てられる
      inputSchema: invalidationSchema.extend({ entry_id: z.number().int().positive() }),
    },
    async (input) => domainResult(() => memoryDoor.invalidate(input)),
  );
  const moveEffect =
    "The board copies the body — title, text, originals, addressee, annotations, source, author, state and approval — to the new place " +
    "and invalidates the old entry as path_moved; you are recorded as the one who moved it. A candidate stays a candidate. " +
    "A Definition's path changes only with move_memory_branch, which carries the entries under it; move_memory_entry changes only its workspace.";
  server.registerTool(
    "move_memory_entry",
    {
      description:
        withDefinitions("Move one live memory entry (any kind, approved or candidate) to another workspace and path. workspace null = the whole board. " +
        "A Definition cannot move onto a path that already has a live Definition in that workspace: fold it into that one with " +
        `fold_memory_entries instead. ${moveEffect}`, "definition"),
      inputSchema: memoryMoveSchema.extend({ entry_id: z.number().int().positive() }).shape,
    },
    async (input) => domainResult(() => memoryDoor.move(input)),
  );
  server.registerTool(
    "move_memory_branch",
    {
      description:
        withDefinitions("Move a whole branch: every live entry in workspace (null = the whole board) whose path is path or under path/ moves to " +
        "to_workspace, with path's prefix replaced by to_path, in one step. Invalidated entries stay where they are. " +
        "Entries written under an earlier registration of a workspace that is registered now stay behind unless record names them: " +
        "{ repo } or { commit }, the declared_repo or (when that is null) the full declared_commit that list_memory_entries shows. " +
        "With record, only entries carrying it move, and they take to_workspace's current declaration as their record, so such a " +
        "branch can move to the same workspace and path. A record of workspace's current registration is refused. Moving a " +
        "whole-board branch to another whole-board path also carries every workspace's entries under path, each staying in its " +
        "workspace. When a moved Definition would land on a path already defined in its workspace, the move is refused and names " +
        "every such pair; pass merge: true to fold each of them into the Definition already there (the destination's wording " +
        "stays) and move the rest. merge: true is refused when no such pair exists. Returns moved and folded (how many entries " +
        "were moved and how many Definitions were folded) with to_workspace and to_path; read the moved entries with " +
        `list_memory_entries. ${moveEffect}`, "definition"),
      inputSchema: memoryBranchMoveSchema.shape,
    },
    async (input) =>
      domainResult(() => {
        const { moved, folded } = memoryDoor.moveBranch(input);
        return { moved: moved.length, folded: folded.length, to_workspace: input.to_workspace, to_path: input.to_path };
      }),
  );
  server.registerTool(
    "restore_memory_entry",
    {
      description:
        withDefinitions("Restore an invalidated memory entry (any kind): the board copies its body — title, text, originals, addressee, annotations, " +
        "source, author and state — into a new entry at the same workspace and path; the old entry stays invalidated and you are recorded " +
        "as the one who restored it. An approved copy gets a new version. Refused for an entry invalidated as path_moved (move its copy " +
        "back, or restore the copy), while its successor — followed through any moves — is still live (invalidate that first), and for " +
        "a Definition whose branch already has a live Definition in that workspace.", "definition"),
      inputSchema: { entry_id: z.number().int().positive() },
    },
    async (input) => domainResult(() => memoryDoor.restore(input)),
  );
  server.registerTool(
    "list_halted_refires",
    {
      description: withDefinitions("List the retrospective Board calls the board stopped refiring after 3 failed calls since the last retry: allocation reviews " +
        "(refire allocation, target = the review's task_completed event id), Behavior drafts (refire draft, target = the attribution event id — an objection's or a stop's), " +
        "second-round attributions (refire second_round, target = the id of the first objection event of the bundle — the objections " +
        "raised against the entry in one sitting of the log) and stop attributions (refire stop_attribution, target = the human stop event id). " +
        "An allocation row shows the review and the reviewed task; a second-round row and a draft from an objection show " +
        "the objected entry, its task, cause (the latest bundle's judgment; null = unattributed) and round; a stop attribution row shows " +
        "the stopped task and the stop reason, and a draft from a stop shows the stop reason, its task and the stop attribution's cause and round. Every row shows the last failure's " +
        "reason and time. Rows come as `halted`: draft and second-round rows first, in the order of the objections they answer, " +
        `then allocation reviews in the order the reviews completed, then stop attributions and drafts from them in the order of the stops. ${nextDescription("list_halted_refires", "rows")}`, "objection", "behavior", "boardCall", "attribution"),
      inputSchema: { next: z.string().optional() },
    },
    // 行は id を持たない —— 続きの境目は refire と target の鍵(Retry / Dismiss が行を指すのと同じ)
    async (input) =>
      readBudgeted("list_halted_refires", input, (read) =>
        packItems(read, "halted", listHaltedRefires(deps.db), {}, { keyOf: (row) => `${row.refire}:${row.target}` }),
      ),
  );
  server.registerTool(
    "retry_halted_refire",
    {
      description: withDefinitions("Retry a halted refire (allocation review, Behavior draft, second-round attribution or stop attribution): the board fires it again at the next " +
        "pickup poll, up to 3 more failed calls. " +
        "Key it as list_halted_refires does (second_round: target = the bundle's first objection event id). Refused for anything not currently in list_halted_refires.", "objection", "behavior", "attribution"),
      inputSchema: refireKeySchema.shape,
    },
    async (key) => domainResult(() => ({ event_id: markHaltedRefire(deps.db, "refire_retried", key, "mcp", deps.clock.now()) })),
  );
  server.registerTool(
    "dismiss_halted_refire",
    {
      description: withDefinitions("Dismiss a halted refire: it leaves the list and the board never fires it again (nothing to learn, you wrote the behavior yourself, " +
        "or the episode is not worth an allocation review). " +
        "Key it as list_halted_refires does (second_round: target = the bundle's first objection event id). Refused for anything not currently in list_halted_refires.", "objection", "behavior"),
      inputSchema: refireKeySchema.shape,
    },
    async (key) => domainResult(() => ({ event_id: markHaltedRefire(deps.db, "refire_dismissed", key, "mcp", deps.clock.now()) })),
  );
  server.registerTool(
    "rebuild_memory_index",
    { description: "Rebuild the memory entry table and its search index by replaying the board's memory events." },
    async () => toolResult({ event_id: rebuildMemoryIndex(deps.db, HUMAN_ACTOR_ID, "mcp", deps.clock.now()) }),
  );
  server.registerTool(
    "cancel_task",
    {
      description: withDefinitions(`Cancel a task and its unsettled descendants. The task must be human-authored, a board-registered root other than a question, a conflict resolver, or a task stranded under a root whose PR was closed outside the board or that a human dropped. A running task refuses with its id; after the human explicitly approves stopping it, call again with that id as stop_approval. A running conflict resolver under the task needs no approval: the board stops it and cancels it with the task. ${TASK_ACK_DESCRIPTION} The ack also carries \`discarded\`: the done work (\`id\`, \`title\`) whose artifact on its task branch this cancel discarded — relay it to the human.`, "settled", "conflictResolver"),
      inputSchema: { task_id: z.string(), reason: requiredTextSchema.optional(), stop_approval: requiredTextSchema.optional() },
    },
    async ({ task_id, reason, stop_approval }) => {
      const result = await cancelThroughHumanDoor(
        deps,
        task_id,
        reason,
        () => deps.clock.now(),
        "mcp",
        stop_approval,
      );
      return result.ok ? toolResult({ ...taskAck(result.value.task), discarded: result.value.discarded }) : toolError(result.failure.error);
    },
  );
  server.registerTool(
    "move_task",
    {
      description: withDefinitions(
        "Move a task in the board order, which list_queue follows. Its unsettled descendants move with it and keep their order among themselves; when `after` is one of its own descendants, only the task itself moves. " +
        "A move only reorders, except when it is a move to the top and the first task that could start now is the same before and after it, and is the moved task or one of its descendants: " +
        "then the board is also asked to start a task right away. " +
        `${TASK_ACK_DESCRIPTION} The ack also carries \`poll_fired\`: true means the board was asked to start a task, not that one started; list_queue says why none did.`, "settled"),
      inputSchema: {
        task_id: z.string(),
        after: z.string().nullable().describe("The id of the task to place it right after, or null for the top of the board."),
      },
    },
    async ({ task_id, after }) =>
      domainResult(() => {
        const { task, poll_fired } = moveThroughHumanDoor(deps, task_id, after, "mcp");
        return { ...taskAck(task), poll_fired };
      }),
  );
  server.registerTool(
    "stop_task",
    {
      description: `Stop the running task's worker session at the human's request. Leaves a failure question for retry or abandon; the reason is optional. ${TASK_ACK_DESCRIPTION}`,
      inputSchema: { task_id: z.string(), reason: requiredTextSchema.optional() },
    },
    async ({ task_id, reason }) => {
      const result = stopThroughHumanDoor(deps, task_id, reason, () => deps.clock.now(), "mcp");
      return result.ok ? toolResult(taskAck(result.value)) : toolError(result.failure.error);
    },
  );
  server.registerTool(
    "retry_interview",
    {
      description: withDefinitions("Retry a posed, unsettled Interview root: cancel it as cancel_task does (its unsettled examinees and their questions too), then register " +
        "a new Interview with the same targets (minus those dropped as not measured), title, hypothesis, measured work, evidence tasks, tier, review tier, workspace and assignee, " +
        `whose root sees the old root, its probe and rubric, and your comment. The task returned is the new root. ${TASK_ACK_DESCRIPTION}`, "tier", "settled", "interview"),
      inputSchema: { task_id: z.string(), comment: requiredTextSchema.optional() },
    },
    async ({ task_id, comment }) => {
      const result = retryInterviewThroughHumanDoor(deps, task_id, comment, () => deps.clock.now(), "mcp");
      return result.ok ? toolResult(taskAck(result.value)) : toolError(result.failure.error);
    },
  );
  server.registerTool(
    "edit_task",
    {
      description: withDefinitions("Edit the unconsumed fields of a human-authored task.", "reviewFlag", "riskFlag", "ciRepair"),
      inputSchema: {
        task_id: z.string(),
        title: z.string().optional(),
        purpose: z.string().optional(),
        completion_criteria: z.string().optional(),
        assignee: z.string().optional(),
        workspace: z.string().optional()
          .describe("Roots only: a task with a parent takes no workspace (refused) — a child always runs in its parent's workspace."),
        risk_flag: z.boolean().optional(),
        review_flag: z.boolean().optional().describe(`${REVIEW_FLAG_ONLY_ON_WORK_CHILDREN}\n${JUDGED_AFTER_THE_EDIT}`),
        leave_ci_red: z.boolean().optional().describe(
          `${LEAVE_CI_RED} Setting it stops the repair, rerun or wait in progress. An edit of this field alone is accepted on any work root that ` +
            "is not cancelled, including a completed one with an open pull request.",
        ),
        review_by: z.array(requiredTextSchema).optional()
          .describe(`${REVIEWER_NAMES} ${ONLY_WHERE_COMPLETION_REVIEW_FIRES}\n${JUDGED_AFTER_THE_EDIT}`),
      },
    },
    async ({ task_id, ...input }) => {
      const result = editThroughHumanDoor(
        deps,
        task_id,
        input,
        () => deps.clock.now(),
        "mcp",
      );
      return result.ok ? toolResult(result.value) : toolError(result.failure.error);
    },
  );
  server.registerTool(
    "decompose_task",
    {
      description: withDefinitions("Split a human task into child tasks in one recorded decision. Children run in the parent's workspace; " +
        "to place work in another workspace, use place_task. Children fork from the parent's task branch; " +
        "`warning` says when the parent's workbench holds commits not taken in yet (take_in_work).", "tier", "reviewFlag", "riskFlag"),
      inputSchema: {
        task_id: z.string(),
        reason: z.string(),
        // ADR 0384 決定1: 子は workspace を入力に持たない。未知の key は黙って落とさず拒む(spec #3415)
        children: z.array(
          z.strictObject({
            title: z.string(),
            purpose: z.string(),
            completion_criteria: z.string(),
            risk_flag: z.boolean().optional(),
            assignee: z.string().optional(),
            review_flag: z.boolean().optional().describe("Refused on a child assigned to human, whose completion raises no review."),
            tier: z.string().optional().describe(tierDescriptions.tier),
            review_by: z.array(requiredTextSchema).optional().describe(ONLY_WHERE_REVIEW_FIRES),
            review_tier: z.string().optional().describe(`${tierDescriptions.review_tier}\n${ONLY_WHERE_REVIEW_FIRES}`),
            priority: z.string().optional().describe(PRIORITY_FIELD_DESCRIPTION),
          }),
        ),
      },
    },
    async ({ task_id, reason, children: childSpecs }) => {
      const result = decomposeThroughHumanDoor(
        deps,
        task_id,
        { reason, children: childSpecs },
        () => deps.clock.now(),
        "mcp",
      );
      return result.ok
        ? toolResult({ child_ids: result.value.children.map((child) => child.id), parent_status: "blocked", ...(result.value.warning !== undefined && { warning: result.value.warning }) })
        : toolError(result.failure.error);
    },
  );
  server.registerTool(
    "place_task",
    {
      description: withDefinitions("Place work in another workspace from a human task: registers a root in the named workspace that keeps task_id as its " +
        "origin, with the reason recorded as a decision on task_id. The root forks from its own workspace's protected branch " +
        "and lands there; its worker reads task_id's text and history.", "tier"),
      inputSchema: {
        task_id: z.string(),
        reason: z.string(),
        title: z.string(),
        purpose: z.string(),
        completion_criteria: z.string(),
        workspace: z.string(),
        risk_flag: z.boolean().optional(),
        assignee: z.string().optional(),
        tier: z.string().optional().describe(tierDescriptions.tier),
        review_by: z.array(requiredTextSchema).optional(),
        review_tier: z.string().optional().describe(tierDescriptions.review_tier),
        priority: z.string().optional().describe(PRIORITY_FIELD_DESCRIPTION),
      },
    },
    async ({ task_id, reason, ...root }) => {
      const result = placeThroughHumanDoor(deps, task_id, { reason, root }, () => deps.clock.now(), "mcp");
      return result.ok ? toolResult({ id: result.value.id }) : toolError(result.failure.error);
    },
  );
  server.registerTool(
    "complete_task",
    {
      description: withDefinitions("Complete a task assigned to the human with its completion record. conclusion is always required. A task with a task branch also " +
        "requires checked, and pr_body when get_task has a pr_body_form and the branch has content to land; it takes its workbench in and deletes the workbench. " +
        "answers takes what the human has to say on the task's items to answer; leave out an item the human said nothing about. " +
        "A root or risk-flag child with a task branch raises a completion review. Set review_flag on another child with a task branch to review it individually. " +
        "When a review will be raised, review_by names one reviewer per review (omitted: the board's default reviewer agent) and review_tier requests its tier. " +
        `${TASK_ACK_DESCRIPTION} A completion that kept the workbench also returns its notice.`, "tier", "reviewFlag", "riskFlag"),
      inputSchema: humanCompletionInputSchema.extend({ task_id: z.string() }),
    },
    async ({ task_id, ...input }) => {
      const result = await completeThroughHumanDoor(
        deps,
        task_id,
        input,
        () => deps.clock.now(),
        "mcp",
      );
      return result.ok
        ? toolResult({ ...taskAck(result.value), ...(result.value.notice !== undefined && { notice: result.value.notice }) })
        : toolError(result.failure.error);
    },
  );
  server.registerTool(
    "start_work",
    {
      description:
        "Start work on a work task assigned to the human: the board prepares its workspace as a pickup does, creates the task's branch and " +
        "opens its workbench — a checkout where the human commits. Returns the workbench path; calling it again returns the same path.",
      inputSchema: { task_id: z.string() },
    },
    async ({ task_id }) => {
      const result = await startWorkThroughHumanDoor(deps, task_id, () => deps.clock.now(), "mcp");
      return result.ok ? toolResult(result.value) : toolError(result.failure.error);
    },
  );
  server.registerTool(
    "take_in_work",
    {
      description:
        "Take the workbench of a work task assigned to the human in without completing it: the board checks the workbench tip and writes it to " +
        "the task's branch, so children registered afterwards fork from it. The workbench stays open. Returns what was taken in.",
      inputSchema: { task_id: z.string() },
    },
    async ({ task_id }) => {
      const result = await takeInWorkThroughHumanDoor(deps, task_id, () => deps.clock.now(), "mcp");
      return result.ok ? toolResult(result.value) : toolError(result.failure.error);
    },
  );
  server.registerTool(
    "add_issue_comment",
    {
      description: "Add a human-approved comment to a GitHub issue.",
      inputSchema: {
        workspace: z.string(),
        github_issue_number: z.number().superRefine((value, ctx) => {
          const reason = whyNotPositiveInteger(value);
          if (reason) ctx.addIssue({ code: "custom", message: reason });
        }),
        body: z.string(),
      },
    },
    async (input) => {
      const result = await addIssueCommentThroughHumanDoor(
        deps,
        input,
        () => deps.clock.now(),
      );
      return result.ok ? toolResult({}) : toolError(JSON.stringify(result.failure));
    },
  );
  // ADR 0111 追記10: review task の要求は review_tier だけ。Interview の tier は測る段(ADR 0273 決定6)
  const INTERVIEW_ONLY = "Interview (type interview) only.";
  server.registerTool(
    "register_task",
    {
      description: withDefinitions("Register a human work or review task, optionally backed by a GitHub issue, or an Interview (type interview): a root that measures " +
        "each target without staking production work on it. An Interview takes title, hypothesis, tier (the tier it measures) and " +
        "interview_targets, and optionally measured_work, evidence_task_ids, review_tier, workspace (the real environment its root reads) " +
        `and assignee (the board's Interviewer when omitted); it takes no purpose or completion_criteria. ${TASK_ACK_DESCRIPTION} ` +
        "A child registered with parent_id also returns `warning` when the parent's workbench holds commits not taken in yet (take_in_work).", "tier", "settled", "interview", "reviewFlag", "riskFlag", "ciRepair"),
      inputSchema: {
        type: z.string(),
        title: z.string().optional(),
        purpose: z.string().optional(),
        completion_criteria: z.string().optional(),
        github_issue_number: z.number().superRefine((value, ctx) => {
          const reason = whyNotPositiveInteger(value);
          if (reason) ctx.addIssue({ code: "custom", message: reason });
        }).optional(),
        parent_id: z.string().optional(),
        assignee: z.string().optional(),
        workspace: z.string().optional()
          .describe("Required for a GitHub issue reference. With parent_id, an issue becomes a child in a fixed, matching tree or a separate root carrying that origin. Other tasks with parent_id take no workspace."),
        risk_flag: z.boolean().optional(),
        review_flag: z.boolean().optional().describe(REVIEW_FLAG_ONLY_ON_WORK_CHILDREN),
        leave_ci_red: z.boolean().optional().describe(LEAVE_CI_RED),
        tier: z
          .string()
          .optional()
          .describe(`${tierDescriptions.tier}\nRefused on a review task, which takes review_tier instead. On an Interview it is required: the tier the Interview measures.`),
        review_by: z.array(requiredTextSchema).optional()
          .describe(`${REVIEWER_NAMES} Omit to have the board's default reviewer agent review it. ${ONLY_WHERE_COMPLETION_REVIEW_FIRES}`),
        review_tier: z.string().optional().describe(`${REVIEW_TIER_BY_TYPE}\n${tierDescriptions.review_tier_choices}`),
        priority: z.string().optional().describe(`${PRIORITY_FIELD_DESCRIPTION}\nFor work tasks only: refused on a review task and on an Interview.`),
        decompose_reason: z.string().optional().describe("Reason for splitting work from a parent, including issue-backed work registered with parent_id."),
        interview_targets: z
          .array(interviewTargetSchema)
          .optional()
          .describe(
            `${INTERVIEW_ONLY} A target is the provider, model and effort measured at the Interview's tier; it need not be an execution-setting row, and effort ` +
              "null means the model takes no effort. Targets are not duplicated: two targets equal on all three fields are refused. " +
              "The Interview's agent poses one probe and the board runs it as exactly one answer task per target, as the default agent; " +
              "a target the default agent cannot run is refused by name.",
          ),
        hypothesis: z.string().optional().describe(`${INTERVIEW_ONLY} Required: what is suspected and what would settle it.`),
        measured_work: z.string().optional().describe(`${INTERVIEW_ONLY} The kind of work in the real environment the probe should reproduce.`),
        evidence_task_ids: z.array(z.string()).optional().describe(`${INTERVIEW_ONLY} Ids of the tasks whose history the case rests on; the root reads them.`),
      },
    },
    async (input) => {
      const result = await registerThroughHumanDoor(
        deps,
        input as import("./human-verbs.js").HumanRegisterInput,
        () => deps.clock.now(),
        "mcp",
      );
      return result.ok
        ? toolResult({ ...taskAck(result.task), ...(result.warning !== undefined && { warning: result.warning }), ...(result.notice !== undefined && { notice: result.notice }) })
        : toolError(JSON.stringify(result.failure));
    },
  );
  server.registerTool(
    "answer_question",
    {
      description: withDefinitions("Answer every item of a question task as the human. amendment is accepted only with approve: on a routing row proposal, " +
        "tier and/or effort to apply instead of the proposed values; on an agent tier proposal, to — any tier below the agent's current one; " +
        "on an Interview proposal, hypothesis, measured_work, workspace (any registered workspace) and/or targets — the proposal's targets in the same order with only effort changed; " +
        "on a memory approve or consolidate proposal, title, text and/or addressee (null = every agent) to approve instead of the candidate's, " +
        "with original_title + original_text + original_language together when the English was made from the human's own wording, translated " +
        `or cleaned up (original_language is the language the human wrote it in: ${ORIGINAL_LANGUAGES}); an exemplar candidate takes title, ` +
        "addressee and/or annotations (the whole list, each quote verbatim in its case — see preview_case; an annotation's original needs its " +
        "own original_language) instead of text and originals; a knowledge candidate takes no addressee, and a definition candidate only text, with original_text and original_language. An amended " +
        "memory approval is written as your own approved entry and supersedes the candidate. The answers in the question's needs_comment require a " +
        "non-blank comment: why for a reject on any proposal or approval question, what is still undecided for a defer on a memory proposal. Every other answer takes an optional comment. " +
        "`drop this work` on a PR promotion question cancels every unsettled task under the root. While one of them is running it refuses with that task's id and changes nothing; " +
        "after the human explicitly approves stopping it, answer again with that id as stop_approval, which no other answer takes. The comment is recorded as the reason of that stop. " +
        "`continue in a new PR` on the question about work left under a closed PR lets the tasks that wait under the root start; once they have settled the board opens one new PR with all of the root's work, or uses the closed PR if it is open again, and a human decides on the merge. " +
        "The question about work that appeared under a dropped root offers the same answer, named `continue this work` when its PR is not known to be closed: the board then uses the open PR, or opens one if none is open. " +
        "With either answer, when the board reads that the root's PR was already merged, it cancels nothing, opens no PR and closes the question without your answer; `notice` in the reply says so.", "tier", "settled", "exemplar", "interview", "knowledge", "definition"),
      inputSchema: answerInputSchema.extend({ task_id: z.string() }),
    },
    async ({ task_id, answers, comment, amendment, stop_approval }) => {
      const task = getTask(deps.db, task_id);
      if (!task) return toolError("task not found");
      try {
        if (amendment) requireOriginalLanguage(amendment);
        return toolResult(
          await submitAnswer(
            deps,
            task,
            answers,
            comment,
            () => deps.clock.now(),
            "mcp",
            false,
            amendment,
            stop_approval,
          ),
        );
      } catch (err) {
        return toolError(err instanceof Error ? err.message : String(err));
      }
    },
  );
  return server;
}

export function createManagementMcpRouter(deps: HumanSurfaceDeps): Router {
  return createStatelessMcpRouter(() => buildManagementMcpServer(deps));
}
