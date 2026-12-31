/** Quarantine(GLOSSARY.md)の種類の表(ADR 0137 決定1・2)。1種類足すことは下の表に
 *  1行足すことである。行が持つのは kind・散文の組み立て・停止範囲で、**いつ立てるかは
 *  呼び出し側に残る** —— 生きた検査の位置と順序は ADR 0008 / 0030 / 0052 が根拠を持つ。
 *
 *  鍵は `(kind, value)`(取り分の停止だけは kind)で、1鍵につき開いた確認型 question は最大1枚。盤面全体で
 *  資源の名を持たない種類の value は NULL である。依存の向きはこの module → タスクの
 *  module であり、逆は張らない。 */
import { BOARD_ACTOR_ID } from "./actor-id.js";
import { type AllotmentStop, allotmentOf, parseAllotmentStopValue } from "./allotments.js";
import { CLAUDE_CLI_VERSION } from "./claude-cli-version.js";
import type { ContainmentCapability } from "./containment.js";
import type { Db } from "./db.js";
import type { EventOrigin, ListedRefusal, ResourceStop, RowRefusalCause } from "./events.js";
import { GH_CLI_VERSION } from "./gh-cli-version.js";
import type { ProtectedBranchWaitReason } from "./github.js";
import type { HaltKind } from "./halt-kind.js";
import { CANCEL_THE_RCAS, discardUncommitted, isRemoteBacked, namePickupPredicates, protectedBranch, REPAIRED_BY_HAND, taskBranch } from "./pickup-predicates.js";
import type { AllotmentHit } from "./process-container.js";
import { PROVIDER_VALUES, type Provider } from "./provider.js";
import { recordedPlace } from "./recorded-place.js";
import { canonicalHarness, type Harness, invalidDeclarationOf } from "./registry.js";
import { MissingInjectionSkillsError, type MissingSkills } from "./skill-injection.js";
import { cancelDiscards, DROP_TARGET_OPTION, getTask, holdsFirstCaptures, inInterviewRoomTree, interviewRootIdOf, isRca, type QuestionItem, registerTask, settleQuestionAsObserved, type TargetKey, type Task, type TaskStop, unsettledOpenersOf } from "./tasks.js";
import { retriedOnce } from "./unobserved.js";
import type { ProviderQuestion, QuarantineSubject, RoomRcaChoice } from "./wire-contract.js";
import type { WorkspaceConfig } from "./workspace.js";

export const FAILED_TEARDOWN_QUESTION_TITLE = "the board's own teardown failed — pickup is stopped";
export const UNCLOSED_SESSION_QUESTION_TITLE = "the board could not close a worker session — pickup is stopped";
export const POLL_FAILURE_QUESTION_TITLE = "the board's poll keeps throwing";
export const RESTORE_THE_BASELINE = "restore the baseline";
/** ADR 0373 決定5: 戻す先の object が無い ref だけを今の値で基準に入れ、ほかは `restore the baseline` と同じ。 */
export const GIVE_UP_THE_LOST_REFS = "give up the lost refs and restore the baseline";
/** 面接室の名前にだけ加わる(ADR 0373 決定11)。 */
export const RUN_WITH_AN_EMPTY_ROOM = "run with an empty room";
interface QuarantineProse {
  title: string;
  purpose: string;
  completion_criteria: string;
  /** 省略時は「repaired by hand」の1択。空の配列は項目なし —— 回答では決着しない種類(ADR 0218 決定6)。 */
  question?: QuestionItem[];
}

/** 盤面が自分の env に長期 token を持つか。env の token は `/login` より優先されるので、実際に使われている資格情報と一致する
 *  (ADR 0542 決定3)。空文字は「無い」。 */
export const holdsLongLivedClaudeToken = (): boolean => Boolean(process.env.CLAUDE_CODE_OAUTH_TOKEN);

export const CLAUDE_LOGIN_REPAIR =
  "On the machine the board runs on (inside the VM, if it runs in one), run `claude auth login` as the user the board runs as. No restart is needed.";

/** Exhaustive repair guidance: adding a Provider is a compile error until its
 * own credential recovery path is written. */
const PROVIDER_AUTH_REPAIR_GUIDANCE: Record<Provider, string> = {
  // a getter: the board's form is read when the question is raised (ADR 0542 決定3)
  get anthropic() {
    return holdsLongLivedClaudeToken()
      ? "Run `claude setup-token`, update `CLAUDE_CODE_OAUTH_TOKEN` where the board's environment sets it " +
          "(`/etc/default/tidepool` on a resident host), and restart the board."
      : CLAUDE_LOGIN_REPAIR;
  },
  moonshot:
    "Place a valid Moonshot Platform API key in the board's key file " +
    "(`~/.tidepool/moonshot-api-key`, or the path `TIDEPOOL_MOONSHOT_API_KEY_FILE` " +
    "points at), mode 600.",
  // API キーを受けない正準経路は ADR 0098
  openai:
    "Sign in to ChatGPT with `codex login` using the board worker's isolated " +
    "`CODEX_HOME`; API keys are not accepted for the canonical Codex route.",
};

/** 表の行の Quarantine の値(ADR 0184 決定2): `provider/model`。Provider は閉じた列挙で `/` を
 *  含まないので、最初の `/` で割れば model id に `/` があっても組は一意に戻る。 */
export function tableRowValue(provider: Provider, model: string): string {
  return `${provider}/${model}`;
}

export function parseTableRowValue(value: string): { provider: Provider; model: string } {
  const at = value.indexOf("/");
  return { provider: value.slice(0, at) as Provider, model: value.slice(at + 1) };
}

/** 文を句点で閉じる —— 次の文を足す理由や拒否の文に。すでに句点で終わる文(spec #3273 text B8)には足さない。 */
export const endSentence = (text: string): string => (text.endsWith(".") ? text : `${text}.`);

/** workspace の封じ込めの Quarantine の値(ADR 0259 決定1): `harness/workspace`。Harness は閉じた列挙で `/` を含まないので、
 *  最初の `/` で割れば組は一意に戻る。 */
export function workspaceContainmentValue(harness: Harness, workspace: string): string {
  return `${harness}/${workspace}`;
}

export function parseWorkspaceContainmentValue(value: string): { harness: Harness; workspace: string } {
  const at = value.indexOf("/");
  return { harness: value.slice(0, at) as Harness, workspace: value.slice(at + 1) };
}

/** 組の Quarantine の値(ADR 0448 決定7): `tasks.ts` の pickup SQL も [agent, workspace] の順で読む。 */
function agentWorkspacePairValue(agent: string, workspace: string): string {
  return JSON.stringify([agent, workspace]);
}

export function parseAgentWorkspacePair(value: string): { agent: string; workspace: string } {
  const [agent, workspace] = JSON.parse(value) as [string, string];
  return { agent, workspace };
}

/** ADR 0372 / ADR 0414 決定2: 保護ブランチの修理は、既に切った task branch を動かさない。 */
export function skillInjectionRepair(workspace: WorkspaceConfig, branch: string, missing: MissingSkills): string {
  const protectedName = protectedBranch(workspace);
  const repair = branch !== protectedName
    ? `The next pickup needs the missing skills in ${JSON.stringify(branch)}. Changes to ${JSON.stringify(protectedName)} alone do not change that checkout.`
    : isRemoteBacked(workspace)
      ? `Merge the missing skills into the repository's ${JSON.stringify(protectedName)} branch.`
      : `Use \`open_workbench\` for ${workspace.name}, commit the missing skills there, and answer \`take in\` on the workbench question.`;
  const lists = [missing.inject.length > 0 && "injection list", missing.unlock.length > 0 && "unlock list"].filter(Boolean).join(" and ");
  const edits = [lists && `the agent's ${lists} in the registry`, missing.prBody !== undefined && `pr_body of ${workspace.name} in the registry's workspaces.yaml`].filter(Boolean).join(" or ");
  return `${repair} You can also edit ${edits}. Then choose \`recheck\`.`;
}

/** 保護ブランチの CI の question が言うこと(ADR 0535)。値の列に JSON で持つ: 立てた時の宣言(`repo` は `issueRepoOf` の綴り、`branch` は保護ブランチ)は、
 *  後で宣言が変わったことに気づくため。`reason` は `commit` の CI の結果で、赤でないもの(PR が待っている)は決定4 の知らせ。 */
export type ProtectedBranchCiStop = { workspace: string; repo: string; branch: string; commit: string; reason: ProtectedBranchWaitReason };

export const parseProtectedBranchCiValue = (value: string) => JSON.parse(value) as ProtectedBranchCiStop;

