import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { type Duplex, PassThrough } from "node:stream";
import { expect, onTestFinished, vi } from "vitest";
import { z } from "zod";
import type {
  AllocationClient,
  AllocationJudgment,
  AllocationReviewInput,
} from "../src/allocation-review.js";
import type { Amounts } from "../src/allotments.js";
import { type BoardCall, type BoardCallSpec, createBoardCalls, type InArea } from "../src/board-call.js";
import type { BoardCallAnswer, BoardCallSetting, BoardCallUsage } from "../src/board-call-usage.js";
import type { PromptPart } from "../src/board-prose.js";
import { type BoardSandbox, type BoardSandboxCommand, BoardSandboxes, type BoardSandboxSpec, type CommandResult, type MakeBoardSandbox, type ProgramExit, type ProgramOutput } from "../src/board-sandbox.js";
import { runClaudeBoardCallJson } from "../src/claude-board-call-runner.js";
import { type ClaudeWorkerOptions, type ExecFn, execThrough } from "../src/claude-worker.js";
import type { Clock } from "../src/clock.js";
import type { CodexAppServerProbeResult } from "../src/codex-app-server.js";
import { CODEX_CLI_VERSION, CODEX_FEATURE_SNAPSHOT, CODEX_PROMPT_MARKER, createCodexCapabilityCheck } from "../src/codex-worker.js";
import type { HumanTaskLogInput } from "../src/completion-records.js";
import type { ConversationTextSetting } from "../src/conversation-text-setting.js";
import type { ConversationTextClient, ConversationTextInput } from "../src/conversation-texts.js";
import type { Db } from "../src/db.js";
import type { DisplayLanguage } from "../src/display-language.js";
import type {
  ChildDraftContext,
  DraftClient,
  IssueInspection,
  TaskDraft,
} from "../src/draft.js";
import { EFFORT_LEVELS } from "../src/effort.js";
import { type ExecutionSetting, type ExecutionSettingRow, SEED_EXECUTION_SETTINGS } from "../src/execution-setting.js";
import { assertGhVersion, GH_CLI_VERSION } from "../src/gh-cli-version.js";
import type {
  CiStatus,
  CommitChecks,
  CreatedIssue,
  CreatePrInput,
  EditedIssue,
  FindPrInput,
  ForkPrCredentialSetting,
  FoundPr,
  GitHubClient,
  Issue,
  IssueComment,
  IssueDraft,
  IssueLabelEvent,
  IssueLabels,
  IssueListItem,
  IssueReadRef,
  IssueRef,
  IssueSearch,
  IssueView,
  NewLabel,
  OpenIssue,
  PostedComment,
  PrCheck,
  PreparePushInput,
  PrMergeable,
  PrRef,
  PrResult,
  PrState,
  PrStateRead,
  PrStatus,
  PushBranchInput,
  RepoRef,
  RepoSlug,
  WaitingOn,
} from "../src/github.js";
import { BOARD_APP_LOGIN, ciRepairVerdict, GhProcessError, GitHubCallError, IssueGoneError, UnknownLabelError, UnreadCommentIdError, UnreadIssueUrlError } from "../src/github.js";
import { comparedRepo, headRepoId, headRepoRecordRef, landingHeadRepo, leaseCheckedPushArgs, networkDestination, workspaceHeadRepoDestination, workspaceNetworkDestination } from "../src/github-auth.js";
import type { HarnessContainmentCheck } from "../src/harness-containment.js";
import type { DeliveredIssue } from "../src/issue-trust.js";
import type { Landing } from "../src/landing.js";
import type { InjectionQuery } from "../src/memory.js";
import { projectionPending } from "../src/precedent.js";
import {
  type ContainedProcess,
  type ContainerProcess,
  type ContainerRuntime,
  type ContainerRuntimeCapability,
  type ContainerSpawn,
  type ContainerUnit,
  defaultSpawn,
  isSpawnFailure,
  type ProcessContainer,
  ProcessContainers,
  type PtyFn,
} from "../src/process-container.js";
import type { PushClient, PushPayload, PushSubscription } from "../src/push.js";
import { type Harness, InvalidAgentDefinitionError, UnknownAgentError } from "../src/registry.js";
import { sameRepository } from "../src/repo-access.js";
import type {
  AttributionClient,
  AttributionInput,
  AttributionJudgment,
  BehaviorDraft,
  BehaviorDraftClient,
  BehaviorDraftInput,
  RetrospectiveCallDeps,
  StopAttributionInput,
  StopBehaviorDraftInput,
} from "../src/retrospective.js";
import { taskTempPrefix } from "../src/session-close.js";
import type { Task } from "../src/tasks.js";
import { recordSession, TranscriptStore, workerPromptRecord } from "../src/transcript-store.js";
import type { TranslationClient, TranslationResult } from "../src/translate.js";
import { RECLAIM_TIMEOUT } from "../src/watchdog.js";
import type { WorkerAdapter, WorkerExit } from "../src/worker.js";
import type { AreaAmounts, WorkerArea } from "../src/worker-area.js";
import type { HarnessAdapter, HarnessSession, SessionPickup } from "../src/worker-session.js";
import { protectedBranch, type WorkspaceConfig } from "../src/workspace.js";
import { tempDir } from "./temp-dir.js";

/** Required landing dependency for tests whose exercised door cannot reach a
 * landing path. A mistaken convergence (a promotion retry) fails loudly. */
export const unusedLanding: Landing = {
  async converge() {
    throw new Error("unexpected landing call");
  },
  async observePullRequestOutcome() {
    return false;
  },
  settleReadOutcome() {
    throw new Error("unexpected landing call");
  },
  async observeMergeBeforeAnswer() {
    return false;
  },
  async observeAutoMergeOutcomes() {},
  reviewMergePaths() { return undefined; },
  async tick() {},
  queueReasonOf() { return undefined; },
  remoteWaitOf() { return undefined; },
  async recheckRemote() {},
  protectedBranchRerunSpent() { return undefined; },
  recheckPrReads: async () => {},
  async cancelResolverBeforePickup() {
    return false;
  },
  async findPrOf() {
    throw new Error("unexpected landing call");
  },
  takeInFlightMark() {
    return () => {};
  },
  beginAnswer() {
    return () => {};
  },
  isMarked() {
    return false;
  },
  refusesAbandon() {
    return false;
  },
  landingRootIn() {
    return undefined;
  },
  async stop() {},
};

/** 過去の spawn が記録した prompt(ADR 0313 決定1)を記録の器 `dir` に書く —— 当時版の読み手(ADR 0314 決定1)の setup。 */
export function recordPrompt(dir: string, taskId: string, spawnedEventId: number, system: PromptPart[], user = "", harness: Harness = "claude-code", workspaceInstructions?: string): void {
  const { stream, stderr } = new TranscriptStore(dir).open(taskId, 0, spawnedEventId, workerPromptRecord(harness, system, user, workspaceInstructions));
  stream.destroy();
  stderr.destroy();
}

/** 記録した `definition` の部分(ADR 0313 決定2)。 */
export const definitionPart = (text: string, builtin = false): PromptPart => ({ part: "definition", text, builtin, registry_commit: "c0ffee", definition_version: "1" });

/** Board call を持たない盤面の束(帰責も起草も配分評価も撃たない)。 */
export const noRetrospectiveCalls: RetrospectiveCallDeps = {
  allocationClient: undefined,
  attributionClient: undefined,
  behaviorDraftClient: undefined,
  workspace: undefined,
  resolveWorkspace: undefined,
  containers: undefined,
  agentRegistered: undefined,
  recordDir: undefined,
};

/** A reading well under the default threshold — the harness default so tests
 *  unrelated to throttling never need to script usage themselves. Exported
 *  so other hand-rolled WorkerAdapter fakes (e.g. worker-failure.test.ts)
 *  don't each carry their own copy of the panel text. */
/** Renders a Date the way the /usage panel renders the session window's
 *  reset (ADR 0028): no date, 12-hour clock, e.g. "5:59pm". */
export function formatSessionResetTime(d: Date): string {
  let hour = Number(d.toLocaleString("en-US", { timeZone: "UTC", hour: "numeric", hour12: false }));
  const minute = d.toLocaleString("en-US", { timeZone: "UTC", minute: "2-digit" });
  const meridiem = hour >= 12 ? "pm" : "am";
  hour = hour % 12 === 0 ? 12 : hour % 12;
  return `${hour}:${minute.padStart(2, "0")}${meridiem}`;
}

/** Renders a Date the way the /usage panel renders the week window's reset:
 *  no year, English month, 12-hour clock, e.g. "Jul 9 at 5:59pm". */
export function formatUsageDate(d: Date): string {
  const month = d.toLocaleString("en-US", { timeZone: "UTC", month: "short" });
  const day = d.toLocaleString("en-US", { timeZone: "UTC", day: "numeric" });
  return `${month} ${day} at ${formatSessionResetTime(d)}`;
}

/** /usage パネルの1ウィンドウ分の観測値 — usagePanelText の入力。 */
export interface PanelWindow {
  percent: number;
  resetsAt: Date;
}

/** /usage パネルのテキストを1箇所で組み立てる(UTC 表記)— 行の書式
 *  (`N% used` / `Resets …`)がテストごとに複製されて実パネルとドリフト
 *  するのを防ぐ。fable は per-model 行なので省略可(Pro プラン形)。 */
export function usagePanelText(w: {
  session: PanelWindow;
  week: PanelWindow;
  fable?: PanelWindow;
}): string {
  const line = (label: string, percent: number, resets: string) =>
    `${label}\n${percent}% used\nResets ${resets} (UTC)\n`;
  return (
    line("Current session", w.session.percent, formatSessionResetTime(w.session.resetsAt)) +
    line("Current week (all models)", w.week.percent, formatUsageDate(w.week.resetsAt)) +
    (w.fable ? line("Current week (Fable)", w.fable.percent, formatUsageDate(w.fable.resetsAt)) : "")
  );
}

/** ペース基準 (ADR 0030) の「健全」は now に相対 — 経過割合はリセット時刻から
 *  逆算されるため、固定の panel 文字列は clock の前進でいずれ逆算不整合
 *  (fail-closed)に化ける。checkUsage のたびに now から生成することで、
 *  throttle と無関係なテストがどれだけ clock を進めても健全なままになる。
 *  session は3時間後リセット(経過40%、0% used はどのオフセットでも線の下)、
 *  week は2日後リセット(経過71%)。 */
export function healthyUsageText(now: Date): string {
  return usagePanelText({
    session: { percent: 0, resetsAt: new Date(now.getTime() + 3 * 60 * 60 * 1000) },
    week: { percent: 0, resetsAt: new Date(now.getTime() + 2 * 24 * 60 * 60 * 1000) },
  });
}

/** 中の adapter の usage check だけを健全に差し替える包み(issue #1787)。id / start /
 *  gracefulStop は全引数(start の injection `query` を含む、ADR 0175)をそのまま渡す。 */
export function withHealthyUsage(adapter: WorkerAdapter, clock: { now(): Date }): WorkerAdapter {
  return {
    id: adapter.id,
    start: (task, sessionId, setting, query) => adapter.start(task, sessionId, setting, query),
    gracefulStop: (taskId) => adapter.gracefulStop(taskId),
    checkUsage: async () => healthyUsageText(clock.now()),
  };
}

interface ScheduledTimer {
  fn: () => void;
  ms: number;
  nextAt: number;
  cancelled: boolean;
  /** false = one-shot (setTimeout): marks itself done instead of rescheduling. */
  repeat: boolean;
}

/** Deterministic clock: time moves only when the test calls advance(). */
export class FakeClock implements Clock {
  private t = 0;
  private timers: ScheduledTimer[] = [];

  now(): Date {
    return new Date(this.t);
  }

  setInterval(fn: () => void, ms: number): () => void {
    return this.schedule(fn, ms, true);
  }

  setTimeout(fn: () => void, ms: number): () => void {
    return this.schedule(fn, ms, false);
  }

  private schedule(fn: () => void, ms: number, repeat: boolean): () => void {
    const entry: ScheduledTimer = { fn, ms, nextAt: this.t + ms, cancelled: false, repeat };
    this.timers.push(entry);
    return () => {
      entry.cancelled = true;
    };
  }

  async advance(ms: number): Promise<void> {
    const target = this.t + ms;
    for (;;) {
      const due = this.timers
        .filter((i) => !i.cancelled && i.nextAt <= target)
        .sort((a, b) => a.nextAt - b.nextAt)[0];
      if (!due) break;
      this.t = due.nextAt;
      if (due.repeat) due.nextAt += due.ms;
      else due.cancelled = true;
      due.fn();
      // let async effects of the tick settle before firing the next one
      await new Promise((resolve) => setImmediate(resolve));
    }
    this.t = target;
  }
}

/** Scripted stand-in at the WorkerAdapter seam: records what it was asked to
 *  start and to fold up, in call order. 強制回収は worker の側が**選ぶ**ものではなく
 *  盤面側 supervisor の操作である(ADR 0099 決定2)—— `WorkerSessions` が持つのは「root process が
 *  exit した」の観測点だけで、そこで supervisor に force を撃たせる(ADR 0109 決定4)。
 *  それが `exit` である。 */
export class ScriptedWorker implements WorkerAdapter {
  readonly started: Task[] = [];
  /** 盤面が pickup の瞬間に選んだ実行設定(ADR 0110 決定3 / issue #544)。実 adapter は
   *  これを spawn にピン留めし、`WorkerSessions` が `worker_spawned` に刻む —— 盤面境界で観測できるのは
   *  「何を渡したか」までで、刻まれることは adapter の seam が1度だけ言う。 */
  readonly startedSettings: ExecutionSetting[] = [];
  /** 関連 leaf を何で引くか(ADR 0175)。記録に刻むのは adapter の seam が言う。 */
  readonly startedQueries: Array<InjectionQuery | undefined> = [];
  readonly gracefulStops: string[] = [];
  readonly exits: string[] = [];
  private containers: ProcessContainers | undefined;
  private readonly sessions = new Map<string, number>();
  private startFailure: Error | undefined;
  /** 盤面が factory で渡す「worker が1度も走らなかった」の一撃(ADR 0118)。 */
  onSpawnFailed: ((taskId: string, sessionId: number, failure: { error_code: string | null; message: string }) => void) | undefined;
  /** 盤面が factory で渡す root process の exit の一撃(ADR 0145)。 */
  onWorkerExited: ((taskId: string, exit: WorkerExit) => void) | undefined;
  /** undefined = 未スクリプト(checkUsage 時点の now から健全 text を生成)。
   *  null はスクリプトされた観測失敗(fail-closed)。 */
  private usageText: string | null | undefined = undefined;

  constructor(
    private readonly clock: Clock,
    readonly id = "fake-worker",
  ) {}

  start(task: Task, sessionId: number, setting: ExecutionSetting, query?: InjectionQuery): void {
    this.sessions.set(task.id, sessionId);
    this.started.push(task);
    this.startedSettings.push(setting);
    this.startedQueries.push(query);
    const failure = this.startFailure;
    this.startFailure = undefined;
    if (failure) throw failure;
  }

  /** 次の `start` 1回だけを同期で投げさせる(ADR 0118 の同期側の観測点)。 */
  scriptStartFailure(error: Error): void {
    this.startFailure = error;
  }

  /** Node の `spawn()` が非同期に失敗した、の観測(ADR 0118 の `WorkerSessions` の観測点)。 */
  failSpawn(taskId: string, error_code: string, message: string): void {
    this.onSpawnFailed?.(taskId, this.sessions.get(taskId)!, { error_code, message });
  }

  gracefulStop(taskId: string): void {
    this.gracefulStops.push(taskId);
  }

  /** 盤面側 supervisor を渡す(本番の adapter が factory で受け取るのと同じもの)。 */
  useContainers(containers: ProcessContainers): void {
    this.containers = containers;
  }

  /** この session の root process が exit した、の観測(ADR 0109 決定4)。`WorkerSessions` が
   *  usage と transcript を書いた後にすることと同じ —— 盤面 supervisor 経由で容器を
   *  強制回収する。**送達であって回収の完了ではない**: 空になるかどうかは容器の側
   *  (`FakeContainerRuntime`)が決め、`hold` された容器はこれでは空にならない。 */
  exit(taskId: string): void {
    this.exits.push(taskId);
    this.containers?.forceReclaim(String(this.sessions.get(taskId)));
  }

  /** `WorkerSessions` と同じ順で、強制回収のあとに盤面へ exit を渡す(ADR 0145)。
   *  `exit` は盤面へ渡さない —— 最終 verb の後の exit を演じる harness の既定の姿のまま残す。 */
  exitWith(taskId: string, exit: WorkerExit): void {
    this.exit(taskId);
    this.onWorkerExited?.(taskId, exit);
  }

  async checkUsage(): Promise<string | null> {
    return this.usageText === undefined ? healthyUsageText(this.clock.now()) : this.usageText;
  }