/** worker session が立てた取り分の停止の2つの出口(ADR 0477 決定6)。 */
const LIMIT_RAISED = "the limit was raised";
export const DO_NOT_RUN_TASK = "do not run this task";
/** Board call が立てた取り分の停止が出す唯一の選択肢。ほかの回答は取り分の検査に掛かる(ADR 0477 決定6 の Status 追記)。 */
export const RESUME_PICKUP = "resume pickup";
const CHECK_AGAIN_NOW = "check again now";

/** 単位 `who`(文の主語になる句 —— worker session か Board call)が取り分に当たったことと、盤面がしたこと。 */
export const allotmentHitSentence = (stop: AllotmentStop, who: string): string =>
  `${who} reached its limit of ${allotmentOf(stop)}, so the board ${stop.by_release ? "copied nothing" : "reclaimed it"}`;

/** 取り分の停止を立てる。 */
export function registerAllotmentStop(db: Db, stop: AllotmentStop, who: string, now: Date): ResourceStop {
  return registerResourceStop(db, "workerAllotment", JSON.stringify(stop), allotmentHitSentence(stop, who), now);
}

/** 開いている取り分の停止。 */
export function openAllotmentStop(db: Db): ResourceStop | undefined {
  const [value] = openQuarantineValues(db, "workerAllotment");
  if (!value) return undefined;
  const stop = parseAllotmentStopValue(value);
  return { quarantine: "workerAllotment", value, reason: `a ${stop.unit === "board_call" ? "Board call" : "worker session"} reached its limit of ${allotmentOf(stop)}` };
}

/** 区画は全部の単位が分け合い、その大きさが取り分になる —— ext4 は広げると inode の数も増える。 */
const ENLARGE_THE_AREA = 'make the worker area larger with the commands under "The worker area" in docs/mac-first-boot.md';
/** ADR 0477 決定5 の Status 追記: Board call のメモリと process の数の取り分は実測(#4473)から決めたコードの定数なので、ホストを大きくしても広がらない。 */
const UPDATE_TIDEPOOL =
  "update tidepool to a version with a larger limit: the limit of one Board call is a constant in tidepool's code, so a larger host does not raise it";

const RAISE_RECORD_LIMIT = "give the disk that holds the board's records more free space: enlarge it, or remove files the board does not need from it";

/** どの単位が当たっても同じ手で広がる量。取り込みの量は `currentIngestLimit` が導く元の空きで、Board call からは取り込まない。 */
const RAISE_A_PLACE: Record<Exclude<AllotmentHit["resource"], "memory" | "pids">, string> = {
  disk: ENLARGE_THE_AREA,
  inodes: ENLARGE_THE_AREA,
  transcript: RAISE_RECORD_LIMIT,
  stderr: RAISE_RECORD_LIMIT,
  hook_ledger: RAISE_RECORD_LIMIT,
  subagent_ledger: RAISE_RECORD_LIMIT,
  tip: "give the board's temporary directory (tmpdir) more free space; where it is a tmpfs, give this VM or host more memory",
};

/** 単位と量ごとの、取り分を広げる手。worker session のメモリと process の数は `readHostSize` が小さいほうを取る値の一覧と同じ。 */
const RAISE_THE_LIMIT: Record<AllotmentHit["unit"], Record<AllotmentHit["resource"], string>> = {
  worker_session: {
    ...RAISE_A_PLACE,
    memory: "give this VM or host more memory, or raise the memory limit of the board's systemd unit or of a slice above it if that is the lower one",
    pids:
      "raise the lowest of the limits on this host's processes: kernel.pid_max, kernel.threads-max, the board user's \"Max processes\" limit, " +
      "and the process limit (TasksMax) of the board's systemd unit and the slices above it",
  },
  board_call: { ...RAISE_A_PLACE, memory: UPDATE_TIDEPOOL, pids: UPDATE_TIDEPOOL },
};

/** 行の effort の Quarantine の値(ADR 0218 決定2): `provider/model/effort`。Provider と effort(閉じた5値、ADR 0216)は
 *  `/` を含まないので、最初と最後の `/` で割れば model id に `/` があっても組は一意に戻る。effort「無い」の行(ADR 0218 決定5)は
 *  最後の欄を空で綴る —— 5値はどれも空でないので取り違えない。 */
export function tableRowEffortValue(provider: Provider, model: string, effort: string | null): string {
  return `${tableRowValue(provider, model)}/${effort ?? ""}`;
}

export function parseTableRowEffortValue(value: string): { provider: Provider; model: string; effort: string | null } {
  const at = value.lastIndexOf("/");
  return { ...parseTableRowValue(value.slice(0, at)), effort: value.slice(at + 1) || null };
}

/** 行の effort の Quarantine の契機。DB に残さず、値の provider で決まる: Codex の一覧の照合は openai の行だけ、起動時の照合は
 *  anthropic / moonshot の行(どちらも claude CLI で走る)だけを入れる(#1655)。文面・回答の門・起動時の照合が読む。 */
export function tableRowEffortTrigger(provider: Provider): "codexModelList" | "startupReconciliation" {
  return provider === "openai" ? "codexModelList" : "startupReconciliation";
}

/** 行の effort の Quarantine の文面は契機ごとに組む。 */
const TABLE_ROW_EFFORT_PROSE: Record<ReturnType<typeof tableRowEffortTrigger>, (row: string, reason: string) => QuarantineProse> = {
  // 原因は断言しない(ADR 0184 決定1)
  codexModelList: (row, reason) =>
    rowQuarantineProse(
      row,
      `${reason}. This board's model list does not advertise this effort for this model — with this Codex CLI ` +
      "version and this account. The board does not know why. This row is out of pickup and Board calls while " +
      "this stands; other rows keep running, including this model's rows at other efforts.\n\n" +
      "Repair one of two ways:\n\n" +
      "1. Fix the table: in the settings tab, change this row's effort or delete the row. " +
      "This question then closes on its own.\n" +
      "2. If the effort is right, update tidepool or restore the account, then answer — the board reads the model " +
      "list again and accepts the answer only if it advertises this effort for this model.",
    ),
  // ADR 0218 決定6: 事実は tidepool の更新でしか変わらないので、回答では決着せず表の編集だけで決着する。
  // 「走れない」とも観測とも言わず、版の組み込みの規則と書くべき値(reason)を名指す
  startupReconciliation: (row, reason) => ({
    title: `execution-setting row ${row} does not run with the effort it names`,
    purpose:
      `Claude CLI ${CLAUDE_CLI_VERSION}'s built-in model rules do not run this row with the effort it names: ${reason}. ` +
      "This row is out of pickup and Board calls while this stands; other rows keep running, including this model's " +
      "rows at other efforts.\n\nRepair: in the settings tab, change this row's effort or delete the row. This " +
      "question then closes on its own — no answer settles it.",
    completion_criteria: `the execution-setting table no longer has the row ${row}`,
    question: [],
  }),
};

/** 行の Quarantine(model ごと・Codex の effort ごと)の question の形。違うのは本文だけ。 */
function rowQuarantineProse(row: string, purpose: string): QuarantineProse {
  return {
    title: `execution-setting row ${row} cannot run on this board`,
    purpose,
    completion_criteria: `${row} can run on this board again`,
    question: [
      {
        title: `Can ${row} run again?`,
        options: ["the row can run again"],
        recommendation: "the row can run again",
      },
    ],
  };
}

/** 行でない Interview の対象の question の2つの出口(ADR 0199 決定4)。 */
const RERUN_TARGET_OPTION = "run it again";

/** 行でない Interview の対象の question の形(ADR 0199 決定4)。表の行ではないので settings タブでは直らない。 */
function targetRefusalProse(target: string, reason: string, why: string, keep: string, recheck: string): QuarantineProse {
  return {
    title: `Interview target ${target} cannot run on this board`,
    purpose:
      `${reason}. ${why} Interview children that pin this target are not picked up while this stands; the other ` +
      "targets of their Interviews keep running. This target is not an execution-setting row, so the settings tab " +
      "does not repair it.\n\nAnswer one of two ways:\n\n" +
      `1. "${DROP_TARGET_OPTION}": the board cancels the unsettled children that pin this target. Their sibling ` +
      "children keep running; an Interview left with no answer to score and nothing unsettled ends. If the model " +
      "id is misspelled, choose this and register the Interview again with the right id.\n" +
      `2. "${RERUN_TARGET_OPTION}": ${keep} — ${recheck}, and the children are picked up again.`,
    completion_criteria: `${target} can run on this board again, or no Interview measures it`,
    question: [
      {
        title: `Run ${target} again, or stop measuring it?`,
        options: [RERUN_TARGET_OPTION, DROP_TARGET_OPTION],
        recommendation: RERUN_TARGET_OPTION,
      },
    ],
  };
}