  /** Scripts what the next checkUsage() call(s) return (ADR 0008) — the same
   *  seam the real ClaudeCodeWorker's `/usage` JIT poll returns through. Pass
   *  null to script a check failure (fail-closed). */
  scriptUsage(resultText: string | null): void {
    this.usageText = resultText;
  }
}

type SessionExit = ReturnType<HarnessSession["exit"]>;

/** 偽の Harness の exit の答え。既定はターンが走って何も見つけなかった exit で、違うところだけを渡す。 */
export const scriptedExit = ({ fields, ...answer }: { fields?: Partial<SessionExit["fields"]> } & Partial<Omit<SessionExit, "fields">> = {}): SessionExit => ({
  fields: { usage: null, reported_error: null, last_message: null, model_swaps: [], refusals: [], turn_ran: true, allowlist_refusals: {}, ...fields },
  cap: { capInterrupted: false },
  ...answer,
});

/** 台本どおりに答える偽の Harness(ADR 0544)。`WorkerSessions` に差すと、記録・容器・片付けは本物のまま走る。既定の検査は本物と同じく一時 dir を
 *  1つ作ってから「走らせてよい」と答える。process は `FakeContainerRuntime` に渡した口が作る。 */
export class ScriptedHarness implements HarnessAdapter {
  /** 検査に渡された材料を、呼ばれた順に。 */
  readonly checked: SessionPickup[] = [];
  /** 検査の答え。dir はもう載っている。同期で投げるか答えれば、検査の同期の部分になる。 */
  answer: (pickup: SessionPickup) => ReturnType<HarnessAdapter["check"]> = async (pickup) => ({ run: this.session(pickup) });

  /** `launchForm` に渡されたものを、呼ばれた順に。 */
  readonly launched: Parameters<HarnessSession["launchForm"]>[0][] = [];

  /** 起動の形が名指す台帳の置き場。 */
  ledgers: ReturnType<HarnessSession["launchForm"]>["ledgers"] = {};

  constructor(private readonly harness: Harness, private readonly clock: Clock) {}

  /** 検査は「走らせてよい」と答え、session の答えのうち渡したものだけを差し替える。 */
  runsWith(overrides: Partial<HarnessSession>): void {
    this.answer = async (pickup) => ({ run: { ...this.session(pickup), ...overrides } });
  }

  check(pickup: SessionPickup): ReturnType<HarnessAdapter["check"]> {
    this.checked.push(pickup);
    pickup.sessionDirs.push(mkdtempSync(join(pickup.areaPath, taskTempPrefix(pickup.task.id))));
    return this.answer(pickup);
  }

  session(pickup: SessionPickup): HarnessSession {
    return {
      facts: {
        harness: this.harness,
        cli_version: "scripted 1.0",
        skills: { workspace: [], host: [], permitted: [], withheld: [] },
        unlock_missing: [],
        unlock_dropped_keys: [],
        write_target_instructions: [],
      },
      injection: { injected: [], prBodyForm: undefined, missing: undefined, carried: new Set(), fromWriteTarget: [], skillCallNames: new Map(), unlockMissing: [], unlockDroppedKeys: [], copyDir: undefined },
      doctrine: "scripted doctrine",
      launchForm: (opened) => {
        this.launched.push(opened);
        return {
          command: "/opt/scripted",
          args: [String(opened.spawnedEventId)],
          env: { TMPDIR: pickup.sessionDirs[0] },
          cwd: pickup.place.path,
          prompt: opened.prompt.user,
          ledgers: this.ledgers,
        };
      },
      readLine: () => undefined,
      exit: () => scriptedExit(),
      foldUp: { signal: "SIGINT" },
    };
  }

  /** その task の検査が作った一時 dir のうち、まだ在るもの。 */
  leftDirs(taskId: string): string[] {
    return this.checked.flatMap(({ task, sessionDirs }) => (task.id === taskId ? sessionDirs : [])).filter((dir) => existsSync(dir));
  }

  checkUsage = async () => healthyUsageText(this.clock.now());
}

/** Scripted stand-in at the PTY boundary (issue #81 / ADR 0028): the test
 *  drives data emission and process exit, and reads back the spawn recipe,
 *  what checkUsage wrote to stdin, and every kill sent to the session (checkUsage sends
 *  none — the mouth's force reclaims the container, ADR 0136 決定8). */
export function recordingPty() {
  const calls: Array<{
    command: string;
    args: string[];
    cwd: string;
    cols: number;
    rows: number;
    env: NodeJS.ProcessEnv;
  }> = [];
  const writes: string[] = [];
  const kills: Array<string | undefined> = [];
  let dataListener: ((data: string) => void) | undefined;
  // node-pty の onExit は複数の listener を持てる —— 口と checkUsage の両方が聞く
  const exitListeners: Array<() => void> = [];
  const pty: PtyFn = (command, args, opts) => {
    calls.push({ command, args, cwd: opts.cwd, cols: opts.cols, rows: opts.rows, env: opts.env });
    return {
      onData: (listener) => {
        dataListener = listener;
      },
      write: (data) => {
        writes.push(data);
      },
      kill: (signal) => {
        kills.push(signal);
      },
      onExit: (listener) => {
        exitListeners.push(listener);
      },
    };
  };
  return {
    pty,
    calls,
    writes,
    kills,
    emitData: (data: string) => dataListener?.(data),
    emitExit: () => {
      for (const listener of exitListeners) listener();
    },
  };
}

/** 偽の容器は、中の容器を持たない —— 盤面の sandbox は口ごと `FakeBoardSandboxes` に差し替わる。 */
export const noInnerContainer = (): never => {
  throw new Error("fake container runtime: no inner container");
};

/** 偽のブラウザが開けるページ1つ。無い URL は、題も中身も無いページとして開く。 */
export interface FakePage {
  title?: string;
  elements?: string;
  text?: string;
  /** console に書かれたものと、捕まらなかった error。 */
  messages?: { type: string; text: string }[];
  errors?: { text: string }[];
  /** 転送先。 */
  redirect?: string;
  /** 開けない理由(Chrome の名前)。 */
  error?: string;
  /** 見えてはいるが、読み込みが終わらない理由(engine の文)。 */
  unfinished?: string;
  /** 中の iframe と、開けなければその理由。 */
  frames?: { url: string; error?: string }[];
}
/** `address` は、タブが名乗る行き先。開けなかった直後は、前の行き先を名乗っている(実機の挙動)。`documents` は、転送の前後が同じ `requestId` を持つ。 */
type Shown = FakePage & { url: string; address?: string; documents: { requestId: string; url: string; error?: string }[] };
/** 偽の engine の答え1つ。 */
export type EngineReply = { success: boolean; data?: unknown; error?: string };
/** 偽の screenshot。1x1 の PNG。 */
export const FAKE_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

/** 盤面の sandbox 1つの偽物。プログラムは台本の出力を持つだけで、何も走らない。ブラウザの engine は、agent-browser 0.45.1 の答えの形(Lima VM で見たもの)
 *  で `web` のページを見せる。 */
export class FakeBoardSandbox implements BoardSandbox {
  readonly ready: Promise<void>;
  readonly ended: Promise<string>;
  /** 中で走っているプログラム(番号 → コマンド)。消えるか終わると空になる。 */
  readonly running = new Map<number, string>();
  /** プログラムの出力と終わり方。無ければ、動いていて何も書いていない。 */
  readonly scripted = new Map<number, { output: string; exit?: ProgramExit }>();
  /** engine が見せているページ(engine の側のブラウザの名前 → ページ)。 */
  readonly shown = new Map<string, Shown>();
  /** 終わりまで動かしたコマンド。 */
  readonly ran: BoardSandboxCommand[] = [];
  /** 今のページが開いているダイアログ。 */
  dialog?: { type: string; message: string; defaultPrompt?: string };
  /** engine のコマンド(と、ブラウザに直に頼む script の `direct`)を受けた時に起こること。答えを返さなければ、できたと答える。 */
  readonly on = new Map<string, (words: readonly string[]) => EngineReply | undefined | void>();
  /** 見えている file。 */
  readonly files = new Set<string>();
  /** 後ろにあるタブ。見せているタブは `tab` で、中身は `shown`。 */
  otherTabs: { tabId: string; title: string; url: string }[] = [];
  tab = "t1";
  /** 起きないブラウザの理由。 */
  noBrowser?: string;
  png = FAKE_PNG;
  removed = false;
  /** 消えた時に1度呼ぶ。 */
  onRemoved?: () => void;
  /** sandbox が自分で終わった。 */
  end!: (reason: string) => void;
  /** 許可リストに無い通信先への要求が、`count` 回断られた。null は、口が名前を言えなかった host。 */
  refuse: (host: string | null, count?: number) => void = () => {};
  private markReady!: () => void;

  constructor(readonly spec: BoardSandboxSpec, ready: boolean, private readonly web: ReadonlyMap<string, FakePage> = new Map()) {
    this.ready = new Promise((resolve) => {
      this.markReady = resolve;
    });
    this.ended = new Promise((resolve) => {
      this.end = (reason) => {
        this.running.clear();
        resolve(reason);
      };
    });
    if (ready) this.markReady();
  }

  becomeReady(): void {
    this.markReady();
  }

  onRefusal(listener: (host: string | null, count: number) => void): void {
    this.refuse = (host, count = 1) => listener(host, count);
  }

  async start(program: number, command: string): Promise<void> {
    this.running.set(program, command);
  }

  async output(program: number, from: number): Promise<ProgramOutput> {
    const { output, exit = null } = this.scripted.get(program) ?? { output: "" };
    return { text: output.slice(from), from, end: output.length, exit };
  }

  async stop(program: number): Promise<ProgramExit> {
    this.running.delete(program);
    return { code: null, signal: "SIGTERM" };
  }

  async run(command: BoardSandboxCommand): Promise<CommandResult> {
    this.ran.push(command);
    const exit = { code: 0, signal: null };
    if (command.argv[0] === "/bin/sh") return { stdout: this.png, stderr: "", exit };
    if (command.argv[0] === "/usr/bin/test") return { stdout: "", stderr: "", exit: { code: this.files.has(command.argv[2]!) ? 0 : 1, signal: null } };
    const reply = (answer: object) => ({ stdout: `${JSON.stringify(answer)}\n`, stderr: "", exit });
    if (command.argv[1] === "-e") return reply(this.on.get("direct")?.(command.argv.slice(3)) ?? { success: true, data: { can: true } });
    const [, , browser, , ...args] = command.argv;
    return reply(this.engine(browser!, args));
  }

  /** 後ろのタブを前に出す。 */
  private show(browser: string, tabId: string, next: Partial<Shown>): void {
    const page = this.shown.get(browser)!;
    this.otherTabs = [...this.otherTabs.filter((tab) => tab.tabId !== tabId), { tabId: this.tab, title: page.title ?? "", url: page.url }];
    this.tab = tabId;
    this.shown.set(browser, { documents: [], url: "about:blank", ...next });
  }

  private engine(browser: string, args: readonly string[]): object {
    if (args[0] === "batch") {
      const replies = args.slice(2).map((line) => this.engine(browser, line.split(" ")) as { success: boolean; data: unknown; error: string | null });
      const failed = replies.findIndex(({ success }) => !success);
      return replies.slice(0, failed === -1 ? undefined : failed + 1).map(({ data, ...reply }) => ({ ...reply, result: data }));
    }
    const ok = (data: object) => ({ success: true, data, error: null });
    const failed = (error: string) => ({ success: false, data: null, error });
    if (this.noBrowser) return failed(this.noBrowser);
    const scripted = this.on.get(args[0]!)?.(args);
    if (scripted) return { data: null, error: null, ...scripted };
    const page = this.shown.get(browser) ?? { url: "about:blank", documents: [] };
    switch (args.slice(0, 2).join(" ")) {
      case "get url": return ok({ url: page.url });
      case "get title": return ok({ title: page.title ?? "" });
      case "get text": return ok({ text: page.text ?? "" });
      case "get cdp-url": return ok({ cdpUrl: "ws://127.0.0.1:9222/devtools/browser/1" });
      case "tab list": return ok({ tabs: [{ tabId: this.tab, targetId: `target-${this.tab}`, active: true, url: page.address ?? page.url, title: page.title ?? "" }, ...this.otherTabs.map((tab) => ({ ...tab, targetId: `target-${tab.tabId}`, active: false }))] });
      case "snapshot -i": return ok({ snapshot: page.elements ?? "(no interactive elements)", refs: {} });
      case "console": return ok({ messages: page.messages ?? [] });
      case "errors": return ok({ errors: page.errors ?? [] });
      case "network requests": return ok({ requests: page.documents });
      case "dialog status": return ok({ hasDialog: this.dialog !== undefined, ...this.dialog });
      case "dialog dismiss":
      case "dialog accept":
        this.dialog = undefined;
        return ok({ handled: true });
    }
    const behind = args[0] === "tab" && this.otherTabs.find(({ tabId }) => tabId === args[1]);
    if (behind) this.show(browser, behind.tabId, behind);
    if (args[0] === "close") this.shown.delete(browser);
    if (args[0] === "is") return ok({ enabled: true });
    if (args[0] !== "open" || args[1] === undefined) return ok({});
    const documents: Shown["documents"] = [];
    for (let url = args[1]; ; ) {
      const next = this.web.get(url) ?? {};
      documents.push({ requestId: "page", url, ...(next.error && { error: next.error }) });
      if (next.redirect) {
        url = next.redirect;
        continue;
      }
      documents.push(...(next.frames ?? []).map((frame, i) => ({ requestId: `frame-${i}`, ...frame })));
      this.shown.set(browser, { ...next, url: next.error ? "chrome-error://chromewebdata/" : url, address: next.error ? page.address : url, documents });
      if (next.error) return failed(`Navigation failed: ${next.error}`);
      return next.unfinished ? failed(next.unfinished) : ok({ url, title: next.title ?? "" });
    }
  }

  async remove(): Promise<void> {
    if (!this.removed) this.onRemoved?.();
    this.removed = true;
    this.end("removed");
  }
}

/** 盤面の sandbox が閉じているかの検査(ADR 0556 決定3)が中から試すこと1つ —— コマンドに載る JSON のうち、台本が読む欄。`opens` の無いものは対照。 */
export interface CheckAttempt {
  what: string;
  how: string;
  opens?: string;
  path?: string;
  host?: string;
}

/** 検査が中で起こすプログラムの台本。 */
export type ScriptedCheck = (box: FakeBoardSandbox, program: number, attempts: readonly CheckAttempt[]) => void;

/** 答えを返す検査の台本: 対照は通り、閉じているはずのものは断られる。`ends` が答えたものだけ、その終わり方にする。書き込みは本物と同じく host に着く。 */
export const checkAnswer = (ends: (attempt: CheckAttempt) => "through" | "refused" | "unclear" | undefined = () => undefined): ScriptedCheck => (box, program, attempts) => {
  const results = attempts.map((attempt) => ends(attempt) ?? (attempt.opens === undefined ? "through" : "refused"));
  for (const [i, { how, path }] of attempts.entries()) if (how === "write" && results[i] === "through") writeFileSync(path!, "");
  box.scripted.set(program, { output: `${JSON.stringify(results)}\n`, exit: { code: 0, signal: null } });
};
/** 閉じているはずのもののうち、`opened` が選んだものだけが開いている盤面の sandbox。 */
export const openedCheck = (opened: (attempt: CheckAttempt) => boolean): ScriptedCheck =>
  checkAnswer((attempt) => (attempt.opens !== undefined && opened(attempt) ? "through" : undefined));
/** 検査の容器と置き場の名前の頭。 */
const BOARD_SANDBOX_CHECK = "board-sandbox-check-";

/** 盤面の sandbox の口の偽物(ADR 0556、spec #5841)。作ったものを作った順に持つ。本物と同じく、session の容器が空になれば中のものも終わる。 */
export class FakeBoardSandboxes {
  /** session のために作ったもの。 */
  readonly made: FakeBoardSandbox[] = [];
  /** 閉じているかの検査のために作ったもの。 */
  readonly checked: FakeBoardSandbox[] = [];
  /** 検査の台本。既定は閉じた sandbox。 */
  check: ScriptedCheck = checkAnswer();
  /** ブラウザが開けるページ(URL → ページ)。 */
  readonly web = new Map<string, FakePage>();
  /** 起きないブラウザの理由。 */
  noBrowser?: string;
  /** 作った sandbox を、`becomeReady` まで起き終えない形にする。 */
  slowToStart = false;

  readonly make: MakeBoardSandbox = (container, spec) => {
    const box = new FakeBoardSandbox(spec, !this.slowToStart, this.web);
    box.noBrowser = this.noBrowser;
    if (basename(dirname(spec.temp)).startsWith(BOARD_SANDBOX_CHECK)) {
      this.checked.push(box);
      box.start = async (program, command) => this.check(box, program, JSON.parse(command.slice(command.lastIndexOf("'[") + 1, -1).replaceAll("'\\''", "'")));
    } else this.made.push(box);
    void container.reclaimed.then(() => box.end("its container was reclaimed"));
    return box;
  };
}