/** Harness 単位の行(封じ込め能力・Worker MCP 到達性)が外す Provider: その Harness を正準経路に持つもの。 */
const providersOnHarnesses = (harnesses: string[]) => PROVIDER_VALUES.filter((provider) => harnesses.includes(canonicalHarness(provider)));

/** 表の並びは盤面全体の停止の列挙と同じ(containment → failedTeardown → unclosedSession →
 *  registryUnreadable → recordContainer → workerAllotment)で、資源単位の種類がその後に続く。 */
export const QUARANTINES = [
  {
    kind: "containment" satisfies HaltKind,
    scope: "board",
    // 裸で走らせないのは ADR 0033 / ADR 0036
    prose: (_value: string | null, reason: string): QuarantineProse => ({
      title: "worker containment is not established — pickup is stopped",
      purpose:
        `${reason}. ` +
        "No agent task is picked up while this stands: a worker that believes it is contained " +
        "but is not is worse than no containment at all, so the board refuses to run one bare. " +
        "Repair the host, then answer — the board re-runs the capability " +
        "check before it accepts the answer, and any answer text is kept as a repair note. " +
        "If the human surface is the broken half, run `npm run token` on the board and open the " +
        "bootstrap URL it prints on this device *before* answering: rotating the token kills the " +
        "cookie you are reading this with.",
      completion_criteria: "the host's worker containment is repaired by hand",
    }),
  },
  {
    kind: "failedTeardown" satisfies HaltKind,
    scope: "board",
    /** 断言するのは3つだけ(ADR 0112 決定5): どのタスクの後始末が・いつから未了で・盤面の
     *  コードが投げた例外の本文。後の2つは呼び出し側が reason に畳む。 */
    prose: (taskId: string | null, reason: string): QuarantineProse => ({
      title: FAILED_TEARDOWN_QUESTION_TITLE,
      purpose:
        `the board's own teardown for task ${taskId} threw this exception, and ${reason}\n\n` +
        "No task is picked up while this stands. Answering re-runs the same teardown: " +
        "if it throws again the answer is refused, " +
        "this question stays open, and the refusal carries that run's exception body.",
      completion_criteria: "the teardown for that task runs to completion",
    }),
  },
  {
    kind: "unclosedSession" satisfies HaltKind,
    scope: "board",
    /** 断言するのは3つだけ(ADR 0344 決定3): どの session(task と spawn id)が・いつから閉じられず・盤面のコードが投げた例外の本文。
     *  task id から後は呼び出し側が reason に畳む。 */
    prose: (spawnId: string | null, reason: string): QuarantineProse => ({
      title: UNCLOSED_SESSION_QUESTION_TITLE,
      purpose:
        `the board's own code threw while writing the close of a worker session (spawn event ${spawnId}): ${reason}\n\n` +
        "No task is picked up while this stands. Answering closes that session again: " +
        "if it throws again the answer is refused, this question stays open, and the refusal carries that run's " +
        "exception body. If the session is already closed, the answer passes as is.",
      completion_criteria: "that session's record is closed",
    }),
  },
  {
    kind: "registryUnreadable" satisfies HaltKind,
    scope: "board",
    // 答えの本文を修理メモに残すのは ADR 0052、github-login は ADR 0093。原因は手元の git・registry clone の default branch
    // (ADR 0377 決定7)・読み込みと検査(ADR 0403 決定5)の3つなので、文はどれにも真に書く。remote に届かないだけなら立たない(ADR 0553 決定3)が、
    // 回答の検査は fetch するので、届かなければ回答は拒まれる。remote の無い盤面にも立つ
    prose: (_value: string | null, reason: string): QuarantineProse => ({
      title: "registry is unavailable — pickup and landing are stopped",
      purpose:
        `${reason}\n\nNo agent task is picked up and no completed task is landed while this stands, because both ` +
        "read the registry. Repair what the reason above names — the registry's files (they must parse and pass the " +
        "registry's checks), or, on a board with a registry remote, the registry clone on the board host or its " +
        "default branch — then answer. The board reads the registry again (and, with a remote, fetches it) before " +
        "accepting the answer, and keeps any answer text as a repair note. Accepting the answer also re-runs any " +
        "teardown that was waiting for the registry. If the board's GitHub login was revoked " +
        "or is missing, run `npm run github-login` on the board host first.",
      completion_criteria:
        "the registry can be read and passes its checks, and with a registry remote, the remote main is reachable and " +
        "the registry clone's origin/HEAD points at origin/main or is absent",
    }),
  },
  {
    kind: "recordContainer" satisfies HaltKind,
    scope: "board",
    // 断言するのは、どの task の・どの path への書き込みが・どの例外で落ちたか(reason)だけで、原因の所在は言わない(ADR 0266 決定3)。
    // 踏んだ task がどうなったか(`todo` へ戻った / 自分の failure question を持つ)は入口ごとに違うので、観測した入口が reason に書く
    prose: (_value: string | null, reason: string): QuarantineProse => ({
      title: "the board's record container cannot be written — pickup is stopped",
      purpose:
        `${reason}\n\n` +
        "No task is picked up while this stands. " +
        "Answering checks the same container by writing a file to that directory and removing it: if the write " +
        "still fails the answer is refused and this question stays open. Any answer text is kept as a repair note.",
      completion_criteria: "the board's record container can be written again",
    }),
  },
  {
    // 取り分の停止(GLOSSARY.md / ADR 0477 決定6)。値は `AllotmentStop` の JSON だが、鍵は種類だけ(`registerQuarantine`)。停止は盤面全体で、
    // 値の task だけは行に固有の事情も持つ(`TASK_STOPS`)。取り分が小さいのか session が暴走したのかは断言しない
    kind: "workerAllotment" satisfies HaltKind,
    scope: "board",
    prose: (value: string | null, reason: string): QuarantineProse => {
      const stop = parseAllotmentStopValue(value!);
      const raise = RAISE_THE_LIMIT[stop.unit][stop.resource];
      const intro = `${reason}. No task is picked up while this stands.\n\n`;
      if (stop.task_id === undefined) {
        const title = "a Board call reached its limit — pickup is stopped";
        return {
          title,
          purpose:
            `${intro}The board cannot tell whether the limit is too small or the call ran away. "${RESUME_PICKUP}" starts pickup again without ` +
            `checking the limit, and this stop opens again if a Board call reaches its limit again.\n\nIf this keeps happening, ${raise}.`,
          completion_criteria: "a human resumes pickup",
          question: [{ title, options: [RESUME_PICKUP], recommendation: RESUME_PICKUP }],
        };
      }
      const title = "a worker session reached its limit — pickup is stopped";
      // tip の当たりは解放でも起きる(ADR 0477 決定6): 作業は task の checkout に残り、どちらの回答もそれを先に片づける
      const carried = stop.resource === "tip"
        ? { where: `Work of task ${stop.task_id} may still be only in its task checkout, which the board keeps.`, raised: "The board then carries the work onto the task branch before the task runs again.",
            notRun: " Work still only in the task checkout is kept off the task branch, and another question says what was kept." }
        : { where: `Task ${stop.task_id} went back to the queue in its current place.`, raised: "The task then runs from its place in the queue.", notRun: "" };
      return {
        title,
        purpose:
          `${intro}${carried.where} The board cannot tell whether the limit is too small or ` +
          "the session ran away. Answer one of two ways:\n\n" +
          `1. "${LIMIT_RAISED}": first ${raise}. The board derives the limit again and refuses this answer unless it is now ` +
          "above the limit named here. Restarting the board or the VM for this is fine: this question stays open, and the limit is " +
          `derived after the restart. ${carried.raised}\n` +
          `2. "${DO_NOT_RUN_TASK}": pickup resumes without it, and a failure question on the task lets you retry or abandon it later.${carried.notRun}`,
        completion_criteria: "the limit is raised, or the task is not run",
        question: [{ title, options: [LIMIT_RAISED, DO_NOT_RUN_TASK], recommendation: LIMIT_RAISED }],
      };
    },
  },
  {
    // 続く poll の失敗(ADR 0294 決定2): 機構だけを借り、何も止めない —— pickup を止めているのは失敗そのもの。
    // 断言するのは いつから・何回・最初と最新の例外の本文 だけで(呼び出し側が reason に畳む)、原因の所在は言わない
    kind: "pollFailure",
    scope: "none",
    prose: (_value: string | null, reason: string): QuarantineProse => ({
      title: POLL_FAILURE_QUESTION_TITLE,
      purpose:
        `${reason}\n\n` +
        "Answering re-runs the poll: if it throws again the answer is refused, this question stays open, " +
        "and the refusal carries that run's exception body.",
      completion_criteria: "a poll runs without throwing",
    }),
  },
  {
    // 続く remote の側の失敗(ADR 0553 決定9): 機構だけを借り、何も止めない。値は repo(`issueRepoOf` の綴りから資格情報を除いたもの)。断言するのは、落ちている用途ごとの
    // いつから・何回・最初と最新の原因だけで(呼び出し側が reason に畳む)、原因の所在は言わない
    kind: "remoteFailure",
    scope: "none",
    prose: (repo: string | null, reason: string): QuarantineProse => ({
      // 値は GitHub の repo とは限らない —— registry の remote はローカル path でもよい
      title: `the board keeps getting no answer from the remote ${repo}`,
      purpose:
        `${reason}\n\n` +
        "The board keeps trying, and this question stops nothing by itself. While an issue read fails, the tasks that read GitHub at pickup " +
        "wait, and while a workspace cannot be fetched, the tasks that open it wait; other tasks are still picked up. While the registry's remote " +
        "gives no answer, no agent task starts, and completed tasks still land. Answering tries what the board uses this repo for again: if anything still fails the answer is " +
        "refused, this question stays open, and the refusal carries that failure. This question closes without an answer once nothing fails " +
        "for this repo.",
      completion_criteria: `the board gets answers from the remote ${repo} again`,
    }),
  },
  {
    // gh の版(ADR 0402 決定3): 機構だけを借り、何も止めない —— 止めるのは gh を撃つたびの版の門で、question は信号。
    // 断言するのは宣言の版と観測した版(または読めなかった理由)で、呼び出し側が門の拒否の文を reason に渡す
    kind: "ghVersion",
    scope: "none",
    prose: (_value: string | null, reason: string): QuarantineProse => ({
      title: "the board's gh is not the pinned version",
      purpose:
        `${endSentence(reason)}\n\n` +
        "The board does not run gh while this stands: tasks that read GitHub at pickup sit out each poll (other tasks are " +
        "still picked up), landing and the auto-merge queue wait without asking about any PR, and human actions that run gh " +
        `are refused. To repair, restart the Lima VM so its provision installs gh ${GH_CLI_VERSION} from \`gh-cli-version\`, ` +
        `or put gh ${GH_CLI_VERSION} on the board's PATH by hand.\n\n` +
        "Answering re-reads `gh --version`: if it still does not match, the answer is refused and this question stays open. " +
        "A gh call that succeeds settles this question without an answer.",
      completion_criteria: `the board's gh is ${GH_CLI_VERSION}`,
    }),
  },
  {
    // 保護ブランチの CI の赤(ADR 0535 決定1): 機構だけを借り、何も止めない。値は `ProtectedBranchCiStop` の JSON で、鍵は workspace の名前だけ
    // (`stopIsOpen`)。落ちた check・待つ PR・手が尽きた理由は、読んだ呼び出し側が reason に畳む
    kind: "protectedBranchCi",
    scope: "none",
    prose: (value: string | null, reason: string): QuarantineProse => {
      const { workspace, branch, commit, reason: result } = parseProtectedBranchCiValue(value!);
      const red = result === "failure";
      const until = red
        ? `the board reads green CI on that commit or a later one`
        : `the board reads green CI on that commit or a later one, or no PR waits for it any more`;
      return {
        title: `CI on ${branch} of workspace ${workspace} ${{ failure: "is red", cancelled: "was cancelled", unreported: "was not reported" }[result]}`,
        purpose:
          `Commit ${commit} on ${branch}, the protected branch of workspace ${workspace}: ${reason}\n\n` +
          `The board does not repair ${branch}: fix it, or get its CI to pass on GitHub. Until then a PR whose CI is red waits, because the ` +
          `board cannot tell whether its own change broke it. Pickup goes on, and so does the merge of green PRs.\n\n` +
          `Answering re-reads the CI of ${branch}: while the reason above still holds, the answer is refused and this question stays open. ` +
          `This question closes without an answer once ${until}.`,
        completion_criteria: `CI on ${branch} of workspace ${workspace} is green${red ? "" : ", or no PR waits for it"}`,
      };
    },
  },
  {
    kind: "workspace",
    scope: "workspace",
    // 解除の門が撃つ pickup の述語の一覧をそのまま予告し、解除だけの上乗せを名前の場所に添える(ADR 0329 決定4・5・追記 決定6)
    prose: (name: string | null, reason: string, _cause: RowRefusalCause | undefined, db: Db): QuarantineProse => {
      const room = getTask(db, name!)?.type === "interview";
      const recorded = room ? recordedPlace(db, name!) : undefined;
      // 予告は説明だけを読む —— 検査は撃たないので、実環境の在り処と規約の基点は要らない
      const predicates = namePickupPredicates(db, name!, { name: name!, path: "" }, "");
      const checks = [...(room ? [] : [`a workspace named "${name}" is still configured (the board can resolve it).`]), ...predicates.map((p) => p.describe)];
      // 固定点との交差は pickup の述語として上の一覧に並ぶ(ADR 0377 決定4)。clean は解除の門が撃つ順どおり項の後(ADR 0386 決定4)
      if (!room || recorded?.hasRepository) checks.push(
        `it is a usable git repository whose working tree is clean (\`git status --porcelain\` runs and is empty).${discardUncommitted("uncommitted changes")}`,
      );
      return {
        title: `workspace ${name} needs human attention`,
        purpose:
          // 理由が自分で文を閉じていれば句点を重ねない(spec #3273 text A12 の文は句点で終わる)
          `${endSentence(reason)} ${firstCapturesWait(db, name!)}` +
          "Tasks in this workspace stay out of the slot until it is repaired. " +
          "Answering confirms the repair — the board re-checks all of the following before " +
          "it accepts the answer, and refuses it if any fails:\n\n" +
          checks.map((check, i) => `${i + 1}. ${check}\n`).join("") +
          // 本文は1度だけ書かれ、解除の門は名前を開く未決着の task を回答時に数え直す(ADR 0329 決定4 の Status 追記)
          (room ? "\nA task that starts opening this name after this question was opened adds its own check of the same kind when the answer is checked.\n" : "") +
          // ADR 0369 決定6: 受理は済まなかった解放をやり直す —— 登録した観測者に依らない文だけを本文に置く
          "\nAccepting the answer also finishes the releases this workspace kept from finishing, bringing each such task's last session's work to its task branch.\n" +
          // ADR 0373 決定2・16: 受理は全 ref が基準と同じことを確かめ、選択肢がそれぞれ何をするかを言う(spec #3273 text B1)。ADR 0392 決定4: give-up で `task/<id>` が今の値で入らないことを言う
          `\nAnswering checks that every ref of ${room ? `the interview room ${name}` : `workspace ${name}`} equals the board's baseline; nothing that moved is accepted. ` +
          `\`${REPAIRED_BY_HAND}\`: you repaired something other than refs — the board checks and refuses if a ref differs. ` +
          `\`${RESTORE_THE_BASELINE}\`: the board writes every differing ref back to the baseline and keeps each value it removes under \`refs/keep-around/<sha>\`. ` +
          `\`${GIVE_UP_THE_LOST_REFS}\`: the same, and refs whose commits no longer exist — here, and on the remote when the workspace has one — are accepted as they are now, except a lost task branch \`task/<id>\`: the board keeps its current value under \`refs/keep-around/<sha>\` and deletes it, and the next pickup or start_work of an unsettled task makes it again; landing ends for a completed task whose branch was lost: its open landing questions close, it leaves the auto-merge queue, and an open PR is left on GitHub as it is; the reviews and repairs attached to work that was lost with its branch, and to work that returns into it, are cancelled.` +
          (room ? ` \`${RUN_WITH_AN_EMPTY_ROOM}\`: the board re-creates the room empty; a room it has not opened yet is created by the next pickup instead.` : "") +
          "\n\nAny answer text is kept as a repair note.",
        completion_criteria: "the workspace is repaired by hand",
        // 選択肢は常設で、場面ごとに出し分けない(ADR 0373 決定2)—— 回答は自由記述のままで、選択肢と一致しない文は `repaired by hand`
        question: [{ title: `workspace ${name} needs human attention`, options: [REPAIRED_BY_HAND, RESTORE_THE_BASELINE, GIVE_UP_THE_LOST_REFS, ...(room ? [RUN_WITH_AN_EMPTY_ROOM] : [])], recommendation: REPAIRED_BY_HAND }],
      };
    },
  },
  {
    kind: "agent",
    scope: "assignees",
    prose: (name: string | null, reason: string): QuarantineProse => ({
      title: `agent ${name} needs human attention`,
      purpose:
        `${reason}. ` +
        "Tasks assigned to this agent stay out of the slot until it is repaired. " +
        "Answering confirms the repair — the board re-checks the following before it accepts " +
        "the answer, and refuses it only if neither holds (either one is enough):\n\n" +
        `1. an agent named "${name}" is back in the registry (never true when no registry is ` +
        "configured).\n" +
        "2. no unsettled task (neither done nor cancelled, including one still running) is " +
        "still assigned to it (e.g. its tasks were reassigned to another agent), and none of " +
        "its completed tasks still waits to land on its profile " +
        "(a queued PR already merged on GitHub is observed and no longer waits).\n\n" +
        "Any answer text is kept as a repair note.",
      completion_criteria: "the agent is repaired by hand",
    }),
  },
  {
    kind: "providerAuth",
    scope: "assignees",
    excludesProviders: (providers: string[]) => providers as Provider[],
    prose: (provider: string | null, reason: string): QuarantineProse => ({
      title: `${provider} authentication is unavailable — pickup of ${provider}-speaking agents is stopped`,
      purpose:
        `${reason}, so the board has stopped pickup of the agents declared with ` +
        `\`provider: ${provider}\`. Workers and board calls on other providers are unaffected. ` +
        "Restore the credential:\n\n" +
        `1. ${PROVIDER_AUTH_REPAIR_GUIDANCE[provider as Provider]}\n` +
        "2. Return to this question and answer it.\n\n" +
        "The board checks authentication again before accepting the answer and resumes " +
        "pickup only after the check succeeds.",
      completion_criteria: `${provider} authentication has been restored`,
      question: [
        {
          title: `Has ${provider} authentication been restored?`,
          options: ["authentication restored"],
          recommendation: "authentication restored",
        },
      ],
    }),
  },
  {
    kind: "harnessContainment",
    scope: "assignees",
    excludesProviders: providersOnHarnesses,
    prose: (harness: string | null, reason: string): QuarantineProse => ({
      title: `${harness} Harness containment is not established`,
      purpose:
        `${reason}. Agents whose canonical route uses ${harness} stay out of the ` +
        "slot until it is repaired. Answering confirms the repair; the board re-runs the same " +
        "Harness check before accepting the answer.",
      completion_criteria: `the ${harness} Harness containment is repaired by hand`,
    }),
  },
  {
    // 封じ込めの観測不能(GLOSSARY.md「Containment capability」/ ADR 0537 決定1)。値は Harness 名。止める範囲は封じ込め能力と同じで、解き方だけが違う
    kind: "harnessContainmentUnobservable",
    scope: "assignees",
    excludesProviders: providersOnHarnesses,
    prose: (harness: string | null, reason: string): QuarantineProse => {
      const title = `the ${harness} containment check got no answer`;
      return {
        title,
        purpose:
          `${endSentence(reason)} The board checked twice and got no answer, so it does not know whether ${harness} workers are contained. ` +
          `Agents whose canonical route uses ${harness} stay out of the slot until it knows; other Harnesses keep running.\n\n` +
          "The board checks again on its own every few minutes and when it starts. This question closes without an answer once the " +
          "check passes. If you do not want to wait, answer: the board checks right then and accepts the answer only if the check passes.",
        completion_criteria: `the ${harness} containment check passes`,
        question: [{ title, options: [CHECK_AGAIN_NOW], recommendation: CHECK_AGAIN_NOW }],
      };
    },
  },
  {
    // Worker MCP 到達性(GLOSSARY.md「Quarantine」/ ADR 0331 決定7)。値は Harness 名。止める範囲は封じ込め能力と同じ形
    kind: "workerMcpReachability",
    scope: "assignees",
    excludesProviders: providersOnHarnesses,
    prose: (harness: string | null, reason: string): QuarantineProse => ({
      title: `${harness} Worker MCP reachability is not established`,
      purpose:
        `${reason}. This is Worker MCP reachability — whether a ${harness} worker can report to the board — ` +
        `not containment, which is whether a worker is confined. Agents whose canonical route uses ${harness} ` +
        "stay out of the slot until it is repaired; other Harnesses keep running. Answering confirms the repair; " +
        `before accepting the answer the board starts one ${harness} probe that connects to the Worker MCP from ` +
        "inside the Harness sandbox, and refuses the answer while it still cannot connect.",
      completion_criteria: `${harness} workers reach the board's Worker MCP again`,
    }),
  },
  {
    // 代理サーバの故障(GLOSSARY.md「代理 MCP」/ ADR 0327 決定7)。値はサーバの名前。止めるのは付与された agent の行で、付与を registry から読むので
    // pickup と待っている相手の一覧は `proxiedServerStops`(proxied-mcp.ts)が導く
    kind: "proxiedServer",
    scope: "assignees",
    prose: (server: string | null, reason: string): QuarantineProse => {
      const title = `MCP server ${server} cannot be used`;
      return {
        title,
        purpose:
          `${endSentence(reason)} Tasks of every agent granted this server stay out of the slot until it can be used; other tasks keep running.\n\n` +
          "Repair the server, or its URL or credential on the board. If a granted tool is gone for good, remove it from `mcp` in the agent's definition.\n\n" +
          "The board checks the server again at each poll, and this question closes without an answer once the check passes. If you do not want to wait, " +
          "answer: the board checks right then and accepts the answer only if the check passes.",
        completion_criteria: `the board reaches MCP server ${server} and it offers every granted tool`,
        question: [{ title, options: [CHECK_AGAIN_NOW], recommendation: CHECK_AGAIN_NOW }],
      };
    },
  },
  {
    // 値は `workspaceContainmentValue` の綴り。Harness 名として読む箇所(停止の読み口・Harness の文面と検査・resolver)は
    // `harnessContainment` の kind で引くので、この種類は混ざらない
    kind: "workspaceContainment",
    scope: "pair",
    prose: (value: string | null, reason: string, _cause: RowRefusalCause | undefined, db: Db): QuarantineProse => {
      const { harness, workspace } = parseWorkspaceContainmentValue(value!);
      return {
        title: `${harness} workers cannot be contained in workspace ${workspace}`,
        purpose:
          `${endSentence(reason)} ${firstCapturesWait(db, workspace)}Tasks in workspace ${workspace} stay off the ${harness} route until this is repaired; ` +
          `other Harnesses in this workspace and ${harness} in other workspaces keep running. ` +
          "Repair the checkout as described above, then answer — the board re-runs the " +
          `${harness} check on workspace ${workspace} before it accepts the answer, and refuses it while ` +
          "the check still fails. Any answer text is kept as a repair note.",
        completion_criteria: `the ${harness} containment in workspace ${workspace} is repaired by hand`,
      };
    },
  },
  {
    // ADR 0448 決定7: agent と workspace の組だけを止める。
    kind: "skillInjection",
    scope: "pair",
    prose: (value: string | null, reason: string): QuarantineProse => {
      const { agent, workspace } = parseAgentWorkspacePair(value!);
      const title = `Required skills for ${agent} are missing in workspace ${workspace}`;
      return {
        title,
        purpose: `${endSentence(reason)} Pickup for this agent in this workspace waits for the check to pass.`,
        completion_criteria: "the board can inject all required skills for this pair",
        question: [{ title, options: ["recheck"], recommendation: "recheck" }],
      };
    },
  },
  {
    // ADR 0453 決定5: workspace のエントリの不正な宣言。registry は読めるまま、その組だけを止める(skillInjection と違い、面接室の木も)
    kind: "workspaceDeclaration",
    scope: "pair",
    prose: (value: string | null, reason: string): QuarantineProse => {
      const { agent, workspace } = parseAgentWorkspacePair(value!);
      const title = `The registry entry of workspace ${workspace} is invalid, so ${agent} is stopped there`;
      return {
        title,
        purpose:
          `${endSentence(reason)} Pickup for this agent in this workspace waits until the entry is fixed. ` +
          `Fix ${workspace} in the registry's workspaces.yaml, in the settings tab or by hand, then choose \`recheck\`.`,
        completion_criteria: `the registry entry of workspace ${workspace} is valid`,
        question: [{ title, options: ["recheck"], recommendation: "recheck" }],
      };
    },
  },
  {
    // 行の拒否(GLOSSARY.md / ADR 0184)。値は `tableRowValue` の綴り。文面は原因を断言しない(決定1)——
    // 例外は CLI の版の古さで、構造化された証拠が区別するので原因を名指す(ADR 0187 決定3)。原因は値に
    // 入れない: 鍵は (provider, model) で、別の原因の2度目の観測は何も足さず文面は最初の原因のまま(ADR 0366 決定1)
    kind: "tableRow",
    scope: "row",
    prose: (value: string | null, reason: string, refusalCause?: RowRefusalCause): QuarantineProse => {
      const { provider, model } = parseTableRowValue(value!);
      const row = `${provider} / ${model}`;
      const [why, keepRow] =
        refusalCause === "cli_version_too_old"
          ? [
              "This board's Claude Code CLI is older than this model requires, so the " +
                `${provider} provider refused the model id \`${model}\` on this board.`,
              "To keep this row, update tidepool to a version that supports this model, then answer",
            ]
          : [
              `The ${provider} provider refused the model id \`${model}\` on this board — ` +
                "with this CLI version and this account. The board does not know why.",
              "If the model id is right, update tidepool or restore the account, then answer",
            ];
      return rowQuarantineProse(
        row,
        `${reason}. ${why} This row is out of pickup and Board calls while this stands; ` +
          "other rows keep running.\n\nRepair one of two ways:\n\n" +
          "1. Fix the table: in the settings tab, change this row's model or delete the row. " +
          "This question then closes on its own.\n" +
          `2. ${keepRow} — the board checks this model id again before it accepts the answer.`,
      );
    },
  },
  {
    // 行の effort の Quarantine(ADR 0218 決定2)。値は `tableRowEffortValue` の綴りで、資源の単位は行
    kind: "tableRowEffort",
    scope: "row",
    prose: (value: string | null, reason: string): QuarantineProse => {
      const { provider, model, effort } = parseTableRowEffortValue(value!);
      return TABLE_ROW_EFFORT_PROSE[tableRowEffortTrigger(provider)](`${provider} / ${model} / ${effort ?? "no effort"}`, reason);
    },
  },
  {
    // 行でない Interview の対象の拒否(ADR 0199 決定4、issue #1410)。値は `tableRowValue` の綴りで、鍵は (provider, model)。
    // 資源には数えない(回答が修理の確認とは限らない)—— 止めるのは鍵に当たる pin の子だけで、scheduler の候補の口が外す。
    // 原因は断言しない(ADR 0184 決定1)、CLI の版の古さだけは名指す(ADR 0187 決定3)
    kind: "interviewTarget",
    scope: "target",
    prose: (value: string | null, reason: string, refusalCause?: RowRefusalCause): QuarantineProse => {
      const { provider, model } = parseTableRowValue(value!);
      const [why, keep] =
        refusalCause === "cli_version_too_old"
          ? [
              `This board's Claude Code CLI is older than this model requires, so the ${provider} provider refused the model id \`${model}\` on this board.`,
              "update tidepool to a version that supports this model first",
            ]
          : [
              `The ${provider} provider refused the model id \`${model}\` on this board — with this CLI version and this account. The board does not know why.`,
              "if the model id is right, update tidepool or restore the account first",
            ];
      return targetRefusalProse(`${provider} / ${model}`, reason, why, keep, "the board checks this model id again before it accepts the answer");
    },
  },
  {
    // 同じ question の effort の鍵(ADR 0218 決定2): Codex の一覧がその model にこの effort を広告しない。値は `tableRowEffortValue` の綴り
    kind: "interviewTargetEffort",
    scope: "target",
    prose: (value: string | null, reason: string): QuarantineProse => {
      const { provider, model, effort } = parseTableRowEffortValue(value!);
      return targetRefusalProse(
        `${provider} / ${model} / ${effort ?? "no effort"}`,
        reason,
        "This board's model list does not advertise this effort for this model — with this Codex CLI version and this account. The board does not know why.",
        "if the effort is right, update tidepool or restore the account first",
        "the board reads the model list again and accepts the answer only if it advertises this effort for this model",
      );
    },
  },
] as const satisfies ReadonlyArray<{
  kind: string;
  /** 止まる範囲: 盤面全体 / その workspace のタスク / 値が指す assignee 群のタスク /
   *  表の行(selector が表から外す。タスクも entry も止めないので `quarantineStops` に入らない)/
   *  (Harness, workspace) の組(その workspace の task の候補から、その Harness の行だけを外す)/
   *  行でない Interview の対象(鍵に当たる pin の子の候補を外す。資源ではない)/ 何も止めない(続く poll の失敗、ADR 0294 決定2 ・
   *  続く remote の側の失敗、ADR 0553 決定9・gh の版、ADR 0402 決定3・保護ブランチの CI の赤、ADR 0535 決定1)。 */
  scope: "board" | "workspace" | "assignees" | "row" | "pair" | "target" | "none";
  /** entry 経路(ADR 0110 決定3)で値が外す Provider —— 「その Provider では走れない」
   *  種類だけが持つ。agent 名ではなく entry を外すので `QuarantineResolvers` とは別の写像。 */
  excludesProviders?: (values: string[]) => Provider[];
  /** `cause` は `tableRow` だけが読む行の拒否の証拠の種類。`db` は workspace の行だけが読む(面接室か、その repo があるか)。 */
  prose: (value: string | null, reason: string, cause: RowRefusalCause | undefined, db: Db) => QuarantineProse;
}>;

export type QuarantineKind = (typeof QUARANTINES)[number]["kind"];

/** 解除の門(ADR 0137 決定5): kind → 受理の直前に撃ち直す検査。不成立なら理由つきで
 *  投げる。合成 root が組み、その kind の検査が無い盤面では回答を拒む。`answer` は回答の文 —— workspace の検査(ADR 0373 決定2)と
 *  取り分の停止の検査(ADR 0477 決定6)だけが読み、選択肢で盤面の行為を選ぶ。`origin` は回答が届いた面(ADR 0371 決定8)—— 取り込みの event が回答者として残す(spec #3273 の識別子の表 / pin A5)。盤面が書いたことを応答で言う検査は `notice` を返す。
 *  執行が書き込みより先に commit する検査は確認を返し、回答の書き込みと同じ同期区間で条件を読み直す。
 *  資源を検証する検査は返さない —— 資源を確かめるだけで書き込みより先に commit する執行が無く、読み直す条件が立たない(ADR 0343 決定1)。
 *  `withAnswer` は回答の書き込みと同じ transaction の中で、答えた question の id を受けて撃つ段 —— 投げれば回答ごと巻き戻る(面接室の Quarantine の受理、ADR 0385 決定3・6)。 */
export type QuarantineChecks = Partial<Record<QuarantineKind, (
  value: string | null, answer: string | undefined, origin: EventOrigin, questionId?: string,
) => Promise<void | (() => void) | { notice?: string; withAnswer?: (questionId: string) => void; afterCommit?: () => void }>>>;