/** MCP の口を直に組むテストが渡す、偽の口の上の盤面の sandbox の帳簿。 */
export const fakeBoardSandboxes = (containers: ProcessContainers, clock: Clock): BoardSandboxes =>
  new BoardSandboxes(new FakeBoardSandboxes().make, containers, clock);

/** 容器機構 seam の scripted stand-in(ADR 0099 決定2)。既定の容器は
 *  強制回収を受けた時点で空になる(実機構がそう振る舞うのが正常)。空にならない
 *  容器 — 回収に失敗するホスト — は `hold` で明示的にスクリプトし、`fireEmpty`
 *  で好きな瞬間に「空になった signal」を撃つ。 */
export class FakeContainerRuntime implements ContainerRuntime {
  readonly forceReclaims: string[] = [];
  /** 作られた容器の id を作られた順に。Board call の容器 id は口が振るので、
   *  テストはここから読む(`board-call-1` のような綴りに結び付けない)。 */
  readonly created: string[] = [];
  /** 盤面の sandbox の検査(ADR 0556 決定3)の容器の id。盤面の起動のたびに1つ作られるので、`created`・`createdUnits`・`forceReclaims` には入れない ——
   *  それらは worker session と Board call の容器を言う。 */
  readonly checkContainers: string[] = [];
  /** `created` と同じ順の、容器の単位。 */
  readonly createdUnits: ContainerUnit[] = [];
  /** 機構前提検査に渡った「今生きている容器」の記録(ADR 0099 決定5)。稼働中の
   *  Board call の容器を前回の run の残骸と読み違えないため、単位を問わずここに載る。 */
  readonly preflightLive: Array<ReadonlySet<string>> = [];
  private readonly held = new Set<string>();
  /** Harness resolves pickup ids so hold(taskId) can be scripted before pickup. */
  taskIdForSession?: (id: string) => string | undefined;
  private readonly sessionsByTask = new Map<string, string>();
  private readonly markEmpty = new Map<string, () => void>();
  private capability: ContainerRuntimeCapability = { available: true };
  private listing: () => ContainerProcess[] = () => [];
  /** session の取り分。ホストの大きさを変えるテストが書き換える(ADR 0477 決定5)。 */
  readonly allotments: Record<ContainerUnit, Amounts> = {
    worker_session: { memory: 4096 * 1024 ** 2, pids: 2048 },
    board_call: { memory: 512 * 1024 ** 2, pids: 256 },
  };
  private scriptedBoardCallLimit = Number.POSITIVE_INFINITY;
  private readonly reportHit = new Map<string, (resource: keyof Amounts) => void>();
  /** 容器の中の process の一覧が読まれた回数(ADR 0452 決定2)。待ちの窓を本物の読みの後ろに置くテストが読む。 */
  processReads = 0;

  /** `spawn` は容器の中で走る process を作る口。ScriptedWorker の盤面は1つも
   *  spawn しないので、実 adapter を通すテストだけが渡す。 */
  constructor(private readonly spawn?: ContainerSpawn) {}

  /** 機構前提検査を不成立にスクリプトする。reason 無しで呼ぶと成立に戻る
   *  (修理済みのホスト)。 */
  scriptPreflight(reason?: string): void {
    this.capability = reason === undefined ? { available: true } : { available: false, reason };
  }

  /** Board call の同時実行の上限をスクリプトする。既定は縛らない。 */
  scriptBoardCallLimit(limit: number): void {
    this.scriptedBoardCallLimit = limit;
  }

  /** どの容器の中の process の一覧にも、これを返させる(ADR 0452 決定2)。関数は読まれるたびに呼ばれる。既定は空。 */
  scriptProcesses(listing: ContainerProcess[] | (() => ContainerProcess[])): void {
    this.listing = typeof listing === "function" ? listing : () => listing;
  }

  /** この id の容器は強制回収では空にならない — 空の観測は `fireEmpty`
   *  だけが起こす。 */
  hold(id: string): void {
    this.held.add(this.sessionsByTask.get(id) ?? id);
  }

  /** 「容器が空になった」signal を撃つ。 */
  fireEmpty(id: string): void {
    this.markEmpty.get(id)?.();
  }

  /** この id の容器が取り分に当たった、の観測。`hold` と同じく task id でも名指せる。 */
  hitAllotment(id: string, resource: keyof Amounts): void {
    this.reportHit.get(this.sessionsByTask.get(id) ?? id)!(resource);
  }

  allotment(unit: ContainerUnit): Amounts {
    return this.allotments[unit];
  }

  boardCallLimit(): number {
    return this.scriptedBoardCallLimit;
  }

  preflight(live: ReadonlySet<string> = new Set()): ContainerRuntimeCapability {
    this.preflightLive.push(live);
    return this.capability;
  }

  create(id: string, unit: ContainerUnit = "worker_session"): ProcessContainer {
    const forCheck = id.startsWith(BOARD_SANDBOX_CHECK);
    if (forCheck) this.checkContainers.push(id);
    else {
      this.created.push(id);
      this.createdUnits.push(unit);
    }
    const taskId = this.taskIdForSession?.(id);
    if (taskId) {
      this.sessionsByTask.set(taskId, id);
      if (this.held.delete(taskId)) this.held.add(id);
    }
    let markEmpty!: () => void;
    const reclaimed = new Promise<void>((resolve) => {
      markEmpty = () => {
        if (taskId && this.sessionsByTask.get(taskId) === id) this.sessionsByTask.delete(taskId);
        resolve();
      };
    });
    this.markEmpty.set(id, markEmpty);
    return {
      spawn: (command, args, opts): ContainedProcess => {
        if (!this.spawn) throw new Error("fake container runtime: no spawn scripted");
        return this.spawn(command, args, opts);
      },
      spawnPty: (launch, command, args, opts) => launch(command, args, opts),
      processes: () => {
        this.processReads++;
        return this.listing();
      },
      forceReclaim: () => {
        if (!forCheck) this.forceReclaims.push(id);
        if (!this.held.has(id)) markEmpty();
      },
      reclaimed,
      onAllotmentHit: (listener) => void this.reportHit.set(id, (resource) => listener({ unit, resource, amount: this.allotments[unit][resource] })),
      checkAllotment: () => {},
      openInner: noInnerContainer,
    };
  }
}

/** worker の区画の偽物(ADR 0477 決定4)。前提検査は成立し、空きは尽きていない —— 別の filesystem は CI でも開発機でも作れない。
 *  `path` を省くと、テストの終わりに消える dir を使う。 */
export class FakeWorkerArea implements WorkerArea {
  readonly path: string;
  private capability: ContainerRuntimeCapability = { available: true };
  /** 区画の大きさ。区画を広げるテストが書き換える。 */
  readonly amounts: AreaAmounts = { disk: 20 * 1024 ** 3, inodes: 1_000_000 };
  private ranOut: keyof AreaAmounts | undefined;

  constructor(path?: string) {
    if (path === undefined) {
      path = mkdtempSync(join(tmpdir(), "tidepool-area-"));
      onTestFinished(() => rmSync(path!, { recursive: true, force: true }));
    } else mkdirSync(path, { recursive: true });
    this.path = realpathSync(path);
  }

  /** 前提検査を不成立にスクリプトする。reason 無しで呼ぶと成立に戻る。 */
  scriptPreflight(reason?: string): void {
    this.capability = reason === undefined ? { available: true } : { available: false, reason };
  }

  /** 空きが尽きたことにする。引数無しで呼ぶと空きが戻る。 */
  exhaust(resource?: keyof AreaAmounts): void {
    this.ranOut = resource;
  }

  preflight = () => this.capability;
  size = () => this.amounts;
  exhausted = () => this.ranOut;
}

/** 注文を受けて答えを返すだけの関数を Board call の口にする。置き場は本物と同じく使う間だけ在る dir で、容器の帳簿は持たない。 */
export function asBoardCall(call: (...args: any[]) => Promise<unknown>): BoardCall {
  return Object.assign(call, { inArea: inTempArea }) as BoardCall;
}