/** kind → 値の集合を agent 名の集合へ写す resolver。合成 root が registry から組む(この module は registry を読まない、ADR 0041)。
 *  無い kind の値は誰も止めない。 */
export type QuarantineResolvers = Partial<Record<QuarantineKind, (values: string[]) => string[]>>;

/** task そのものを外す停止を持つ種類(Provider / Harness の種類は entry を外す)。この範囲の行を表に足すと、`TASK_STOPS` に足すまで typecheck が落ちる。 */
type TaskStopKind = Extract<(typeof QUARANTINES)[number], { scope: "workspace" | "pair" } | { kind: "agent" | "workerAllotment" }>["kind"];

/** 停止の値 → どの範囲を外すかと、理由が名指す資源(ADR 0137 決定6 / ADR 0543 決定1)。 */
const TASK_STOPS: { [Kind in TaskStopKind]: (value: string) => TaskStop<Extract<QuarantineSubject, { quarantine: Kind }>> | undefined } = {
  // 盤面全体の停止は行の性質ではない(ADR 0068 決定4)が、停止が握る task は自分の session がそれを立てたという行に固有の事情を持つ
  workerAllotment: (value) => {
    const { task_id, resource } = parseAllotmentStopValue(value);
    return task_id === undefined ? undefined : { scope: "task", name: task_id, by: { quarantine: "workerAllotment", resource } };
  },
  workspace: (workspace) => ({ scope: "workspace", name: workspace, by: { quarantine: "workspace", workspace } }),
  agent: (agent) => ({ scope: "agent", name: agent, by: { quarantine: "agent", agent } }),
  workspaceContainment: (value) => {
    const { harness, workspace } = parseWorkspaceContainmentValue(value);
    return { scope: "first_capture", name: workspace, by: { quarantine: "workspaceContainment", harness, workspace } };
  },
  skillInjection: (value) => {
    const pair = parseAgentWorkspacePair(value);
    return { scope: "injection_pair", ...pair, by: { quarantine: "skillInjection", ...pair } };
  },
  workspaceDeclaration: (value) => {
    const pair = parseAgentWorkspacePair(value);
    return { scope: "pair", ...pair, by: { quarantine: "workspaceDeclaration", ...pair } };
  },
};

/** ADR 0373 決定13 追記: 基準の行を持つ面接室でない名前の Quarantine が開いている間、行の無い名前の最初の撮りは理由を問わず待つ ——
 *  本文はそれを毎回言う。 */
function firstCapturesWait(db: Db, name: string): string {
  return holdsFirstCaptures(db, name) ? "Workspaces that have not captured a baseline yet also wait until this question is closed. " : "";
}

/** ADR 0137 決定6 / ADR 0368 決定1: 1件の停止の範囲を、開いている停止の集計と同じ表から引く。question が開いているかは見ない。 */
export function quarantineStop(kind: TaskStopKind, value: string): TaskStop<QuarantineSubject>[] {
  const stop = TASK_STOPS[kind](value);
  return stop ? [stop] : [];
}

/** 開いた quarantine が止める task(ADR 0137 決定6)を、立てた question を理由に持つ停止の並びで。
 *  pickup の述語と待っている相手の一覧は、この1つの答えを受け取る。 */
export function quarantineStops(db: Db): TaskStop[] {
  return (Object.keys(TASK_STOPS) as TaskStopKind[]).flatMap((kind) =>
    [...openQuarantineQuestions(db, kind)].flatMap(([value, question_id]) =>
      quarantineStop(kind, value!).map((stop): TaskStop => ({ ...stop, by: { kind: "question", question_id, ...stop.by } })),
    ),
  );
}