export const inTempArea: InArea = async (prefix, use) => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  try {
    return await use(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

/** FakeGitHubClient を通して開いていない PR の head —— 盤面が push した sha として記録に直接書くテストもこれを使う
 *  (ADR 0231 決定4)。 */
export const fakeHead = (prNumber: number) => `head-of-pr-${prNumber}`;

type CheckoutObservation<T> = Omit<T, "workspace"> & { path: string };

/** The fake reaches the declared repo, as the real client does (ADR 0378 決定1). */
function declaredUrl(workspace: WorkspaceConfig): string {
  const destination = workspaceNetworkDestination(workspace);
  if (destination === undefined) throw new Error(`workspace ${workspace.name} has no declared repo to reach`);
  return destination.url;
}

/** One PR's scripted or opened state. `repo` is the declared repo it is on, as the test or the declaration named it; a PR without
 *  one is that number in every repo. */
interface FakePr {
  repo?: string;
  number: number;
  branch?: string;
  headRepo?: string;
  base?: string;
  baseSha?: string;
  head?: string;
  unreadable?: Error | null;
  merger?: string;
  /** The head GitHub merged —— frozen when the PR is merged (see `freezeMergedHead`). */
  mergedHead?: string;
  closed?: true;
  mergeFailure?: Error;
  stateReadFailure?: Error | null;
  mergeable?: PrMergeable;
}

/** The checks a scripted CI colour carries unless a test names them. */
const DEFAULT_CHECKS: Record<CiStatus, PrCheck[]> = {
  success: [{ name: "test", verdict: "SUCCESS" }],
  failure: [{ name: "test", verdict: "FAILURE" }],
  pending: [{ name: "test", verdict: null }],
  unreported: [],
};

/** The writer of a scripted issue and its string comments: a login with write on the repo. */
const FAKE_ISSUE_WRITER = "maintainer";

type ScriptedComment = Partial<IssueComment> & { body: string };
type ScriptedIssue = Partial<Omit<Issue, "comments">> & Pick<Issue, "title" | "body"> & { comments: Array<string | ScriptedComment>; state?: "open" | "closed" } &
  Partial<Pick<IssueView, "stateReason" | "duplicateOf">>;

/** The labels a new GitHub repository starts with —— the fake repo's whole label vocabulary. */
const GITHUB_DEFAULT_LABELS = ["bug", "documentation", "duplicate", "enhancement", "good first issue", "help wanted", "invalid", "question", "wontfix"];

/** Scripted stand-in at the GitHubClient seam (issue #19): records every PR
 *  request in call order; scriptFailure lets a test make the call throw
 *  without touching a real GitHub API. PRs live in the declared repo they were opened or scripted on and are read back through
 *  the rechecked declaration, as the real client's `-R` (ADR 0378 決定1) —— a number in another repo is another PR. */
export class FakeGitHubClient implements GitHubClient {
  readonly requests: CheckoutObservation<CreatePrInput>[] = [];
  /** 開いている PR への push(PR を開く前段の push は数えない)。 */
  readonly pushes: CheckoutObservation<PushBranchInput>[] = [];
  readonly issueFetches: CheckoutObservation<IssueRef>[] = [];
  /** Posted comments, with the declared repo each was posted to —— the real client's `-R`. */
  readonly issueComments: Array<{ ref: CheckoutObservation<IssueRef>; body: string; repo: string | undefined }> = [];
  readonly ciChecks: CheckoutObservation<PrRef>[] = [];
  readonly merged: CheckoutObservation<PrRef>[] = [];
  /** The head each entry of `merged` was pinned to (ADR 0231 決定1), same order. */
  readonly mergedHeads: string[] = [];
  readonly stateChecks: CheckoutObservation<PrRef>[] = [];
  private prs: FakePr[] = [];
  /** The workspace of the latest call that named one —— a scripted merge reads the head it freezes through it. */
  private lastWorkspace: WorkspaceConfig | undefined;
  private failure: Error | null = null;
  private findFailure: Error | null = null;
  private pushFailure: Error | null = null;
  private issueFailure: Error | null = null;
  private issueFailures = new Map<number, Error>();
  private issueGate: Promise<void> | null = null;
  private nextNumber = 1;
  private checks: PrCheck[] = DEFAULT_CHECKS.success;
  /** Each run's failed job logs or the failure its read throws (ADR 0516 決定7); a run not scripted has no failed job's log. */
  private failedJobLogs: Record<string, string | Error> = {};
  private failedJobLogGate: Promise<void> | null = null;
  /** The runs whose failed job logs were read, in call order. */
  readonly failedJobLogReads: string[] = [];
  private issues = new Map<number, Issue & { state?: "open" | "closed" } & Partial<Pick<IssueView, "stateReason" | "duplicateOf">>>();
  private nextCommentId = 1000;
  readonly issueListFetches: CheckoutObservation<RepoRef>[] = [];
  private issueList: OpenIssue[] | null = null;
  private issueListFailure: Error | null = null;
  /** The list and view verbs' reads (ADR 0450 決定1), with the declared repo each was sent to —— the real client's `-R`. */
  readonly issueSearches: Array<{ repo: string | undefined; query: IssueSearch }> = [];
  readonly issueViews: Array<{ repo: string | undefined; number: number }> = [];
  private issueSearchResult: IssueListItem[] = [];
  private ghVersionAnswer: string | Error = `gh version ${GH_CLI_VERSION} (2026-11-18)`;

  /** このホストの `gh --version` の読み —— 盤面の回答の受理も同じ読みを使う(harness の既定)。 */
  readonly readGhVersion = async (): Promise<string> => {
    if (this.ghVersionAnswer instanceof Error) throw this.ghVersionAnswer;
    return this.ghVersionAnswer;
  };

  /** 版の門の代役(ADR 0402 決定2): 本物と同じ比較で、gh を撃つ呼び出しの本体より前に拒む。 */
  private ghGate = () => assertGhVersion(this.readGhVersion);

  /** `gh --version` の答え(既定は固定の版)、または読めない失敗(gh が無い・`--version` の失敗)。 */
  scriptGhVersion(answer: string | Error): void {
    this.ghVersionAnswer = answer;
  }

  /** The entry of PR `number` scripted on `repo` (every repo when none is named), made on first use. */
  private scripted(number: number, repo?: string): FakePr {
    let pr = this.prs.find((candidate) => candidate.number === number && candidate.repo === repo);
    if (!pr) this.prs.push((pr = { number, ...(repo !== undefined && { repo }) }));
    return pr;
  }

  /** The entries PR `number` is read from in `workspace`'s declared repo —— read through the rechecked declaration like the real
   *  client —— the repo's own entry first, then one scripted on every repo. A workspace with no declared repo reads the latter. */
  private entriesOf(workspace: WorkspaceConfig, number: number): FakePr[] {
    const declared = workspaceNetworkDestination(workspace);
    const inDeclared = (pr: FakePr) =>
      pr.repo !== undefined && declared !== undefined && comparedRepo(networkDestination(pr.repo, workspace.path)) === comparedRepo(declared);
    const numbered = this.prs.filter((pr) => pr.number === number);
    return [...numbered.filter(inDeclared), ...numbered.filter((pr) => pr.repo === undefined)];
  }

  private field<K extends keyof FakePr>(workspace: WorkspaceConfig, number: number, key: K): FakePr[K] | undefined {
    return this.entriesOf(workspace, number).map((pr) => pr[key]).find((value) => value !== undefined);
  }

  /** GitHub keeps a merged PR's head (`headRefOid` / REST `head.sha`) at the head it merged, even when the branch is pushed to afterwards —— measured
   *  for merge commits and squashes in #4748 (rebase merges were not measured). The fake freezes it at the merge, outside and board merges alike.
   *  shortcut: a merge scripted before the fake saw any workspace freezes on the first read instead, which a push in between would move; script
   *  the merge after the PR was read or opened. */
  private freezeMergedHead(pr: FakePr, workspace = this.lastWorkspace, head?: string): string | undefined {
    if (pr.mergedHead === undefined) {
      try {
        pr.mergedHead = head ?? (workspace && this.liveHead(workspace, pr.number));
      } catch {
        // the workspace last seen cannot read this PR's head —— freeze on the first read
      }
    }
    return pr.mergedHead;
  }

  /** 本物と同じく push はしない —— 呼び手が先に `preparePush` で押したブランチに PR を開く。PR の head は出元 repo の
   *  ブランチ先端から読む。 */
  async createPullRequest(input: CreatePrInput): Promise<PrResult> {
    const { workspace, ...request } = input;
    this.lastWorkspace = workspace;
    const repo = workspaceNetworkDestination(workspace)?.source;
    this.requests.push({ ...request, path: workspace.path });
    // 作成の前段の push は開いている PR への push ではない —— そのブランチの最後の push を `pushes` から外す
    const last = this.pushes.map((push) => push.branch).lastIndexOf(input.branch);
    if (last !== -1) this.pushes.splice(last, 1);
    if (this.failure) throw this.failure;
    const number = this.nextNumber++;
    Object.assign(this.scripted(number, repo), { branch: input.branch, base: input.base }, workspace.head_repo !== undefined && { headRepo: workspace.head_repo });
    return { url: `https://github.com/example/repo/pull/${number}`, number };
  }

  /** 実際に出元 repo へ push し、本物と同じ記録(ADR 0422 決定2)を書く。盤面が書き込みを基準に畳んだかを測る(ADR 0243 / ADR 0395 決定1)。 */
  async preparePush({ workspace, branch, expected }: PreparePushInput): Promise<(sha: string) => void> {
    this.lastWorkspace = workspace;
    return (sha) => {
      const cwd = workspace.path;
      const head = landingHeadRepo(workspace);
      const record = headRepoRecordRef(headRepoId(workspace, head), branch);
      // 本物と同じ lease と祖先の確かめを通る(ADR 0376 Status 追記、#3605)—— 記録を持てば、テストは記録を検査する。撃たなかった push は数えない
      const args = leaseCheckedPushArgs(cwd, head.url, [[branch, sha, expected]]);
      this.pushes.push({ branch, path: workspace.path });
      // 本物と同じく checkout の外の repo から撃つ —— checkout から撃つと、git の版によっては remote と同じ URL への push が
      // checkout の remote-tracking ref を書き、盤面が予告していない ref の動きになる(CI の git 2.56)
      const from = mkdtempSync(join(tmpdir(), "tidepool-fake-push-"));
      try {
        execFileSync("git", ["init", "--quiet", "--bare", from]);
        const objects = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-path", "objects"], { cwd }).toString().trim();
        writeFileSync(join(from, "objects", "info", "alternates"), `${objects}\n`);
        execFileSync("git", [`--git-dir=${from}`, ...args], { cwd: from, stdio: ["ignore", "pipe", "pipe"] });
      } finally {
        rmSync(from, { recursive: true, force: true });
      }
      execFileSync("git", ["update-ref", record, sha], { cwd });
      // 失敗は転送の**後**に起こす: remote-tracking ref が動いた状態で失敗が報告される形 —— 畳みが失敗の
      // 報告ではなく ref の読み返しで決まること(ADR 0243 決定2)を測る
      if (this.pushFailure) throw this.pushFailure;
    };
  }

  /** push だけを失敗させる —— token を失ったリモート、非 ff の拒否。 */
  scriptPushFailure(err: Error | null): void {
    this.pushFailure = err;
  }

  private stateOf(workspace: WorkspaceConfig, number: number): PrState {
    if (this.field(workspace, number, "merger") !== undefined) return "MERGED";
    return this.field(workspace, number, "closed") ? "CLOSED" : "OPEN";
  }

  /** PR の head は出元 repo のそのブランチの先端 —— 盤面の push も、別の clone からの push も映る(ADR 0242)。
   *  scriptHead で置いた head が先に立つ。ブランチを知らない PR は fakeHead。 */
  private headOf(workspace: WorkspaceConfig, number: number): string {
    const merged = this.entriesOf(workspace, number).find((pr) => pr.merger !== undefined);
    return (merged && this.freezeMergedHead(merged, workspace)) ?? this.liveHead(workspace, number);
  }

  private liveHead(workspace: WorkspaceConfig, number: number): string {
    const branch = this.field(workspace, number, "branch");
    const scripted = this.field(workspace, number, "head");
    if (scripted !== undefined || branch === undefined) return scripted ?? fakeHead(number);
    const original = this.field(workspace, number, "headRepo");
    const headRepo = original === undefined ? workspaceHeadRepoDestination(workspace) : networkDestination(original, workspace.path);
    if (!headRepo) return fakeHead(number);
    return execFileSync("git", ["ls-remote", "--", headRepo.url, `refs/heads/${branch}`], { cwd: workspace.path }).toString().split("\t")[0] || fakeHead(number);
  }

  async readPullRequest(ref: PrRef): Promise<PrStatus> {
    this.lastWorkspace = ref.workspace;
    // the real client reads every failure, the declaration's included, as unreadable —— and spawns no `gh` for it
    let unreadable: Error | null | undefined;
    try {
      unreadable = this.field(ref.workspace, ref.number, "unreadable");
    } catch (reason) {
      return { ci: "pending", state: "unreadable", reason };
    }
    await this.ghGate();
    this.ciChecks.push({ path: ref.workspace.path, number: ref.number });
    if (unreadable) return { ci: "pending", state: "unreadable", reason: unreadable };
    return { ci: this.ciStatus(), ...this.stateRead(ref) };
  }

  async prepareMerge(ref: PrRef): Promise<(head: string) => Promise<void>> {
    this.lastWorkspace = ref.workspace;
    await this.ghGate();
    return async (head) => {
      // GitHub refuses a merge on an already-merged or closed PR; the fake must
      // too, or the poll's retry hole (ADR 0079 決定3 / ADR 0229) can't be reproduced here
      const state = this.stateOf(ref.workspace, ref.number);
      if (state !== "OPEN") {
        throw new GhProcessError(`PR #${ref.number} is ${state.toLowerCase()}`);
      }
      // --match-head-commit: GitHub refuses a head that is no longer the PR's (ADR 0231 決定1)
      if (head !== this.headOf(ref.workspace, ref.number)) {
        throw new GhProcessError("Head branch was modified. Review and try the merge again.");
      }
      const failure = this.field(ref.workspace, ref.number, "mergeFailure");
      if (failure) throw failure;
      this.merged.push({ path: ref.workspace.path, number: ref.number });
      this.mergedHeads.push(head);
      // the PR is merged from here on, under the board's name, with its head kept at the head merged
      const pr = this.entriesOf(ref.workspace, ref.number)[0] ?? this.scripted(ref.number);
      pr.merger = "app/tidepool-board";
      this.freezeMergedHead(pr, ref.workspace, head);
    };
  }

  /** Pins one PR's head, over its branch's tip on origin — a push the fixture cannot make, or a sha that exists
   *  nowhere (ADR 0231 決定1 / ADR 0242). */
  scriptHead(number: number, head: string): void {
    this.scripted(number).head = head;
  }

  /** head で探す読み(ADR 0241 決定4)。盤面が開いた PR も、scriptPullRequestOnBranch で置いた PR も見つかる。 */
  async findPullRequestByHead(input: FindPrInput): Promise<FoundPr | null> {
    const { workspace, branch, number, exceptClosed } = input;
    this.lastWorkspace = workspace;
    workspaceNetworkDestination(workspace);
    await this.ghGate();
    if (this.findFailure) throw this.findFailure;
    const numbers = [...new Set(this.prs.map((pr) => pr.number))].filter((candidate) => number === undefined || candidate === number);
    for (const candidate of numbers) {
      if (this.field(workspace, candidate, "branch") !== branch) continue;
      const headRepo = this.field(workspace, candidate, "headRepo") ?? workspace.head_repo;
      if (sameRepository(headRepo, workspace.head_repo)) {
        const { state, head, headRef, base } = this.stateRead({ workspace, number: candidate });
        if (state === "CLOSED" && exceptClosed?.includes(candidate)) continue;
        return { number: candidate, state, head, headRef, base };
      }
    }
    return null;
  }

  /** GitHub にだけ、そのブランチの PR がある形 —— 作成の後・記録の前に盤面が落ちた跡。状態は
   *  scriptMergedOutside / scriptClosedOutside で動かす。`number` を渡せば、fixture が記録する番号の PR をそのブランチに置く ——
   *  head が origin のブランチの先端を映す(ADR 0376 決定1)。`base` を渡せば PR の base はその名前に固定され、宣言の `branch` を後で
   *  変えても動かない(#3584)。渡さなければ base は今の宣言に従う —— 本物の PR の base は宣言に従わないので、宣言の `branch` を変える
   *  テストは `base` を渡すか `pushPrHead` を使う。`repo` を渡せばその宣言の repo の PR、渡さなければどの repo でもその番号の PR。 */
  scriptPullRequestOnBranch(branch: string, number = this.nextNumber, headRepo?: string, base?: string, repo?: string): number {
    this.nextNumber = Math.max(this.nextNumber, number + 1);
    Object.assign(this.scripted(number, repo), { branch }, headRepo !== undefined && { headRepo }, base !== undefined && { base });
    return number;
  }

  /** GitHub 上で PR の base を付け替える —— base のブランチの改名で GitHub が付け替えた形(#3584)。 */
  scriptPullRequestBase(number: number, base: string): void {
    this.scripted(number).base = base;
  }

  /** head で探す読みを失敗させる。 */
  scriptFindFailure(err: Error | null): void {
    this.findFailure = err;
  }

  /** Makes the combined read on one PR come back unreadable because of `reason`, by default gh exiting non-zero; null makes it readable again. The
   *  real client never throws there. */
  scriptUnreadable(number: number, reason: Error | null = new GitHubCallError(new Error("HTTP 502: Bad Gateway"))): void {
    this.scripted(number).unreadable = reason;
  }

  async getPullRequestState(ref: PrRef): Promise<PrStateRead> {
    this.lastWorkspace = ref.workspace;
    workspaceNetworkDestination(ref.workspace);
    await this.ghGate();
    this.stateChecks.push({ path: ref.workspace.path, number: ref.number });
    const failure = this.field(ref.workspace, ref.number, "stateReadFailure");
    if (failure) throw failure;
    return this.stateRead(ref);
  }

  private stateRead({ workspace, number }: PrRef): PrStateRead {
    const branchName = this.field(workspace, number, "branch");
    const repo = this.field(workspace, number, "headRepo");
    const state = {
      state: this.stateOf(workspace, number), mergedBy: this.field(workspace, number, "merger") ?? null, head: this.headOf(workspace, number),
      mergeable: this.field(workspace, number, "mergeable") ?? "MERGEABLE",
      checks: this.checks,
      ...(repo && branchName && { headRef: { repo, branch: branchName } }),
    };
    const branch = this.field(workspace, number, "base") ?? protectedBranch(workspace);
    const sha = this.field(workspace, number, "baseSha") ?? this.branchTip(workspace, branch);
    return sha ? { ...state, base: { branch, sha } } : state;
  }

  /** The tip of the declared repo's `branch`; undefined when it cannot be read. */
  private branchTip(workspace: WorkspaceConfig, branch: string): string | undefined {
    const read = (...args: string[]) => execFileSync("git", args, { cwd: workspace.path, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
    try {
      const url = workspace.repo === undefined ? workspace.path : declaredUrl(workspace);
      if (!isAbsolute(url) && !url.startsWith("file:")) return read("rev-parse", "--verify", `refs/remotes/origin/${branch}`);
      return read("ls-remote", "--", url, `refs/heads/${branch}`).split("\t")[0] || undefined;
    } catch {
      return undefined;
    }
  }

  /** Pins the base commit the PR's reads return, as GitHub would if it returned the one stored at the PR's last update. The branch's own tip
   *  (`readCommitChecks`) stays live. */
  scriptPullRequestBaseSha(number: number, sha: string): void {
    this.scripted(number).baseSha = sha;
  }

  async readFailedJobLogs({ workspace }: RepoRef, runId: string): Promise<string> {
    workspaceNetworkDestination(workspace);
    await this.ghGate();
    this.failedJobLogReads.push(runId);
    if (this.failedJobLogGate) await this.failedJobLogGate;
    const log = this.failedJobLogs[runId] ?? "";
    if (log instanceof Error) throw log;
    return log;
  }

  /** The runs whose failed jobs a rerun was asked for (ADR 0516 決定3・4), in call order —— refused ones included. */
  readonly failedJobReruns: string[] = [];
  private rerunFailures: Record<string, Error> = {};
  private rerunGate: Promise<void> | null = null;

  /** Like GitHub, a rerun leaves the checks as scripted: the test scripts what the rerun's attempt reports. */
  async rerunFailedJobs({ workspace }: RepoRef, runId: string): Promise<void> {
    workspaceNetworkDestination(workspace);
    await this.ghGate();
    this.failedJobReruns.push(runId);
    if (this.rerunGate) await this.rerunGate;
    const failure = this.rerunFailures[runId];
    if (failure) throw failure;
    const attempt = this.runAttempts[runId];
    this.runAttempts[runId] = (typeof attempt === "number" ? attempt : 1) + 1;
  }

  /** Each run's attempt or the failure its read throws, raised by every accepted rerun; a run nobody reran is on its first. */
  private runAttempts: Record<string, number | Error> = {};

  async readRunAttempt({ workspace }: RepoRef, runId: string): Promise<number> {
    workspaceNetworkDestination(workspace);
    await this.ghGate();
    const attempt = this.runAttempts[runId] ?? 1;
    if (attempt instanceof Error) throw attempt;
    return attempt;
  }

  /** Puts runs on an attempt nobody asked this fake for, as a rerun on GitHub's own surface, or makes their attempt reads throw. */
  scriptRunAttempts(attempts: Record<string, number | Error>): void {
    Object.assign(this.runAttempts, attempts);
  }

  /** Makes the reruns of these runs throw from here on, as GitHub refusing them; other runs are accepted. */
  scriptRerunFailures(failures: Record<string, Error>): void {
    this.rerunFailures = failures;
  }

  /** Holds every rerun (listed in `failedJobReruns` at once) until `gate` resolves; null lets later reruns through. */
  scriptRerunGate(gate: Promise<void> | null): void {
    this.rerunGate = gate;
  }

  /** Each job's whole log or the failure its read throws (ADR 0516 決定3); a job not scripted has an empty log. */
  private jobLogs: Record<string, string | Error> = {};
  /** The jobs whose logs were read, in call order. */
  readonly jobLogReads: string[] = [];

  async readJobLog({ workspace }: RepoRef, jobId: string): Promise<string> {
    workspaceNetworkDestination(workspace);
    await this.ghGate();
    this.jobLogReads.push(jobId);
    const log = this.jobLogs[jobId] ?? "";
    if (log instanceof Error) throw log;
    return log;
  }

  /** Scripts what `gh run view --job <job> --log` prints per job from here on, or the failure a job's read throws. */
  scriptJobLogs(logs: Record<string, string | Error>): void {
    this.jobLogs = logs;
  }

  /** The protected branch's commits newest first, each with its checks —— default none, a repo whose protected branch reports no CI. */
  private branchCommits: CommitChecks[] = [];
  private commitChecksFailure: Error | null = null;
  private commitChecksGate: Promise<void> | null = null;
  /** The revisions of each commit checks read, in call order. */
  readonly commitChecksReads: string[][] = [];

  /** Like GitHub's rev-parse over the scripted history: `refs/heads/<branch>~N` is the Nth commit, a full sha names its commit.
   *  `refs/heads/<branch>` itself is the declared repo's live tip, without checks. */
  async readCommitChecks({ workspace }: RepoRef, revisions: string[]): Promise<Array<CommitChecks | null>> {
    workspaceNetworkDestination(workspace);
    await this.ghGate();
    this.commitChecksReads.push(revisions);
    if (this.commitChecksGate) await this.commitChecksGate;
    if (this.commitChecksFailure) throw this.commitChecksFailure;
    return revisions.map((revision) => {
      const branch = /^refs\/heads\/([^~]+)$/.exec(revision)?.[1];
      if (branch !== undefined) {
        const sha = this.branchTip(workspace, branch);
        return sha === undefined ? null : { sha, checks: [] };
      }
      const nth = /^refs\/heads\/[^~]+~(\d+)$/.exec(revision);
      return (nth ? this.branchCommits[Number(nth[1])] : this.branchCommits.find(({ sha }) => sha === revision)) ?? null;
    });
  }

  /** Scripts the protected branch's commits from here on, newest first, with the checks and statuses each carries. */
  scriptProtectedBranchCommits(commits: CommitChecks[]): void {
    this.branchCommits = commits;
  }

  /** Makes every commit checks read throw from here on, as GitHub being unreachable; null lets them through. */
  scriptCommitChecksFailure(failure: Error | null): void {
    this.commitChecksFailure = failure;
  }

  /** Holds every commit checks read (recorded in `commitChecksReads` at once) until `gate` resolves; null lets later reads through. */
  scriptCommitChecksGate(gate: Promise<void> | null): void {
    this.commitChecksGate = gate;
  }

  /** Scripts what `gh run view <run> --log-failed` prints per run from here on, or the failure a run's read throws. */
  scriptFailedJobLogs(logs: Record<string, string | Error>): void {
    this.failedJobLogs = logs;
  }

  /** Holds every failed job log read (recorded in `failedJobLogReads` at once) until `gate` resolves; null lets later reads through. */
  scriptFailedJobLogGate(gate: Promise<void> | null): void {
    this.failedJobLogGate = gate;
  }

  /** Makes the state read on one PR throw — an offline Pi, a repo the token
   *  lost, a GitHub outage. `gh` exits non-zero and the real client rethrows.
   *  The combined read (readPullRequest) is untouched. null makes it readable again. */
  scriptStateReadFailure(number: number, err: Error | null): void {
    this.scripted(number).stateReadFailure = err;
  }

  /** GitHub's `mergeable` on one PR from here on (ADR 0482 決定9) —— default MERGEABLE, so tests unrelated to conflicts never script it.
   *  The fake does not compute it from git: the git state is the test's to build, and a test may script CONFLICTING over a clean merge to
   *  reach the board's clean catch-up. */
  scriptMergeable(number: number, mergeable: PrMergeable): void {
    this.scripted(number).mergeable = mergeable;
  }

  /** Makes merging one still-open PR fail — with a `GhProcessError`, gh's own failure (a conflict, a protection refusal); with any other, what the
   *  real client throws before it starts gh. */
  scriptMergeFailure(number: number, err: Error): void {
    this.scripted(number).mergeFailure = err;
  }

  /** Scripts the PR as merged by someone on GitHub's own surface, behind the
   *  board's back (ADR 0079) — every later merge attempt on it fails. `repo` names the declared repo it is on; without it,
   *  the number is merged in every repo. */
  scriptMergedOutside(number: number, repo?: string): void {
    const pr = this.scripted(number, repo);
    pr.merger = "octocat";
    this.freezeMergedHead(pr);
  }

  /** Scripts the PR as merged under the board's own name — the board merged it and fell before recording it
   *  (ADR 0265 決定5). The login is the spelling measured on a PR the App merged (#2079): `gh pr view --json
   *  mergedBy` gives `{"is_bot":true,"login":"app/tidepool-board"}` (REST `merged_by.login` would be
   *  `tidepool-board[bot]`). Written out, not derived from the slug, so a drift in the board's derivation fails. */
  scriptMergedByBoard(number: number): void {
    const pr = this.scripted(number);
    pr.merger = "app/tidepool-board";
    this.freezeMergedHead(pr);
  }

  /** Scripts the PR as closed without merging on GitHub's own surface (ADR 0229). `repo` as in `scriptMergedOutside`. */
  scriptClosedOutside(number: number, repo?: string): void {
    this.scripted(number, repo).closed = true;
  }

  /** Scripts a human reopening a PR that `scriptClosedOutside` closed. */
  scriptReopened(number: number): void {
    delete this.scripted(number).closed;
  }

  async getIssue(ref: IssueRef): Promise<Issue> {
    const { state, ...issue } = await this.getIssueWithState(ref);
    if (state === "closed") throw new IssueGoneError(ref, "closed");
    return issue;
  }

  private readonly dependencies = new Map<number, WaitingOn[] | Error>();

  /** Scripts what issue `number` waits for from here on, or the failure of reading it; an unscripted issue waits for nothing. */
  scriptWaitingOn(number: number, answer: WaitingOn[] | Error): void {
    this.dependencies.set(number, answer);
  }

  async waitingOn(ref: IssueReadRef): Promise<WaitingOn[]> {
    const answer = this.dependencies.get(ref.number) ?? [];
    if (answer instanceof Error) throw answer;
    if (this.issues.get(ref.number)?.state === "closed") throw new IssueGoneError(ref, "closed");
    return answer;
  }

  async getIssueWithState(ref: IssueRef): Promise<Issue & { state: "open" | "closed" }> {
    await this.ghGate();
    this.issueFetches.push({ path: ref.workspace.path, number: ref.number });
    if (this.issueGate) await this.issueGate;
    const perNumberFailure = this.issueFailures.get(ref.number);
    if (perNumberFailure) throw perNumberFailure;
    if (this.issueFailure) throw this.issueFailure;
    const issue = this.issues.get(ref.number);
    if (!issue) throw new Error(`no issue scripted for #${ref.number}`);
    return { ...issue, state: issue.state ?? "open" };
  }

  scriptFailure(err: Error | null): void {
    this.failure = err;
  }

  async searchIssues(ref: RepoRef, query: IssueSearch): Promise<IssueListItem[]> {
    await this.ghGate();
    this.issueSearches.push({ repo: workspaceNetworkDestination(ref.workspace)?.key, query });
    if (this.issueListFailure) throw this.issueListFailure;
    return this.issueSearchResult.slice(0, query.limit ?? 30);
  }

  /** Scripts what searchIssues returns from here on, before `limit` cuts it. A failure is `scriptIssueListFailure`'s. */
  scriptIssueSearch(issues: IssueListItem[]): void {
    this.issueSearchResult = issues;
  }

  /** The scripted issue `getIssue` reads, each comment also given a fake GitHub node ID; a number with
   *  nothing scripted is not found, as gh answers it. The failures `scriptIssueFailure(For)` scripts apply here too. */
  async viewIssue(ref: IssueReadRef): Promise<IssueView> {
    await this.ghGate();
    const repo = workspaceNetworkDestination(ref.workspace)?.key;
    this.issueViews.push({ repo, number: ref.number });
    const failure = this.issueFailures.get(ref.number) ?? this.issueFailure;
    if (failure) throw failure;
    const issue = this.issues.get(ref.number);
    if (!issue) throw new IssueGoneError(ref, "not_found");
    return {
      ...issue,
      number: ref.number,
      state: issue.state ?? "open",
      stateReason: issue.stateReason ?? null,
      duplicateOf: issue.duplicateOf ?? null,
      url: `https://github.com/${repo}/issues/${ref.number}`,
      comments: issue.comments.map((comment) => ({ ...comment, nodeId: `IC_${ref.number}_${comment.id}` })),
    };
  }

  async listIssues(ref: RepoRef): Promise<OpenIssue[]> {
    await this.ghGate();
    this.issueListFetches.push({ path: ref.workspace.path });
    if (this.issueListFailure) throw this.issueListFailure;
    return this.issueList ?? [];
  }

  /** Scripts what listIssues returns from here on (issue #67). */
  scriptIssueList(issues: OpenIssue[]): void {
    this.issueList = issues;
  }

  /** Makes listIssues throw from here on (issue #67). Pass null to clear. */
  scriptIssueListFailure(err: Error | null): void {
    this.issueListFailure = err;
  }

  /** Scripts the CI readPullRequest returns from here on (issue #11) — default
   *  "success" so tests unrelated to the merge dial never need to script it. The checks behind it are one check named "test" with
   *  that colour's verdict: a "failure" is a code failure. */
  scriptCiStatus(status: CiStatus): void {
    this.checks = DEFAULT_CHECKS[status];
  }

  /** Scripts the checks every PR read carries from here on (ADR 0516 決定1); readPullRequest's CI colour is derived from them. */
  scriptChecks(checks: PrCheck[]): void {
    this.checks = checks;
  }

  /** The real client's colour rule (`ciStatusOf`), restated over the scripted checks: any red verdict is a failure, anything not
   *  finished —— a running check or GitHub's final STALE —— is pending. */
  private ciStatus(): CiStatus {
    if (this.checks.length === 0) return "unreported";
    const verdicts = this.checks.map((check) => ciRepairVerdict([check]));
    if (verdicts.some((verdict) => verdict !== null && verdict !== "running")) return "failure";
    return verdicts.includes("running") || this.checks.some(({ verdict }) => verdict === "STALE") ? "pending" : "success";
  }

  async editIssueComment(ref: IssueReadRef, id: number, body: string): Promise<string> {
    await this.ghGate();
    const comment = this.issues.get(ref.number)!.comments.find(c => c.id === id)!;
    if (comment.body !== body) {
      comment.body = body;
      comment.editor = BOARD_APP_LOGIN;
      comment.lastEditedAt = new Date().toISOString();
    }
    return comment.lastEditedAt!;
  }

  /** Each issue's label changes, oldest first; a label is on the issue when its last change labeled it. */
  private labelEvents = new Map<number, IssueLabelEvent[]>();
  private nextLabelEventId = 5000;
  private issueEditFailure: Error | null = null;

  /** The repo's labels by lower-case name: a new repo's default set, whose colours no test reads, and those the board or a human made. */
  private repoLabels = new Map<string, NewLabel>(GITHUB_DEFAULT_LABELS.map((name) => [name, { name, color: "ededed", description: "" }]));
  private labelFailure: Error | null = null;
  private labelFailureAfterChange = false;
  /** Every label write that reached the fake, in order. */
  readonly labelCalls: string[] = [];

  /** A human makes a label on the repo. */
  scriptRepoLabel(label: NewLabel): void {
    this.repoLabels.set(label.name.toLowerCase(), label);
  }

  /** A human deletes a label from the repo, which takes it off every issue. */
  scriptRepoLabelDeleted(name: string): void {
    this.repoLabels.delete(name.toLowerCase());
    for (const number of this.labelEvents.keys()) if (this.labelsOn(number).includes(name)) this.scriptLabelChange(number, "unlabeled", name);
  }

  repoLabel(name: string): NewLabel | undefined {
    return this.repoLabels.get(name.toLowerCase());
  }

  /** Makes every change of an issue's labels fail from here on; with `afterChange` the change lands first, as when the board falls before the
   *  answer. Pass null to clear. */
  scriptLabelFailure(err: Error | null, { afterChange = false } = {}): void {
    this.labelFailure = err;
    this.labelFailureAfterChange = afterChange;
  }

  async createLabel(_ref: RepoRef, label: NewLabel): Promise<void> {
    await this.ghGate();
    this.labelCalls.push(`create ${label.name}`);
    if (!this.repoLabel(label.name)) this.scriptRepoLabel(label);
  }

  /** The labels now on an issue. */
  labelsOn(number: number): string[] {
    const last = new Map((this.labelEvents.get(number) ?? []).map(({ label, action }) => [label, action]));
    return [...last].filter(([, action]) => action === "labeled").map(([label]) => label);
  }

  /** Someone adds or removes a label on GitHub —— by default the login that writes scripted issues. */
  scriptLabelChange(number: number, action: IssueLabelEvent["action"], label: string, actor: string | null = FAKE_ISSUE_WRITER): void {
    this.labelEvents.set(number, [...(this.labelEvents.get(number) ?? []), { id: this.nextLabelEventId++, action, label, actor }]);
  }

  /** Makes every title and body edit fail from here on. Pass null to clear. */
  scriptIssueEditFailure(err: Error | null): void {
    this.issueEditFailure = err;
  }

  async readIssueLabels(ref: IssueReadRef): Promise<IssueLabels> {
    await this.ghGate();
    return { names: this.labelsOn(ref.number), events: this.labelEvents.get(ref.number) ?? [] };
  }

  /** Like GitHub, a label already in the asked state makes no event. */
  async changeIssueLabels(ref: IssueReadRef, change: "add" | "remove", labels: string[]): Promise<void> {
    await this.ghGate();
    this.labelCalls.push(...labels.map((name) => `${change} ${name}`));
    if (this.labelFailure && !this.labelFailureAfterChange) throw this.labelFailure;
    const unknown = labels.find((name) => !this.repoLabel(name));
    if (unknown !== undefined) throw new UnknownLabelError(unknown);
    const { names } = await this.readIssueLabels(ref);
    for (const label of labels.map((name) => this.repoLabel(name)!.name)) {
      if (names.includes(label) !== (change === "add")) this.scriptLabelChange(ref.number, change === "add" ? "labeled" : "unlabeled", label, BOARD_APP_LOGIN);
    }
    if (this.labelFailure) throw this.labelFailure;
  }

  async editIssue(ref: IssueReadRef, { title, body }: { title?: string; body?: string }): Promise<EditedIssue> {
    await this.ghGate();
    if (this.issueEditFailure) throw this.issueEditFailure;
    const issue = this.issues.get(ref.number)!;
    const editedAt = new Date().toISOString();
    if (title !== undefined && title !== issue.title) Object.assign(issue, { title, titleRenamed: { by: BOARD_APP_LOGIN, at: editedAt } });
    if (body !== undefined && body !== issue.body) Object.assign(issue, { body, editor: BOARD_APP_LOGIN, lastEditedAt: editedAt });
    return { title: issue.title, body: issue.body, editedAt };
  }

  /** Like GitHub, the posted comment joins the scripted issue's thread under the App's name (ADR 0451 決定2); a number with nothing
   *  scripted is not found, as gh answers it. */
  async addIssueComment(ref: IssueReadRef, body: string): Promise<PostedComment> {
    await this.ghGate();
    if (this.commentFailure) throw this.commentFailure;
    const issue = this.issues.get(ref.number);
    // `gh issue comment` も PR の番号に書く —— 宣言の repo の PR にはスレッドだけがある
    const pr = !issue && this.entriesOf(ref.workspace, ref.number).length > 0;
    if (!issue && !pr) throw new IssueGoneError(ref, "not_found");
    const repo = workspaceNetworkDestination(ref.workspace)?.key;
    this.issueComments.push({ ref: { path: ref.workspace.path, number: ref.number }, body, repo });
    const id = this.nextCommentId++;
    const comment = this.commentOf(ref.number, { id, url: `https://github.com/${repo}/issues/${ref.number}#issuecomment-${id}`, body, author: BOARD_APP_LOGIN });
    issue?.comments.push(comment);
    if (this.unreadWriteOutput) throw new UnreadCommentIdError("done");
    return { id: comment.id, url: comment.url };
  }

  /** The issues the create verb filed (ADR 0450 決定1), with the declared repo each was sent to. */
  readonly issueCreates: Array<IssueDraft & { repo: string | undefined }> = [];
  private issueCreateFailure: Error | null = null;
  private unreadWriteOutput = false;
  private commentFailure: Error | null = null;

  /** Makes every comment fail from here on, before it is posted (a rate limit, a 403). Pass null to clear. */
  scriptCommentFailure(err: Error | null): void {
    this.commentFailure = err;
  }

  /** Makes every issue create fail from here on, after its labels resolved. Pass null to clear. */
  scriptIssueCreateFailure(err: Error | null): void {
    this.issueCreateFailure = err;
  }

  /** From here on, a create or comment is made on the fake GitHub but its output cannot be read, as when gh prints no URL. */
  scriptUnreadWriteOutput(): void {
    this.unreadWriteOutput = true;
  }

  /** Files the issue as GitHub does, numbered with the PRs; a label outside a new repo's default set fails before anything is created,
   *  as gh resolves label names first (case-insensitively). The filed issue can be viewed and commented on. */
  async createIssue(ref: RepoRef, draft: IssueDraft): Promise<CreatedIssue> {
    await this.ghGate();
    const unknown = draft.label.find((name) => !this.repoLabel(name));
    if (unknown !== undefined) throw new UnknownLabelError(unknown);
    if (this.issueCreateFailure) throw this.issueCreateFailure;
    const repo = workspaceNetworkDestination(ref.workspace)?.key;
    this.issueCreates.push({ ...draft, repo });
    let number = this.nextNumber++;
    while (this.issues.has(number)) number = this.nextNumber++;
    this.scriptIssue(number, { title: draft.title, body: draft.body, author: BOARD_APP_LOGIN, comments: [] });
    for (const label of draft.label) this.scriptLabelChange(number, "labeled", label.toLowerCase(), BOARD_APP_LOGIN);
    if (this.unreadWriteOutput) throw new UnreadIssueUrlError("done");
    return { number, url: `https://github.com/${repo}/issues/${number}` };
  }

  /** The blocked-by edges on the fake GitHub, with the declared repo each was sent to. */
  readonly blockedBy: Array<{ repo: string | undefined; waiting: number; blocker: number }> = [];
  private nextDependencyEvent = 1;
  private dependencyEvents = new Map<string, string>();

  async blockedByEvent(ref: IssueReadRef, blocker: number): Promise<string | null> {
    return this.dependencyEvents.get(`${ref.issueRepo}/${ref.number}/${blocker}`) ?? null;
  }

  private blockedByFailures = new Map<number, Error>();

  /** Makes every edge that names `number` fail from here on. */
  scriptBlockedByFailureFor(number: number, err: Error): void {
    this.blockedByFailures.set(number, err);
  }

  private blockedByGates = new Map<number, Promise<void>>();

  /** Holds every edge that names `number` until `gate` resolves. */
  scriptBlockedByGateFor(number: number, gate: Promise<void>): void {
    this.blockedByGates.set(number, gate);
  }

  /** A blocker the repo does not have fails with gh's own text (measured on issue #4590). */
  async addBlockedBy(ref: IssueReadRef, blocker: number): Promise<void> {
    await this.ghGate();
    await (this.blockedByGates.get(ref.number) ?? this.blockedByGates.get(blocker));
    const scripted = this.blockedByFailures.get(ref.number) ?? this.blockedByFailures.get(blocker);
    if (scripted) throw scripted;
    if (!this.issues.has(blocker)) {
      const stderr = `resolving --add-blocked-by reference "${blocker}": GraphQL: Could not resolve to an Issue with the number of ${blocker}. (repository.issue)\n`;
      throw Object.assign(new Error(`Command failed: gh issue edit ${ref.number}\n${stderr}`), { stderr });
    }
    this.dependencyEvents.set(`${ref.issueRepo}/${ref.number}/${blocker}`, String(this.nextDependencyEvent++));
    this.blockedBy.push({ repo: workspaceNetworkDestination(ref.workspace)?.key, waiting: ref.number, blocker });
  }

  async removeBlockedBy(ref: IssueReadRef, blocker: number): Promise<void> {
    await this.ghGate();
    const repo = workspaceNetworkDestination(ref.workspace)?.key;
    const index = this.blockedBy.findIndex((edge) => edge.repo === repo && edge.waiting === ref.number && edge.blocker === blocker);
    if (index < 0) throw new Error("dependency not found");
    this.dependencyEvents.delete(`${ref.issueRepo}/${ref.number}/${blocker}`);
    this.blockedBy.splice(index, 1);
  }

  /** Scripts what getIssue(ref) returns for a given issue number (issue #49). The issue and every string comment are written by
   *  `FAKE_ISSUE_WRITER`, who has write on the repo —— a trusted writer; a test about an untrusted text scripts that text's writer. */
  scriptIssue(number: number, { comments, roles, ...issue }: ScriptedIssue): void {
    this.issues.set(number, {
      author: FAKE_ISSUE_WRITER,
      editor: null,
      lastEditedAt: null,
      ...issue,
      comments: comments.map((comment) => this.commentOf(number, typeof comment === "string" ? { body: comment } : comment)),
      roles: { [FAKE_ISSUE_WRITER]: "write", ...roles },
    });
  }

  private commentOf(number: number, comment: ScriptedComment): IssueComment {
    const id = comment.id ?? this.nextCommentId++;
    return { id, url: `https://github.com/acme/tidepool/issues/${number}#issuecomment-${id}`, author: FAKE_ISSUE_WRITER, editor: null, lastEditedAt: null, ...comment };
  }

  /** Makes every getIssue call throw from here on (issue #49 §6: a live
   *  fetch failing mid-flight). Pass null to clear. */
  scriptIssueFailure(err: Error | null): void {
    this.issueFailure = err;
  }

  /** Makes getIssue throw for one specific issue number only, leaving every
   *  other number unaffected — for scenarios needing more than one live
   *  outcome at once (e.g. the issue-states preview script: #102 stuck
   *  failing while #104 still succeeds). Pass null to clear. */
  scriptIssueFailureFor(number: number, err: Error | null): void {
    if (err) this.issueFailures.set(number, err);
    else this.issueFailures.delete(number);
  }

  /** Holds every getIssue response until the given promise resolves (issue
   *  #49 §6: keeping a fetch in flight so a test can overlap requests). The
   *  call is still recorded in issueFetches immediately. Pass null to let later
   *  calls through while the ones already held keep waiting. */
  scriptIssueGate(gate: Promise<void> | null): void {
    this.issueGate = gate;
  }

  /** 修復経路の面(ADR 0093 決定8)が撃たれた回数。「正常時のネットワーク呼び出しを
   *  1つも増やさない」は数でしか確かめられない —— 到達できている pickup ではこれが
   *  0 のままである。 */
  repoAccessCalls = 0;
  private unreachable = new Map<string, string>();

  private parents = new Map<string, { id: string | Error; parent: string | null }>();
  private nextRepositoryId = 1000;

  /** fork の親(ADR 0395 決定2)と repo id(ADR 0422 決定4)。置いていない repo は読めない —— 既定は「読めなければ拒む」の側。`id` を
   *  省くと、置き直しでも同じ名前の repo は同じ id(改名・作り直しのテストだけが id を名指す)。Error は読めなかった答え。 */
  scriptRepositoryIdAndParent(fullName: string, parent: string | null, id?: string | Error): void {
    const key = fullName.toLowerCase();
    this.parents.set(key, { id: id ?? this.parents.get(key)?.id ?? String(this.nextRepositoryId++), parent });
  }

  async repositoryIdAndParent(ref: RepoSlug): Promise<{ id: string; parent: RepoSlug | null }> {
    await this.ghGate();
    const key = `${ref.owner}/${ref.name}`.toLowerCase();
    const scripted = this.parents.get(key);
    if (!scripted) throw new Error(`gh: Not Found (HTTP 404) for repos/${key}`);
    if (scripted.id instanceof Error) throw scripted.id;
    const [owner, name] = scripted.parent?.split("/") ?? [];
    return { id: scripted.id, parent: owner && name ? { owner, name } : null };
  }

  /** 既定は public(読む設定が無く、何も送らない)—— 着地の各テストは置かずに今どおり着地する。 */
  private forkPrCredentials: ForkPrCredentialSetting[] | Error = [];

  /** 宣言の repo の fork の PR の workflow 設定のうち、資格情報を送るオンの設定、または読めない失敗(#3564)。 */
  scriptForkPrCredentialSettings(answer: ForkPrCredentialSetting[] | Error): void {
    this.forkPrCredentials = answer;
  }

  async forkPrCredentialSettings(_ref: RepoRef): Promise<ForkPrCredentialSetting[]> {
    await this.ghGate();
    if (this.forkPrCredentials instanceof Error) throw this.forkPrCredentials;
    return this.forkPrCredentials;
  }

  async tokenRefusal(ref: RepoSlug): Promise<string | null> {
    this.repoAccessCalls++;
    return this.unreachable.get(`${ref.owner}/${ref.name}`.toLowerCase()) ?? null;
  }

  /** 仲介が token を出せない repo と、その理由(仲介の HTTP status + error code)。
   *  既定は「出せる」—— App が install 済みで push を持つ、盤面が普段見る状態である。 */
  scriptUnreachable(
    fullName: string,
    reason = "the GitHub token broker refused a token for " +
      `${fullName} (HTTP 404: repo_unreachable)`,
  ): void {
    this.unreachable.set(fullName.toLowerCase(), reason);
  }
}

/** 盤面の await を1回だけ止める窓。最初に `hold` を呼んだ await が `entered` を解決し、`open()` まで止まる。2回目以降は素通りする。 */
export function awaitWindow() {
  let enter!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  let open!: () => void;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  let held = false;
  const hold = async () => {
    if (held) return;
    held = true;
    enter();
    await gate;
  };
  return { entered, open, hold };
}

/** CI を読み終えた瞬間に change を走らせる — 「CI を読んでいる間に変わる」を作る。change が止まれば、
 *  読み取りの応答が盤面に返る前で止まる。 */
export function afterCiRead(github: FakeGitHubClient, change: () => void | Promise<void>): void {
  const readPullRequest = github.readPullRequest.bind(github);
  github.readPullRequest = async (ref) => {
    const pr = await readPullRequest(ref);
    await change();
    return pr;
  };
}

/** merge の準備(token と gh の版)の await で止める窓 —— 止まっている間に門・ref・内容・登録を動かす題材。 */
export function heldInPrepareMerge(github: FakeGitHubClient) {
  const window = awaitWindow();
  const prepareMerge = github.prepareMerge.bind(github);
  github.prepareMerge = async (ref) => {
    await window.hold();
    return prepareMerge(ref);
  };
  return window;
}

/** GitHub が merge を受け付けた後、応答が盤面に返る前で hold に止める。止まっている間、PR はもう MERGED を返す。 */
export function holdAfterMerge(github: FakeGitHubClient, hold: () => Promise<void>): void {
  const prepareMerge = github.prepareMerge.bind(github);
  github.prepareMerge = async (ref) => {
    const merge = await prepareMerge(ref);
    return async (head) => {
      await merge(head);
      github.scriptMergedOutside(ref.number);
      await hold();
    };
  };
}

/** Scripted stand-in at the PushClient seam (issue #14): records every send
 *  in call order, no real network — the real WebPushClient talks to an
 *  actual push service, an external API a test never touches directly. */
export class FakePushClient implements PushClient {
  readonly sent: Array<{ subscription: PushSubscription; payload: PushPayload }> = [];
  private failingEndpoints = new Set<string>();

  async send(subscription: PushSubscription, payload: PushPayload): Promise<void> {
    if (this.failingEndpoints.has(subscription.endpoint)) {
      throw new Error(`push service rejected ${subscription.endpoint} (simulated 410 Gone)`);
    }
    this.sent.push({ subscription, payload });
  }

  /** Simulates a dead/expired subscription (410/404) for one endpoint —
   *  other endpoints keep succeeding. */
  scriptFailure(endpoint: string): void {
    this.failingEndpoints.add(endpoint);
  }
}

/** Scripted stand-in at the DraftClient seam (issue #12): records every dump
 *  it was asked to draft, in call order; scriptFailure lets a test simulate
 *  an LLM outage without touching a real model. */
export class FakeDraftClient implements DraftClient {
  readonly dumps: string[] = [];
  readonly languages: string[] = [];
  readonly contexts: (ChildDraftContext | undefined)[] = [];
  readonly completionDumps: string[] = [];
  readonly completionLanguages: string[] = [];
  readonly prBodyForms: (string | undefined)[] = [];
  readonly inspected: DeliveredIssue[] = [];
  private response: TaskDraft = {
    title: "drafted title",
    purpose: "drafted purpose",
    completion_criteria: "drafted completion criteria",
  };
  private completionResponse: HumanTaskLogInput = {};
  private failure: Error | null = null;
  private completionFailure: Error | null = null;
  // default pass, so tests unrelated to the gate never need to script it
  private inspection: IssueInspection = { ok: true };
  private inspectionByTitle = new Map<string, IssueInspection>();
  private inspectionFailure: Error | null = null;

  /** the row every scripted draft reports it ran on */
  readonly setting: BoardCallSetting = { provider: "anthropic", model: "sonnet", effort: "medium" };

  async draftTask(dump: string, language: string, context?: ChildDraftContext): Promise<BoardCallAnswer<TaskDraft>> {
    this.dumps.push(dump);
    this.languages.push(language);
    this.contexts.push(context);
    if (this.failure) throw this.failure;
    return { output: this.response, model_swaps: [], refusals: [], usage: BOARD_CALL_USAGE, setting: this.setting };
  }

  async draftCompletion(dump: string, language: string, _fields: unknown, prBodyForm?: string): Promise<BoardCallAnswer<HumanTaskLogInput>> {
    this.completionDumps.push(dump);
    this.completionLanguages.push(language);
    this.prBodyForms.push(prBodyForm);
    if (this.completionFailure) throw this.completionFailure;
    return { output: this.completionResponse, model_swaps: [], refusals: [], usage: BOARD_CALL_USAGE, setting: this.setting };
  }

  async inspectIssue(issue: DeliveredIssue): Promise<BoardCallAnswer<IssueInspection>> {
    this.inspected.push(issue);
    if (this.inspectionFailure) throw this.inspectionFailure;
    return { output: this.inspectionByTitle.get(issue.title) ?? this.inspection, model_swaps: [], refusals: [], usage: BOARD_CALL_USAGE, setting: this.setting };
  }

  scriptDraft(draft: TaskDraft): void {
    this.response = draft;
  }

  scriptCompletionDraft(draft: HumanTaskLogInput): void {
    this.completionResponse = draft;
  }

  /** Scripts the registration gate's verdict (issue #49 設計点4). */
  scriptInspection(inspection: IssueInspection): void {
    this.inspection = inspection;
    this.inspectionFailure = null;
  }

  /** Scripts the gate's verdict for one specific issue (matched by title),
   *  overriding the blanket scriptInspection default for that issue only —
   *  Issue carries no number (github.ts's Issue), so title is the seam's
   *  natural key. Lets a scenario show more than one verdict at once (e.g.
   *  the issue-states preview script: one issue rejected, another passing). */
  scriptInspectionForTitle(title: string, inspection: IssueInspection): void {
    this.inspectionByTitle.set(title, inspection);
  }

  scriptInspectionFailure(err: Error): void {
    this.inspectionFailure = err;
  }

  scriptFailure(err: Error): void {
    this.failure = err;
  }

  scriptCompletionFailure(err: Error): void {
    this.completionFailure = err;
  }
}

/** Scripted stand-in at the ConversationTextClient seam (ADR 0552 決定4): records every call and answers each item with `[said] <text>` after
 *  `pending`, or fails with `failure`. */
export class FakeConversationTextClient implements ConversationTextClient {
  readonly calls: Array<ConversationTextInput & { language: DisplayLanguage; setting: ConversationTextSetting }> = [];
  failure: Error | null = null;
  pending: Promise<void> = Promise.resolve();
  say = (text: string) => `[said] ${text}`;

  async write(input: ConversationTextInput, language: DisplayLanguage, setting: ConversationTextSetting): Promise<BoardCallAnswer<string[]>> {
    this.calls.push({ ...input, language, setting });
    await this.pending;
    if (this.failure) throw this.failure;
    return { output: input.items.map(({ text }) => this.say(text)), usage: BOARD_CALL_USAGE, setting, model_swaps: [], refusals: [] };
  }
}

/** Scripted stand-in at the TranslationClient seam (issue #47): records every
 *  (fragments, language) call it was asked to translate, in call order — tests
 *  assert on `.calls` to prove a cache hit skipped a real call and that one
 *  target is one call (ADR 0296 決定4). The scripted translation is per fragment. */
export class FakeTranslationClient implements TranslationClient {
  readonly calls: Array<{ fragments: string[]; language: string }> = [];
  private response: string | ((source: string) => string) = (source) => `[translated] ${source}`;
  private usage: BoardCallUsage = {
    input_tokens: 10,
    output_tokens: 5,
    cache_read_tokens: 0,
    cache_creation_tokens: 0,
    estimated_cost_usd: 0.0001,
  };
  private failure: Error | null = null;

  async translate(fragments: string[], language: string): Promise<TranslationResult> {
    this.calls.push({ fragments, language });
    if (this.failure) throw this.failure;
    const respond = this.response;
    return {
      texts: fragments.map((source) => (typeof respond === "function" ? respond(source) : respond)),
      usage: this.usage,
      model_swaps: [],
      refusals: [],
      setting: { provider: "anthropic", model: "haiku", effort: "low" },
    };
  }

  scriptTranslation(text: string | ((source: string) => string)): void {
    this.response = text;
  }

  scriptUsage(usage: BoardCallUsage): void {
    this.usage = usage;
  }

  scriptFailure(err: Error): void {
    this.failure = err;
  }
}

/** Scripted stand-in at the AllocationClient seam (issue #547): records every
 *  input and Board call setting it was asked to judge, in call order;
 *  scriptFailure lets a test simulate a Board call outage. */
export class FakeAllocationClient implements AllocationClient {
  readonly calls: Array<{
    input: AllocationReviewInput;
    setting: Pick<ExecutionSettingRow, "model" | "effort">;
  }> = [];
  private response: AllocationJudgment = {
    allocation: "appropriate",
    cause: "uncertain",
    evidence: "scripted",
  };
  private failure: Error | null = null;

  async judge(input: AllocationReviewInput, setting: BoardCallSetting): Promise<BoardCallAnswer<AllocationJudgment>> {
    this.calls.push({ input, setting });
    if (this.failure) throw this.failure;
    return { output: this.response, model_swaps: [], refusals: [], usage: BOARD_CALL_USAGE, setting };
  }

  scriptJudgment(judgment: AllocationJudgment): void {
    this.response = judgment;
    this.failure = null;
  }

  scriptFailure(err: Error): void {
    this.failure = err;
  }
}

/** Scripted stand-in at the AttributionClient seam (issue #574): records every
 *  input it was asked to judge; the answer is scripted **per objected entry**
 *  (a judgment, an Error to throw for that entry alone, or a promise to hold
 *  the call open), and an entry nothing was scripted for answers `uncertain`. */
export class FakeAttributionClient implements AttributionClient {
  readonly calls: Array<{
    input: AttributionInput;
    setting: Pick<ExecutionSettingRow, "model" | "effort">;
  }> = [];
  private readonly scripted = new Map<number, AttributionJudgment | Error | Promise<AttributionJudgment>>();

  async judge(input: AttributionInput, setting: BoardCallSetting): Promise<BoardCallAnswer<AttributionJudgment>> {
    this.calls.push({ input, setting });
    const answer = this.scripted.get(input.entry_id) ?? { cause: "uncertain", evidence: "scripted" };
    if (answer instanceof Error) throw answer;
    return { output: await answer, model_swaps: [], refusals: [], usage: BOARD_CALL_USAGE, setting };
  }

  scriptJudgment(entryId: number, judgment: AttributionJudgment | Error | Promise<AttributionJudgment>): void {
    this.scripted.set(entryId, judgment);
  }

  /** 停止の帰責(ADR 0310): 入力を記録し、台本の判定(Error なら投げる)を返す。台本が無ければ `uncertain`。 */
  readonly stopCalls: Array<{ input: StopAttributionInput; setting: Pick<ExecutionSettingRow, "model" | "effort"> }> = [];
  private stopAnswer: AttributionJudgment | Error = { cause: "uncertain", evidence: "scripted" };

  async judgeStop(input: StopAttributionInput, setting: BoardCallSetting): Promise<BoardCallAnswer<AttributionJudgment>> {
    this.stopCalls.push({ input, setting });
    if (this.stopAnswer instanceof Error) throw this.stopAnswer;
    return { output: this.stopAnswer, model_swaps: [], refusals: [], usage: BOARD_CALL_USAGE, setting };
  }

  scriptStopJudgment(judgment: AttributionJudgment | Error): void {
    this.stopAnswer = judgment;
  }
}

/** Scripted stand-in at the BehaviorDraftClient seam (issue #617): records every
 *  input; the draft is scripted per objected entry (or an Error to throw, or a
 *  promise to hold the call open); an unscripted entry throws. */
export class FakeBehaviorDraftClient implements BehaviorDraftClient {
  readonly calls: Array<{
    input: BehaviorDraftInput;
    setting: Pick<ExecutionSettingRow, "model" | "effort">;
  }> = [];
  private readonly scripted = new Map<number, BehaviorDraft | Error | Promise<BehaviorDraft>>();

  async draft(input: BehaviorDraftInput, setting: BoardCallSetting): Promise<BoardCallAnswer<BehaviorDraft>> {
    this.calls.push({ input, setting });
    const answer = this.scripted.get(input.entry_id) ?? new Error("no draft scripted");
    if (answer instanceof Error) throw answer;
    return { output: await answer, model_swaps: [], refusals: [], usage: BOARD_CALL_USAGE, setting };
  }

  scriptDraft(entryId: number, draft: BehaviorDraft | Error | Promise<BehaviorDraft>): void {
    this.scripted.set(entryId, draft);
  }

  /** 停止からの起草(ADR 0310 決定4): 入力を記録し、台本の起草(Error なら投げる)を返す。台本が無ければ投げる。 */
  readonly stopCalls: Array<{ input: StopBehaviorDraftInput; setting: Pick<ExecutionSettingRow, "model" | "effort"> }> = [];
  private stopDraft: BehaviorDraft | Error = new Error("no draft scripted");

  async draftFromStop(input: StopBehaviorDraftInput, setting: BoardCallSetting): Promise<BoardCallAnswer<BehaviorDraft>> {
    this.stopCalls.push({ input, setting });
    if (this.stopDraft instanceof Error) throw this.stopDraft;
    return { output: this.stopDraft, model_swaps: [], refusals: [], usage: BOARD_CALL_USAGE, setting };
  }

  scriptStopDraft(draft: BehaviorDraft | Error): void {
    this.stopDraft = draft;
  }
}

/** 盤面側 supervisor を fake の容器機構の上に1行で組む — scheduler / watchdog を
 *  直に呼ぶテストが毎回2行書かないための口。 */
export function fakeContainers(runtime: FakeContainerRuntime = new FakeContainerRuntime(), area: WorkerArea = new FakeWorkerArea()): ProcessContainers {
  return new ProcessContainers(runtime, area);
}

/** 容器 = CLI root process 1本 の容器機構: force は root への SIGKILL、空の観測は
 *  root の exit。**本番経路には居ない**(#463 で実機構 — Linux: cgroup v2 — が
 *  合成 root に入り、この形は封じ込めとしては #195 の穴そのものになった)ので、
 *  ここに置いてある: 実 adapter を process 境界だけ差し替えて回すテストが、容器の
 *  ふりをする最小の器として使う。 */
function passthroughContainerRuntime(spawn: ContainerSpawn): ContainerRuntime {
  return {
    preflight: () => ({ available: true }),
    allotment: () => ({ memory: Number.POSITIVE_INFINITY, pids: Number.POSITIVE_INFINITY }),
    boardCallLimit: () => Number.POSITIVE_INFINITY,
    create: () => {
      let kill: (() => void) | null = null;
      let markEmpty!: () => void;
      const reclaimed = new Promise<void>((resolve) => {
        markEmpty = resolve;
      });
      return {
        spawn: (command, args, opts) => {
          const child = spawn(command, args, opts);
          kill = () => child.kill("SIGKILL");
          child.on("exit", () => markEmpty());
          // spawn そのものが失敗した process は生まれていない = 容器は空
          child.on("error", (err: NodeJS.ErrnoException) => {
            if (isSpawnFailure(err)) markEmpty();
          });
          return child;
        },
        spawnPty: (launch, command, args, opts) => {
          const proc = launch(command, args, opts);
          kill = () => proc.kill("SIGKILL");
          proc.onExit(() => markEmpty());
          return proc;
        },
        // root 1本の器は sandbox の下を見ない —— 作業の process は居ないと答える
        processes: () => [],
        forceReclaim: () => {
          // 空の容器(spawn 前 / 既に exit 済み)への force は、その場で空である
          if (!kill) markEmpty();
          else kill();
        },
        reclaimed,
        onAllotmentHit: () => {},
        checkAllotment: () => {},
        openInner: noInnerContainer,
      };
    },
  };
}

/** Harness の CLI の版が常に固定の版と一致する検査(ADR 0186 決定3)。版の門を駆動しない
 *  テストの盤面・口が渡す —— 門を駆動するテストだけが別の答えを渡す。 */
export const pinnedCliVersions: HarnessContainmentCheck = async () => ({ available: true });

/** 実 adapter1台ぶんの容器まわり: 容器 supervisor と、その上に載る Board call の
 *  口(ADR 0136)。**2つを別々に組ませない** —— 口を別の supervisor から組むと、
 *  skill 列挙の容器を `hold` しても launch が止まらない(門が別の帳簿を読む)。
 *  `onReclaimTimeout` は既定で捨てる: 回収 timeout の写像を測るのはサーバー境界の
 *  テストで、adapter のテストではない。 */
export function containerHarness(
  containers: ProcessContainers,
  clock: Clock = new FakeClock(),
): { containers: ProcessContainers; boardCall: BoardCall } {
  return {
    containers,
    boardCall: createBoardCalls({
      containers,
      clock,
      reclaimTimeout: RECLAIM_TIMEOUT,
      pollNow: () => {},
      onReclaimTimeout: () => {},
      checkCliVersion: pinnedCliVersions,
      onCliVersionRefused: () => {},
      onAllotmentHit: () => {},
    }).call,
  };
}

/** 実 adapter に渡す supervisor を process 境界1つから組む。`spawn` を省くと実
 *  process を起こす(実 CLI は起こさない — ADR 0027)。 */
export function passthroughContainers(spawn: ContainerSpawn = defaultSpawn, area: WorkerArea = new FakeWorkerArea()): ProcessContainers {
  return new ProcessContainers(passthroughContainerRuntime(spawn), area);
}

/** registry が assignee を解決できない2つの形(agent 名の quarantine の入口が受ける型)。
 *  入口ごとのテストがこの表で両方を回す。 */
export const UNRESOLVABLE_AGENT: Array<[string, (name: string) => Error]> = [
  ["UnknownAgentError", (name) => new UnknownAgentError(name)],
  ["InvalidAgentDefinitionError", (name) => new InvalidAgentDefinitionError(name, 'unknown authority profile "ghost"')],
];

/** 種の表の openai の行すべてを、5値すべての effort つきで載せた `model/list`。表の照合(ADR 0184 決定3 /
 *  ADR 0218 決定2)で行を外したくない fake の openai 観測が持つ —— 実物の一覧が種の行を載せないことはある(0.147.0 の一覧に当時の種の
 *  `gpt-6-astra` は無かった、#1260 の実測)。 */
export const listedOpenaiModels = new Map(
  SEED_EXECUTION_SETTINGS.filter((row) => row.provider === "openai").map((row) => [row.model, [...EFFORT_LEVELS]]),
);

/** 健全な openai の usage probe(ADR 0116 決定4): openai は観測が健全でないと pickup で
 *  除外されるので、実物の selector を通して openai entry を走らせたいテストが渡す。
 *  使用率は 0% にしない —— 0% は未開始(Idle)で観測の窓から落ちるので(ADR 0128 決定2)、
 *  「健全」が「窓がそもそも無い」に化けて窓の経路を踏まなくなる。probe は時計を受け取らないので、`FakeClock`(1970年から始まる)のどのテストの時刻でも
 *  ペース線の内側にある、半分過ぎた長い窓で表す。 */
export const healthyOpenai = async (): Promise<CodexAppServerProbeResult> => ({
  status: "observed",
  provider: "openai",
  cliVersion: "codex-cli 0.147.0",
  plan: "plus",
  models: listedOpenaiModels,
  windows: [
    {
      name: "primary",
      model: null,
      usedPercent: 10,
      durationMs: 365 * 24 * 3_600_000,
      resetsAt: new Date(182 * 24 * 3_600_000).toISOString(),
    },
  ],
});

/** 実物の `skills/list` 応答の `result`(codex-cli 0.147.0)。採り方は codex-containment.test.ts の読み取りのテストの上。
 *  無印は列挙、closed / one-enabled は閉じた設定を当てた観測。 */
export function codexSkillsList(variant?: "closed" | "one-enabled"): unknown {
  return JSON.parse(
    readFileSync(new URL(`fixtures/codex-skills-list${variant ? `-${variant}` : ""}.json`, import.meta.url), "utf8"),
  );
}

/** 実物の応答の workspace B の entry を、要求された cwd ごとの entry として返す —— 読み手は要求した cwd の entry を要る。 */
export function codexSkillsListAt(cwds: readonly string[], variant?: "closed" | "one-enabled"): unknown {
  const [entry] = (codexSkillsList(variant) as { data: object[] }).data;
  return { data: cwds.map((cwd) => ({ ...entry, cwd })) };
}

/** `codexSkillsListAt` の answer —— 列挙には実物の応答、観測には `observed` の応答を返す。 */
export const answerSkillsList =
  (observed: "closed" | "one-enabled") => (args: readonly string[], cwds: readonly string[]) =>
    codexSkillsListAt(cwds, args.includes("--strict-config") ? observed : undefined);

/** `answerSkillsFromDisk` が読む skill の、checkout の root からの path。 */
export const CODEX_DISK_SKILL = ".agents/skills/flat/SKILL.md";

/** disk を読む Codex の代役の answer —— cwd に `CODEX_DISK_SKILL` があればその cwd の下の path で列挙し、閉じた設定の下でも開いたままと答える。 */
export const answerSkillsFromDisk = (args: readonly string[], cwds: readonly string[]) => ({
  data: cwds.map((cwd) => ({
    cwd,
    skills: existsSync(join(cwd, CODEX_DISK_SKILL)) ? [{ name: "flat", path: join(cwd, CODEX_DISK_SKILL), scope: "repo", enabled: args.includes("--strict-config") }] : [],
    errors: [],
  })),
});

/** Codex app-server に答える fake の Board call(ADR 0259 の skill の列挙と観測)。要求ごとの `result` は
 *  `answer(args, cwds, env)` が返す —— args に `--strict-config` があれば観測、無ければ列挙。cwds は要求の `params.cwds`、env は口に渡した env。
 *  null を返すと口が答えを返さなかった(上限到達)ことにする。`calls` に注文と、stdin に流れた要求(initialize を除く)を残す。 */
export function fakeAppServerCall(answer: (args: readonly string[], cwds: readonly string[], env: NodeJS.ProcessEnv) => unknown) {
  const calls: Array<{ spec: BoardCallSpec; requests: Array<{ method: string; params: any }> }> = [];
  const call = asBoardCall(async (spec: BoardCallSpec, read: (proc: ContainedProcess, done: () => void) => (code: number | null) => unknown) => {
    const io = { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() };
    const finish = read(io as unknown as ContainedProcess, () => {});
    const requests = String(io.stdin.read())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter((request) => request.id > 1);
    calls.push({ spec, requests });
    const results = requests.map((request) => ({ id: request.id, result: answer(spec.args, request.params.cwds, spec.env) }));
    if (results.some(({ result }) => result === null)) return null;
    io.stdout.end([{ id: 1, result: {} }, ...results].map((line) => `${JSON.stringify(line)}\n`).join(""));
    await once(io.stdout, "end");
    return finish(0);
  });
  return { call, calls };
}

/** Claude worker の列挙の ping 2本(workspace cwd の列挙・同梱集合)を skill も subagent も空集合で答える偽物。どの agent も spawn
 *  の前に両方を撃つ(ADR 0335 決定1 / ADR 0354 決定2)が、盤面のテストの fake の容器はそれに答えないので、spawn の手前で済ませる。 */
export const noSkillPings: Pick<ClaudeWorkerOptions, "enumerateSkills" | "enumerateHostSkills"> = {
  enumerateSkills: async () => ({ skills: [], agents: [], slashCommands: [] }),
  enumerateHostSkills: async () => ({ skills: [], agents: [], slashCommands: [] }),
};

/** 列挙には実物の応答を、観測には全部閉じた実物の応答を返す app-server の口 —— skill の閉鎖を駆動しない Codex adapter の
 *  テストが渡す(ADR 0259)。 */
export const closedCodexSkillsCall = (): BoardCall => fakeAppServerCall(answerSkillsList("closed")).call;

/** 1回の spawn の記録(command / args / cwd / env)。 */
export interface SpawnCall {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdin?: "pipe";
}
/** spawn 1本ぶんの stdio。`stdin` は `stdin: "pipe"` で起こしたかに関わらず常にある
 *  —— `stdin: "pipe"` のときだけ持つ `ContainedProcess.stdin` とはここが違う。 */
export interface RecordedProcess {
  stdout: PassThrough;
  stderr: PassThrough;
  stdin: PassThrough;
}
/** Scripted stand-in at the process boundary: records the spawn recipe.
 *  容器の中で走る process の代わりで、stdout / exit / close / error をテストが撃つ。spawn の
 *  たびに新しい stdio を作る —— process ごとの答えは `processes[i]` で個別に読み書き
 *  する。`emitExit` / `emitExitAt` は root の exit と出力の読み切り(close)を続けて撃ち、close は stdout / stderr を終わらせてから撃つ。
 *  2つの間に出力を流すテストだけが `emitExitOnlyAt` / `emitCloseAt` を別々に撃つ(ADR 0201)。 */
export function recordingSpawn() {
  type ExitListener = (code: number | null, signal: NodeJS.Signals | null) => void;
  const calls: SpawnCall[] = [];
  const processes: RecordedProcess[] = [];
  const killed: NodeJS.Signals[] = [];
  const killedByProcess: NodeJS.Signals[][] = [];
  const exited = new Set<number>();
  const exitListeners: ExitListener[][] = [];
  const closeListeners: ExitListener[][] = [];
  const errorListeners: Array<(err: Error) => void> = [];
  const spawn: ContainerSpawn = (command, args, opts) => {
    calls.push({ command, args, cwd: opts.cwd, env: opts.env, ...(opts.stdin && { stdin: opts.stdin }) });
    const io: RecordedProcess = { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough() };
    const index = processes.push(io) - 1;
    const signals: NodeJS.Signals[] = [];
    killedByProcess.push(signals);
    const onExit: ExitListener[] = [];
    const onClose: ExitListener[] = [];
    exitListeners.push(onExit);
    closeListeners.push(onClose);
    return {
      ...io,
      // Node の `ChildProcess.kill` と同じく、exit の後は届かず false を返す
      kill: (signal) => { killed.push(signal); signals.push(signal); return !exited.has(index); },
      on: (event: "exit" | "close" | "error", listener: ExitListener | ((err: Error) => void)) => {
        if (event === "exit") onExit.push(listener as ExitListener);
        if (event === "close") onClose.push(listener as ExitListener);
        if (event === "error") errorListeners.push(listener as (err: Error) => void);
      },
    };
  };
  const emitExitOnlyAt = (index: number, code: number | null, signal: NodeJS.Signals | null) => {
    exited.add(index);
    for (const listener of exitListeners[index] ?? []) listener(code, signal);
  };
  const emitCloseAt = (index: number, code: number | null, signal: NodeJS.Signals | null) => {
    // 本物の子の close は stdio が閉じた後にしか来ない(#3414)—— transcript への pipe もこれで閉じる
    processes[index]?.stdout.end();
    processes[index]?.stderr.end();
    for (const listener of closeListeners[index] ?? []) listener(code, signal);
  };
  const emitExitAt = (index: number, code: number | null, signal: NodeJS.Signals | null) => {
    emitExitOnlyAt(index, code, signal);
    emitCloseAt(index, code, signal);
  };
  const emitExit = (code: number | null, signal: NodeJS.Signals | null) => {
    for (let index = 0; index < exitListeners.length; index++) emitExitAt(index, code, signal);
  };
  const emitError = (err: Error) => {
    for (const listener of errorListeners) listener(err);
  };
  /** Claude worker の task temp(ADR 0257)と config dir(ADR 0354 決定1)を、子を exit させずに消す。盤面を止めた後の
   *  `onTestFinished` から呼べる —— exit を撃つと閉じた DB に後始末が書きにいく。 */
  const removeClaudeTaskTempsAndConfigDirs = () => {
    for (const { env } of calls) {
      // 区画の下の dir だけ —— 盤面の外の path を env に持つ呼び出しもある
      for (const dir of [env.TMPDIR, env.CLAUDE_CONFIG_DIR]) {
        if (dir && /^(tidepool-)?area(-|$)/.test(basename(dirname(dir)))) rmSync(dir, { recursive: true, force: true });
      }
    }
  };
  return { calls, processes, killed, killedByProcess, spawn, emitExit, emitExitAt, emitExitOnlyAt, emitCloseAt, emitError, removeClaudeTaskTempsAndConfigDirs };
}

/** 出力を読み切った session の投影の決着を待てる記録の器(#3414)。ADR 0344 決定1: 投影は transcript の close の後に走る —— 記録の dir や
 *  db を後片付けで先に消すと、消えた transcript や閉じた db を読んで未処理の例外になる。 */
export class SettlingTranscripts extends TranscriptStore {
  /** spawn の event id → transcript へ pipe した子の stdout(偽の子の PassThrough) */
  private readonly outputs = new Map<number, Duplex>();

  override open(...args: Parameters<TranscriptStore["open"]>) {
    const transcript = super.open(...args);
    transcript.stream.once("pipe", (output) => this.outputs.set(args[2], output as Duplex));
    return transcript;
  }

  /** 出力を読み切った session —— transcript へ流す子の出力が終わった(偽の子の close)もの —— の投影待ちの印が外れるまで待つ。
   *  exit を撃たない・spawn に届かなかった session は出力が終わらず投影も走らないので待たない。vitest に依らない ——
   *  Playwright の e2e も `bootTidepool` の停止でここを通る。 */
  async untilSettled(db: Db): Promise<void> {
    const deadline = Date.now() + 5_000;
    for (;;) {
      const unsettled = [...this.outputs].filter(([id, output]) => output.writableEnded && projectionPending(db, id)).map(([id]) => id);
      if (unsettled.length === 0) return;
      if (Date.now() >= deadline) throw new Error(`sessions whose projection never settled: ${unsettled.join(", ")}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  /** transcript が閉じない(投影が走らず印が外れない)とテストが知っている session を待ちから外す。 */
  unawaited(workerSpawnedEventId: number): void {
    this.outputs.delete(workerSpawnedEventId);
  }
}

/** 盤面の runner(`onSessionCloseStep`)を通さずに worker を組むテストの記録の器: 後片付けが記録の dir を消す前に `untilSettled` を待つ。
 *  dir を消す `tempDir` の後、子の exit を撃つ後片付けの前に組む(onTestFinished は後に積んだものが先に走る)。 */
export function settlingTranscripts(db: Db, dir: string): SettlingTranscripts {
  const transcripts = new SettlingTranscripts(dir);
  onTestFinished(() => transcripts.untilSettled(db));
  return transcripts;
}

/** preflight の skills/list(段 1)の app-server の stdout。 */
export const skillsListAnswer = (result: unknown) => `{"id":1,"result":{}}\n${JSON.stringify({ id: 2, result })}\n`;
/** skill を持たない cwd の skills/list の `result`。 */
export const emptySkillsList = (cwd: string) => ({ data: [{ cwd, skills: [], errors: [] }] });

/** app-server の stdin に流れた要求の列(`initialize` / `initialized` の前置きを含む)。 */
async function writtenRequests(proc: RecordedProcess): Promise<Array<{ method: string; params?: unknown }>> {
  const written = await vi.waitFor(() => {
    const chunk = proc.stdin.read();
    expect(chunk).not.toBeNull();
    return String(chunk);
  });
  return written.trim().split("\n").map((line) => JSON.parse(line));
}

/** app-server の stdin に流れた skills/list の要求の `cwds[0]` —— preflight は検査ごとに作る空の cwd を名指すので、
 *  fake はそれを読んで同じ cwd の entry で答える。 */
export async function requestedSkillsListCwd(proc: RecordedProcess): Promise<string> {
  const requests = await writtenRequests(proc);
  return (requests.find((request) => request.method === "skills/list")!.params as { cwds: string[] }).cwds[0]!;
}

// 2026-11-07 に Lima VM で codex-cli 0.163.0 の実物へ撃った `config/read`(includeLayers: true、cwd は空のディレクトリ、`-c model="x"`)
// と `configRequirements/read`(盤面の `forced_login_method` の `-c` を当てた session)の result。version の hash を省き、
// requirements の他の key(すべて null)を省いてある
/** 盤面の列挙の内側の層と、内容を持たない system の層を返す `config/read` の `layers`(ADR 0358 決定4)。system は file が無いので config が空で報告される。 */
export const conformingConfigLayers = (codexHome: string): unknown[] => [
  { name: { type: "sessionFlags" }, version: "sha256:0", config: { model: "x" } },
  { name: { type: "user", file: join(codexHome, "config.toml"), profile: null }, version: "sha256:0", config: {} },
  { name: { type: "system", file: "/etc/codex/config.toml" }, version: "sha256:0", config: {} },
];
/** 盤面自身の `-c` だけを当てた `configRequirements/read` の `result`。 */
export const boardConfigRequirements = { supportsIndependentSpeedModes: true, requirements: { allowedLoginMethods: ["chatgpt"] } };

/** 盤面が preflight で宣言する hook の、`hooks/list` から読んだ登録(`observedHooks` の形)。盤面 verb の門(ADR 0130 決定1)と、
 *  placeholder の台帳に書く子の操作の hook 5つ(ADR 0452 決定3 / ADR 0547 決定3)と、placeholder の Hook の台帳に書く hook 2つ(ADR 0469 決定1)。command は
 *  宣言の文字列そのまま —— 盤面の node の絶対 path(ADR 0520 決定2)に、script と台帳を shell の単語として渡す(Codex は `$SHELL -lc` で走らせる)。 */
export function boardHookRegistrations(codexHome: string) {
  // v2 の子の操作と、v1 の子の操作(閉じるために台帳へ届ける)。Codex の matcher は正規表現で、端を固定しない
  const CHILD_OPERATIONS = "^(collaboration.*|spawn_agent|multi_agent_v1.*)$";
  const HOOK_LEDGER_CALLS = "^(Bash|apply_patch)$";
  const hook = (script: string) => `'${process.execPath}' '${join(codexHome, "tidepool-hooks", script)}'`;
  const ledgerHook = (name: string) => `${hook("ledger.mjs")} '${join(codexHome, "tidepool-ledgers", name)}'`;
  const ledger = ledgerHook("placeholder.jsonl");
  const registration = (event: string, matcher: string | null, command: string) => ({ event, matcher, enabled: true, source: "sessionFlags", command });
  return [
    registration("preToolUse", "mcp__tidepool__.*", hook("main-thread-mcp.mjs")),
    registration("preToolUse", CHILD_OPERATIONS, ledger),
    registration("preToolUse", HOOK_LEDGER_CALLS, ledgerHook("placeholder.hooks.jsonl")),
    registration("postToolUse", CHILD_OPERATIONS, ledger),
    registration("postToolUse", HOOK_LEDGER_CALLS, ledgerHook("placeholder.hooks.jsonl")),
    registration("subagentStart", null, ledger),
    registration("subagentStop", null, ledger),
    registration("preModelRequest", null, ledger),
  ];
}

/** `createCodexCapabilityCheck(options)()` を `recordingSpawn` + `passthroughContainers`
 *  で駆動し、preflight を指定した停止点まで進める(issue #874)。段の並びは --version(0)・
 *  skills/list(1)・prompt-input(2)・features list(3)・sandbox probe ×2(4, 5)・work app-server(6)・
 *  review app-server(7)。停止点までの段は exit 0 で、照合を通る応答で通す —— 固定版の --version、skills/list は
 *  `skillsList(cwd)`(既定は skill 無し)、prompt-input は user item の marker だけ、features list は snapshot どおり、
 *  work app-server は盤面の hook の登録・`configLayers(codexHome)`(既定は列挙の内側だけ)・盤面自身の requirements。
 *  層の folder の stat は `statFolder`(既定はどの folder も ENOENT —— 実機の `/etc/codex` を test が読まない)。
 *  `complete` は review app-server まで通して検査を終わらせる。停止した spawn の `spawn` / `capability`(promise)/ `index` を返す —
 *  段の並びと応答の文字列はこの関数の中にしか現れない。呼び出し側は返った `index` で
 *  `spawn.calls[index]` / `spawn.emitExitAt(index, …)` を読み書きする。review 停止での
 *  work 側の index は `index - 1`。`listedCwd` は skills/list の要求が名指した cwd(検査ごとの空の cwd)、
 *  `workAppServerRequests` は review 停止と `complete` で work app-server の stdin に流れた要求の列。 */
export async function driveCodexPreflight(
  stop: "sandboxProbe" | "workAppServer" | "reviewAppServer" | "complete",
  overrides: {
    codexHome?: string;
    /** spawn ごとの HOME の置き場(canary の read の行を作る)。既定は使い捨ての dir。 */
    codexHomesDir?: string;
    skillsList?: (cwd: string) => unknown;
    configLayers?: (codexHome: string) => unknown[];
    statFolder?: (folder: string) => unknown;
    cliVersion?: string;
  } = {},
) {
  const spawn = recordingSpawn();
  const { boardCall, containers } = containerHarness(passthroughContainers(spawn.spawn));
  const codexHome = overrides.codexHome ?? await tempDir("tidepool-codex-home-");
  const statFolder = overrides.statFolder ?? (() => {
    throw Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
  });
  const codexHomesDir = overrides.codexHomesDir ?? await tempDir("tidepool-codex-homes-");
  const capability = createCodexCapabilityCheck({ executable: "/opt/tidepool/bin/codex", codexHome, codexHomesDir, call: boardCall, statFolder })();

  let listedCwd = "";
  const before = stop === "sandboxProbe" ? [0, 1, 2, 3] : [0, 1, 2, 3, 4, 5];
  for (const i of before) {
    await vi.waitFor(() => expect(spawn.calls).toHaveLength(i + 1));
    if (i === 0) spawn.processes[0]!.stdout.write(`${overrides.cliVersion ?? CODEX_CLI_VERSION}\n`);
    if (i === 1) {
      listedCwd = await requestedSkillsListCwd(spawn.processes[1]!);
      spawn.processes[1]!.stdout.write(skillsListAnswer((overrides.skillsList ?? emptySkillsList)(listedCwd)));
    }
    if (i === 2) spawn.processes[2]!.stdout.write(JSON.stringify([{ role: "user", content: [{ text: CODEX_PROMPT_MARKER }] }]));
    if (i === 3) {
      spawn.processes[3]!.stdout.write(Object.entries(CODEX_FEATURE_SNAPSHOT).map(([name, state]) => `${name} stable ${state}\n`).join(""));
    }
    spawn.emitExitAt(i, 0, null);
  }
  await vi.waitFor(() => expect(spawn.calls).toHaveLength(before.length + 1));

  let workAppServerRequests: Array<{ method: string; params?: unknown }> = [];
  if (stop === "reviewAppServer" || stop === "complete") {
    const workIndex = before.length; // 6: work app-server
    workAppServerRequests = await writtenRequests(spawn.processes[workIndex]!);
    const hooks = boardHookRegistrations(codexHome).map(({ event, ...rest }) => ({ eventName: event, ...rest }));
    spawn.processes[workIndex]!.stdout.write([
      { id: 1, result: {} },
      { id: 2, result: { data: [{ hooks }] } },
      { id: 3, result: { config: {}, origins: {}, layers: (overrides.configLayers ?? conformingConfigLayers)(codexHome) } },
      { id: 4, result: boardConfigRequirements },
    ].map((line) => `${JSON.stringify(line)}\n`).join(""));
    spawn.emitExitAt(workIndex, 0, null);
    await vi.waitFor(() => expect(spawn.calls).toHaveLength(workIndex + 2));
  }
  if (stop === "complete") {
    spawn.processes[before.length + 1]!.stdout.write('{"id":1,"result":{}}\n');
    spawn.emitExitAt(before.length + 1, 0, null);
  }

  return { spawn, capability, index: spawn.calls.length - 1, listedCwd, workAppServerRequests, areaPath: containers.areaPath };
}

/** `claude -p --output-format json` の封筒が報告する usage —— 答えを取りに行く Board call は、これが無いと失敗する(ADR 0299 決定4)。 */
export const CLI_ENVELOPE_USAGE = {
  total_cost_usd: 0.000586,
  usage: { input_tokens: 506, output_tokens: 16, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
};

/** 口へ出た注文を写し取り、答えを返さない(null)偽の口。 */
export function specRecordingCall() {
  const specs: BoardCallSpec[] = [];
  const call = asBoardCall(async (spec: BoardCallSpec) => (specs.push(spec), null));
  return { call, specs };
}

/** `exec` を `execThrough` 越しに呼ぶ ExecFn —— `exec` が受け取る args は、答えの姿勢を足して口へ出る最終の argv(ADR 0341 決定2)。 */
export const answerExec = (exec: ExecFn): ExecFn =>
  execThrough(
    asBoardCall(async (spec: BoardCallSpec) => ({ exitCode: 0, stdout: await exec(spec.command, spec.args, spec.env, spec.input), stderr: "" })),
    "answer",
  );

/** 差し替え先が無いまま終わった拒否に CLI が合成する root の assistant 行(ADR 0416 決定2)。固定版 2.1.286 の binary の読みで、
 *  実物は未観測(#1614)。top-level の欄の並びは CLI の実物の合成行(fixture worker-session-cap-429.stream.jsonl)と同じ。
 *  `stop_details` の中の鍵は API の素通しで、対話モードの保存 transcript(2.1.294)で見た形。`category` を省くと鍵ごと無い。 */
export const syntheticRefusalLine = (id: string, category?: string | null) => ({
  type: "assistant",
  message: {
    diagnostics: null,
    id,
    container: null,
    model: "<synthetic>",
    role: "assistant",
    stop_details: { type: "refusal", ...(category !== undefined && { category }), explanation: "…" },
    stop_reason: "refusal",
    stop_sequence: "",
    type: "message",
    usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    content: [{ type: "text", text: "API Error: …" }],
    context_management: null,
  },
  parent_tool_use_id: null,
  session_id: "…",
  uuid: "…",
  timestamp: "…",
  error: "invalid_request",
  request_id: "req_…",
  is_api_error_message: true,
});

/** Answer-fetching Board call stdout: init and the whole final result, one JSON object per line. */
export const boardCallStream = (result: object) =>
  [JSON.stringify({ type: "system", subtype: "init" }), JSON.stringify({ type: "result", ...result })].join("\n");

/** API の失敗で終わった走行の stream-json: 失敗の種類 `error` を持つ `<synthetic>` の assistant 行と result 行。欄は 2.1.355 の実測(#394)——
 *  ログインなし・更新の拒否・期限切れ・空の token はどれも `authentication_failed` と null で、行の形に差は無い。 */
export const cliFailureStream = (error: string, api_error_status: number | null, usage: object = {}) =>
  `${[
    { type: "system", subtype: "init" },
    { type: "assistant", message: { model: "<synthetic>", content: [{ type: "text", text: "…" }] }, parent_tool_use_id: null, error },
    { type: "result", subtype: "success", is_error: true, api_error_status, terminal_reason: "api_error", result: "…", ...usage },
  ]
    .map((line) => JSON.stringify(line))
    .join("\n")}\n`;

/** model turn を立てる probe の4つの envelope(成功・401・行の拒否・envelope 無し)を `[exitCode, envelope]` で(ADR 0299 決定3・4) */
export const PROBE_ENVELOPES: Array<[number, object | null]> = [
  [0, { ...CLI_ENVELOPE_USAGE, is_error: false, result: "OK" }],
  [1, { ...CLI_ENVELOPE_USAGE, is_error: true, api_error_status: 401 }],
  [1, { ...CLI_ENVELOPE_USAGE, is_error: true, api_error_status: 404 }],
  [1, null],
];
/** PROBE_ENVELOPES の1つを返す probe の command */
export const probeCommand = (exitCode: number, envelope: object | null) => async () => ({
  exitCode,
  stdout: envelope === null ? "not json" : boardCallStream(envelope),
});

/** CLI_ENVELOPE_USAGE を盤面の usage の形で */
export const BOARD_CALL_USAGE = {
  input_tokens: 506,
  output_tokens: 16,
  cache_read_tokens: 0,
  cache_creation_tokens: 0,
  estimated_cost_usd: 0.000586,
};

/** 用途を名指さない Board call が runner から受け取る `--system-prompt` の文面(ADR 0296 決定6)。用途ごとの
 *  client がこれと同じ文面を撃つことを、文面の写しも export も持たずに言うための読み口。 */
export async function boardCallSystemPrompt(): Promise<string> {
  let args: string[] = [];
  await runClaudeBoardCallJson(
    {
      exec: async (_command, a) => {
        args = a;
        return boardCallStream({ ...CLI_ENVELOPE_USAGE, result: "{}" });
      },
      label: "system prompt probe",
      prompt: "p",
      setting: { provider: "anthropic", model: "sonnet", effort: "low" },
      reasoning: true,
    },
    z.object({}),
  );
  const i = args.indexOf("--system-prompt");
  if (i === -1) throw new Error("the runner passed no --system-prompt");
  return args[i + 1]!;
}

/** `path` の記録を、盤面が上限で切った記録にする —— 盤面が台帳に印を足す手そのもので、既にある中身の後ろに印の行が付く。 */
export function cutAtLimit(path: string): void {
  const idle = () => new PassThrough();
  const transcript = { streamPath: "", stream: idle(), stderr: idle(), limit: 0 } as unknown as Parameters<typeof recordSession>[1];
  recordSession({ stdout: idle(), stderr: idle() }, transcript, { subagent_ledger: path }, () => {})();
}

/** 盤面が上限で切った記録の末尾に足す行。 */
export function cutMarkLine(): string {
  const dir = mkdtempSync(join(tmpdir(), "tidepool-cut-mark-"));
  try {
    cutAtLimit(join(dir, "record"));
    return readFileSync(join(dir, "record"), "utf8").trimEnd();
  } finally {
    rmSync(dir, { recursive: true });
  }
}