/** 直接 cancel の門が読む停止: 上に、Provider / Harness の停止を agent 名へ写したものを足す。門の拒否文は `by` の question を名指す(ADR 0385 決定4)。 */
export function cancelGateStops(db: Db, resolvers: QuarantineResolvers = {}): TaskStop<{ question_id: string }>[] {
  const resolved = QUARANTINES.flatMap((row) =>
    row.scope !== "assignees"
      ? []
      : [...openQuarantineQuestions(db, row.kind)].flatMap(([value, question_id]) =>
          (resolvers[row.kind]?.([value!]) ?? []).map((name) => ({ scope: "agent" as const, name, by: { question_id } })),
        ),
  );
  return [...quarantineStops(db), ...resolved];
}

/** 開いた quarantine が entry 経路で外す Provider を、立てた question を理由に(ADR 0543 決定1)。`excludesProviders` を持つ行を総なめに畳む ——
 *  理由の形に無い種類を足すと typecheck が落ちる。 */
export function quarantineExcludedProviders(db: Db): { provider: Provider; model: null; by: ProviderQuestion }[] {
  return QUARANTINES.flatMap((row) =>
    "excludesProviders" in row
      ? [...openQuarantineQuestions(db, row.kind)].flatMap(([value, question_id]) => {
          const subject = row.kind === "providerAuth" ? { quarantine: row.kind } : { quarantine: row.kind, harness: value! };
          return row.excludesProviders([value!]).map((provider) => ({ provider, model: null, by: { kind: "question" as const, question_id, ...subject } }));
        })
      : [],
  );
}

/** その鍵の開いた確認型 question。NULL の value は `IS` でしか一致しない。 */
export function openQuarantineQuestion(
  db: Db,
  kind: QuarantineKind,
  value: string | null,
): { id: string } | undefined {
  return db
    .prepare(
      `SELECT id FROM tasks
       WHERE question_quarantine_kind = ? AND question_quarantine_value IS ? AND status = 'todo'`,
    )
    .get(kind, value) as { id: string } | undefined;
}

/** その種類で開いている確認型 question の値を登録順に。 */
export function openQuarantineValues(db: Db, kind: QuarantineKind): Array<string | null> {
  return db
    .prepare(
      `SELECT question_quarantine_value FROM tasks
       WHERE question_quarantine_kind = ? AND status = 'todo' ORDER BY rowid`,
    )
    .pluck()
    .all(kind) as Array<string | null>;
}

/** その種類で開いている確認型 question を、値 → question id で登録順に。 */
export function openQuarantineQuestions(db: Db, kind: QuarantineKind): Map<string | null, string> {
  const rows = db
    .prepare(
      `SELECT question_quarantine_value AS value, id FROM tasks
       WHERE question_quarantine_kind = ? AND status = 'todo' ORDER BY rowid`,
    )
    .all(kind) as Array<{ value: string | null; id: string }>;
  return new Map(rows.map((row) => [row.value, row.id]));
}

/** 開いている保護ブランチの CI の question を、値を読んだ形で。 */
export function openProtectedBranchCiQuestions(db: Db): Array<{ id: string; value: string; stop: ProtectedBranchCiStop }> {
  return [...openQuarantineQuestions(db, "protectedBranchCi")].map(([value, id]) => ({ id, value: value!, stop: parseProtectedBranchCiValue(value!) }));
}

/** その workspace の保護ブランチの CI の question —— 開いていれば1枚だけ(ADR 0535 決定1)。 */
export const openProtectedBranchCiQuestion = (db: Db, workspace: string) => openProtectedBranchCiQuestions(db).find(({ stop }) => stop.workspace === workspace);

/** The agent-name generalization of workspace.ts's quarantineWorkspace (ADR
 *  0012 / issue #36): put the repair in front of the human as a 1-choice
 *  Confirmation question (its tasks stay out of the slot while it is open) —
 *  same shape, same "1 resource, at most 1 open question" dedup (GLOSSARY.md's
 *  Quarantine). Lives here rather than in agent.ts because landing.ts calls it
 *  and agent.ts value-imports landing.ts — a cycle ADR 0204 決定1 forbids
 *  (issue #1709). */
export function quarantineAgent(db: Db, agentName: string, cause: unknown, now: Date): ResourceStop {
  return registerResourceStop(db, "agent", agentName, cause instanceof Error ? cause.message : String(cause), now);
}

/** 資源の Quarantine を登録し、止めた資源を返す —— 呼び手が `pickup_stopped` / `session_stopped_by_resource` に刻む(ADR 0274 / ADR 0331 決定9)。 */
export function registerResourceStop(
  db: Db,
  quarantine: ResourceStop["quarantine"],
  value: string | null,
  reason: string,
  now: Date,
): ResourceStop {
  registerQuarantine(db, quarantine, value, reason, now);
  return { quarantine, value, reason };
}

export function holdSkillInjection(db: Db, agent: string, workspace: WorkspaceConfig, error: MissingInjectionSkillsError, pickupEventId: number, now: Date, branch = protectedBranch(workspace)): ResourceStop {
  const value = agentWorkspacePairValue(agent, workspace.name);
  const reason = `${error.message} ${skillInjectionRepair(workspace, branch, error.missing)}`;
  registerQuarantine(db, "skillInjection", value, reason, now, undefined, pickupEventId);
  return { quarantine: "skillInjection", value, reason };
}

/** ADR 0453 決定5: spawn が読んだ registry の workspace の宣言が不正なら、組を止める。面接室の木も止める —— 直す先は出題の head でなく registry である。 */
export function stopInvalidDeclaration(db: Db, agent: string, workspace: WorkspaceConfig, now: Date): ResourceStop | undefined {
  const invalid = invalidDeclarationOf(workspace);
  return invalid === undefined
    ? undefined
    : registerResourceStop(db, "workspaceDeclaration", agentWorkspacePairValue(agent, workspace.name), `Its ${invalid.key} is invalid: ${invalid.reason}`, now);
}

/** ADR 0448 決定7・8: 面接室の欠落は通常の spawn failure、ほかは agent/workspace の組の止まり。 */
export function stopMissingSkillPickup(db: Db, task: Task, agent: string, workspace: WorkspaceConfig, missing: MissingSkills, pickupEventId: number, now: Date): ResourceStop {
  const error = new MissingInjectionSkillsError(missing);
  if (inInterviewRoomTree(db, task)) throw error;
  return holdSkillInjection(db, agent, workspace, error, pickupEventId, now, taskBranch(task.id));
}

/** 面接室の Quarantine の読み口に、面接室を開く未決着の RCA が居る間だけ添える選択肢・その説明・捨てられる done の work(ADR 0385 決定5)。
 *  保存しない —— 表示のたびに記録だけから導き、git を撃たない。question の選択肢・本文・cancel option の列には入れない(Quarantine の行は
 *  cancel option を持たない、ADR 0246 決定3)。回答を受け付けるかは表示に依らず、回答の時点の状態で決まる。居なければ null。 */
export function roomRcaChoice(db: Db, question: Pick<Task, "id" | "question_quarantine_kind" | "question_quarantine_value">): RoomRcaChoice | null {
  const name = question.question_quarantine_value;
  // 読み口は表示用の status を持つ行を渡すので、答えの済みは保存された status で見る
  if (question.question_quarantine_kind !== "workspace" || name === null || getTask(db, name)?.type !== "interview" || getTask(db, question.id)!.status !== "todo") return null;
  const rcas = unsettledOpenersOf(db, name).flatMap((task) => (isRca(db, task.id) ? [task.id] : []));
  if (rcas.length === 0) return null;
  return {
    option: CANCEL_THE_RCAS,
    description: `\`${CANCEL_THE_RCAS}\`: the board cancels, with their unsettled tasks, those of the RCAs ${rcas.join(", ")} whose objects are missing from this room when you answer, and accepts the answer only if every other check passes.`,
    discards: cancelDiscards(db, rcas),
  };
}

/** 取り分の停止は、どの session がどの資源に当たっても1つしか開かない(ADR 0477 決定6)ので、値を鍵に入れない。保護ブランチの CI の question の鍵は、
 *  値のうち workspace の名前だけ(ADR 0535 決定1)。 */
const stopIsOpen = (db: Db, kind: QuarantineKind, value: string | null): boolean => {
  if (kind === "workerAllotment") return openQuarantineValues(db, kind).length > 0;
  if (kind === "protectedBranchCi") return openProtectedBranchCiQuestion(db, parseProtectedBranchCiValue(value!).workspace) !== undefined;
  return openQuarantineQuestion(db, kind, value) !== undefined;
};

/** 唯一の登録口で冪等: 鍵が開いていれば何もしない、閉じていれば確認を1枚立てる(ADR 0366 決定1)—— 呼び手は開いているかを
 *  先に読まない。ある session が開いた停止に当たった事実は session 側の記録が持つ(決定2)。`cause` は文面へ渡す行の拒否の証拠の種類。
 *  封じ込めの破れと観測不能は1つの Harness で両方は開かない(ADR 0537 決定5): 破れは観測不能の question を同じ transaction で閉じて立ち、
 *  破れが開いていれば観測不能は立たない。 */
export function registerQuarantine(
  db: Db,
  kind: QuarantineKind,
  value: string | null,
  reason: string,
  now: Date,
  cause?: RowRefusalCause,
  openedOnEventId?: number,
): void {
  if (stopIsOpen(db, kind, value)) return;
  if (kind === "harnessContainmentUnobservable" && stopIsOpen(db, "harnessContainment", value)) return;
  const row = QUARANTINES.find((r) => r.kind === kind)!;
  const { question, ...prose } = row.prose(value, reason, cause, db);
  db.transaction(() => {
    const { id } = registerTask(
      db,
      {
        type: "question",
        ...prose,
        question: question ?? [
          { title: prose.title, options: [REPAIRED_BY_HAND], recommendation: REPAIRED_BY_HAND },
        ],
        question_kind: { kind: "quarantine", quarantine: kind, value },
        ...(openedOnEventId !== undefined && { opened_on_event_ids: [openedOnEventId] }),
      },
      now,
      BOARD_ACTOR_ID,
      "board",
    );
    const replaced = kind === "harnessContainment" && openQuarantineQuestion(db, "harnessContainmentUnobservable", value);
    if (replaced) settleQuestionAsObserved(db, replaced.id, { kind: "quarantine_replaced", quarantine: "harnessContainmentUnobservable", value, replacement_question_id: id }, now);
  })();
}

/** `remoteFailure` の本文の末尾に足す修復案内の書き出し。本文を書き直しても、ここから後ろは残る。 */
const REPAIR_GUIDANCE = "\n\nWhen the board raised this question, the token broker gave it no token for this repo: ";

/** 開いている question の本文を、今の `reason` で書き直す —— 保護ブランチの CI を待つ PR か、remote の側で落ちている用途が変わったとき。立て直さないので、
 *  通知は送り直されない(ADR 0535 決定5 / ADR 0553 決定9)。 */
export function rewriteQuarantineQuestion(db: Db, kind: "protectedBranchCi" | "remoteFailure", { id, value }: { id: string; value: string }, reason: string): void {
  const { purpose } = QUARANTINES.find((r) => r.kind === kind)!.prose(value, reason, undefined, db);
  const written = getTask(db, id)!.purpose;
  const guidance = kind === "remoteFailure" ? written.indexOf(REPAIR_GUIDANCE) : -1;
  db.prepare("UPDATE tasks SET purpose = ? WHERE id = ?").run(guidance < 0 ? purpose : purpose + written.slice(guidance), id);
}

/** 立てた `remoteFailure` の question に、仲介が token を出せなかった理由つきの案内と、再ログインのコマンドを足す(ADR 0093 決定7・8)。閉じていれば足さない。 */
export function addRemoteFailureRepair(db: Db, id: string, guidance: string): void {
  const repair = `${REPAIR_GUIDANCE}${guidance}\n\nIf the board's GitHub login expired or was revoked, run \`npm run github-login\` on the board host.`;
  db.prepare("UPDATE tasks SET purpose = purpose || ? WHERE id = ? AND status = 'todo'").run(repair, id);
}

/** 検査を撃って立てる種類の共有の手続き: 開いていれば検査を撃たずに止まったと答え
 *  (直っただけでは再開せず、人間の確認回答だけが門)、そうでなければ検査が不成立の
 *  ときだけ登録する(検査の間に取り分の停止が開いたら登録しない)。観測不能は1回だけ撃ち直してから読み、
 *  1回目の間に取り分の停止かこの question が開いていれば撃ち直さない(ADR 0537 決定3)。true は「pickup を止める」。 */
export async function quarantineUnlessClear(
  db: Db,
  kind: QuarantineKind,
  check: () => Promise<ContainmentCapability>,
  now: () => Date,
): Promise<boolean> {
  if (openQuarantineQuestion(db, kind, null)) return true;
  const result = await retriedOnce(kind, check, () => !openAllotmentStop(db) && !openQuarantineQuestion(db, kind, null));
  if (result.available) return false;
  // ADR 0477 決定6: 検査の Board call が取り分に当たれば、開くのはその停止だけ。検査は停止が解けた後の pickup が撃ち直す
  if (openAllotmentStop(db)) return true;
  // ADR 0404 決定1: Quarantine は検査が答えた後に読んだ時刻を持つ
  registerQuarantine(db, kind, null, result.reason, now());
  return true;
}

/** 行でない Interview の対象を Provider が断った(ADR 0199 決定4): 対象を名指す question を立てる(開いていれば何もしない)。
 *  鍵は原因で決まり、一覧が effort を広告しないときだけ (provider, model, effort)(ADR 0218 決定2)。理由は断られた子の Interview を名指す。 */
export function questionRefusedTarget(
  db: Db,
  child: Task,
  refusal: TargetKey & { cause: RowRefusalCause | ListedRefusal["cause"] },
  evidence: string,
  now: Date,
): void {
  // 受験者の root は対象の行から引く(ADR 0267 決定1)
  const root = getTask(db, interviewRootIdOf(db, child)!)!;
  const reason = `Task ${child.id} of Interview "${root.title}" (${root.id}) ${evidence}`;
  if (refusal.cause === "effort_not_advertised") {
    registerQuarantine(db, "interviewTargetEffort", tableRowEffortValue(refusal.provider, refusal.model, refusal.effort), reason, now);
  } else {
    const cause = refusal.cause === "model_not_listed" ? undefined : refusal.cause;
    registerQuarantine(db, "interviewTarget", tableRowValue(refusal.provider, refusal.model), reason, now, cause);
  }
}

/** この対象に当たる開いた question(model の鍵と effort の鍵)。1つでも開いているあいだ、その対象を pin した子は pickup されない。 */
export function refusedTargetQuestions(db: Db, { provider, model, effort }: TargetKey): ProviderQuestion[] {
  const ofModel = openQuarantineQuestion(db, "interviewTarget", tableRowValue(provider, model));
  const ofEffort = openQuarantineQuestion(db, "interviewTargetEffort", tableRowEffortValue(provider, model, effort));
  return [
    ...(ofModel ? [{ kind: "question" as const, question_id: ofModel.id, quarantine: "interviewTarget" as const, model }] : []),
    ...(ofEffort ? [{ kind: "question" as const, question_id: ofEffort.id, quarantine: "interviewTargetEffort" as const, model, effort }] : []),
  ];
}
