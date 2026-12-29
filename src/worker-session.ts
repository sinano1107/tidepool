import { basename } from "node:path";
import type { ResolvedAgent } from "./agent.js";
import { boardProse, taskPrompt } from "./board-prose.js";
import { readLines, readStderrTail, sendWorkerPrompt, settleOnOutputClose } from "./child-stream.js";
import type { Clock } from "./clock.js";
import type { Db } from "./db.js";
import { appendEvent, type EventPayload, type ResourceStop, type RowRefusal, type WorkerStreamExitFields } from "./events.js";
import type { ExecutionSetting } from "./execution-setting.js";
import type { githubVerbSurface } from "./github-verbs.js";
import { buildMemoryInjection, buildMetaReviewMaterial, type InjectionQuery, recordMemoryInjection, recordMetaReviewMaterial, registryDeclarations } from "./memory.js";
import { markProjectionPending, projectWhenTranscriptCloses } from "./precedent.js";
import { isSpawnFailure, type ProcessContainers } from "./process-container.js";
import type { ProxiedGrant, UpstreamToolList } from "./proxied-mcp.js";
import { registerQuarantine } from "./quarantine.js";
import type { Harness, Registry } from "./registry.js";
import { closeSessionActions } from "./session-close.js";
import type { Task, TaskVerbSwap } from "./tasks.js";
import type { TeardownAction } from "./teardown.js";
import { promptInput, recordSession, type Transcript, type TranscriptStore, workerPromptRecord } from "./transcript-store.js";
import { settleFailure } from "./unattended-failure.js";
import { RECLAIM_TIMEOUT } from "./watchdog.js";
import type { SpawnFailure, WorkerExit, WorkerExitClassification, WorkerExitFacts } from "./worker.js";
import type { RunPlace, spawnSkillInjection, WorkspaceConfig } from "./workspace.js";

/** 起動の形: 容器の中で走らせるコマンドと、stdin で渡す文と、Harness の hook が書く台帳の置き場(Transcript と同じ上限で見張る)。 */
export interface LaunchForm {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
  prompt: string;
  ledgers: Parameters<typeof recordSession>[2];
}

/** 出力の1行で見つけた、session をその場で止める停止。`toExit` は exit の停止にも載せるか —— 載せない停止は、ターンが走った後のもので、
 *  報告なき exit の failure question を残す(ADR 0331 帰結 #2703 / ADR 0473 決定2)。 */
export type LineStop =
  | { stop: ResourceStop; toExit: true }
  | { stop: { quarantine: "harnessContainment"; value: Harness; reason: string }; toExit: false };

/** exit の時点で決まっている事実。 */
export interface SessionExit {
  fields: WorkerStreamExitFields;
  /** 行の拒否(ADR 0184 決定3)。登録するのは exit を受けた盤面の決定で、module は渡すだけ。 */
  refusal?: Omit<RowRefusal, "worker_spawned_event_id">;
  /** exit で見つけた資源の停止。 */
  stop?: ResourceStop;
  /** 上限到達。後から決まるなら、同じ読みが見つけた停止と読み直しの結果も一緒に解決する(ADR 0309 / ADR 0348 決定4)。reject しない。 */
  cap: { capInterrupted: boolean } | Promise<LateExit>;
}

export interface LateExit {
  capInterrupted: boolean;
  stop?: ResourceStop;
  usage_recheck: NonNullable<WorkerExit["usage_recheck"]>;
}

type WorkerSpawned = Extract<EventPayload, { kind: "worker_spawned" }>;

/** 1つの session について Harness の adapter が値で答えること(ADR 0544 決定2)。 */
export interface HarnessSession {
  /** `worker_spawned` に載せる Harness ごとの事実。空の列は、欄ごと載せない。 */
  facts: Pick<WorkerSpawned, "harness" | "cli_version" | "skills"> &
    Required<Pick<WorkerSpawned, "unlock_missing" | "unlock_dropped_keys" | "write_target_instructions">>;
  /** この Harness の機構の名前で書いた Board doctrine(ADR 0157 決定2)。 */
  doctrine: string;
  /** この session が走る Review command allowlist の前置(`boardProse`)。その床を持たない session には無い。 */
  reviewAllowedCommands?: readonly string[];
  /** 盤面の文と task の文の間に置く、workspace の指示の節(ADR 0448 決定6)。自分で読む Harness には無い。 */
  workspaceInstructions?: string;
  /** 起動の形と、それに要る file の用意。Transcript を開いた後に1度だけ聞く —— 台帳の置き場と上限は `worker_spawned` の id と Transcript の
   *  上限で決まり、記録の器への最初の書き込みは Transcript を開くことである(ADR 0266 決定4)。`prompt` は記録したとおりの文。 */
  launchForm(opened: { spawnedEventId: number; limit: number; prompt: ReturnType<typeof promptInput> }): LaunchForm;
  readLine(line: string): LineStop | undefined;
  /** 出力を読み切った(か、待つのをやめた)後に1度だけ聞く。 */
  exit(root: Pick<WorkerExit, "exit_code" | "stderr_tail">): SessionExit;
  /** 畳み込みの合図。`delivered` は、合図が root に届くたびに知らせる。 */
  foldUp: { signal: NodeJS.Signals; delivered?(): void };
}

/** pickup された session の名乗りと、その一時 dir の消し方。 */
export interface PickedUpSession {
  taskId: string;
  sessionId: number;
  agent: string;
  removeDirs(): void;
}

/** 検査を通った session の、どの Harness でも同じ材料。 */
export interface CheckedPickup {
  task: Task;
  registry: Registry;
  /** 層・許可ドメイン・記憶の実環境。走る場所は `place`。 */
  workspace: WorkspaceConfig;
  place: RunPlace;
  agent: ResolvedAgent;
  injection: ReturnType<typeof spawnSkillInjection>;
  setting: ExecutionSetting;
  query: InjectionQuery | undefined;
  verbs: TaskVerbSwap;
  github: ReturnType<typeof githubVerbSurface>;
  proxied: readonly ProxiedGrant[];
  proxiedTools: Record<string, UpstreamToolList> | null;
}

/** 起動の失敗を記録する手(`spawnFailureRecorder`)を持った session。 */
export interface LaunchingSession extends PickedUpSession {
  spawnFailed(failure: SpawnFailure): void;
}

export interface WorkerSessionBoard {
  db: Db;
  clock: Clock;
  containers: ProcessContainers;
  transcripts: TranscriptStore;
  /** 解決済みの基点。既定で補わない —— 別の dir で引くと、meta-review の材料が宣言を引けず session を落とす。 */
  workspacesDir: string;
  /** ADR 0201 決定2: root の exit から出力の読み切りを待つ上限。不在は watchdog と同じ既定。 */
  reclaimTimeout?: number;
  onSpawnFailed(taskId: string, sessionId: number, failure: SpawnFailure, record: () => void): void;
  onWorkerExited(taskId: string, exit: WorkerExit, facts: WorkerExitClassification): void;
  onSessionCloseStep(taskId: string, spawnId: number, step: () => void): unknown;
}

/** worker session の、起動前の検査の後から片付けまでの手順の並び(ADR 0544 決定1)。Harness ごとの違いは `HarnessSession` の答えだけ。 */
export class WorkerSessions {
  /** 走っている root を task id で引く —— 畳み込み停止の送達先(#9)。強制回収は容器の側なので root 1本でよい。 */
  private readonly running = new Map<string, { foldUp(): void }>();

  constructor(private readonly board: WorkerSessionBoard) {}

  /** ADR 0118: worker が1度も走らなかった pickup を盤面の一撃へ渡す手。観測点(起動前の検査・`start` が返った後の throw・spawn の error)が
   *  1つの起動で共有し、記録は1度だけ(ADR 0544 決定3)。 */
  spawnFailureRecorder({ taskId, sessionId, agent, removeDirs }: PickedUpSession): (failure: SpawnFailure) => void {
    let recorded = false;
    return (failure) => {
      if (recorded) return;
      removeDirs();
      const { error_code, message } = failure;
      // ADR 0342 決定6: 書く行為は盤面の一撃に渡し、失敗の記録と同じ tx で書く。`kind` は event の型に無い
      this.board.onSpawnFailed(taskId, sessionId, failure, () =>
        appendEvent(this.board.db, { taskId, actorId: agent, origin: "board", payload: { kind: "spawn_failed", error_code, message }, at: this.board.clock.now() }));
      // ADR 0342 決定5: 印は一撃が返った後 —— 失敗した書き込みを記録済みと読まない
      recorded = true;
    };
  }

  /** 検査を通った session を記録し、文面を組み、Transcript を開いて走らせる。同期で投げた失敗は、呼び手の `start` が返った後の catch が受ける
   *  —— 開けない Transcript の `RecordContainerError` も(process は1つも起きない、ADR 0266 決定4)。 */
  launch(session: LaunchingSession, pickup: CheckedPickup, harness: HarnessSession): void {
    const { db, clock, transcripts, workspacesDir } = this.board;
    const { task, registry, workspace, place, agent, injection, setting, verbs, github, proxied } = pickup;
    const { definition, profile } = agent;
    const { unlock_missing, unlock_dropped_keys, write_target_instructions, ...facts } = harness.facts;
    // ADR 0544 決定3: 検査の後に読む —— 検査の間に人間が無効にした記憶を届けない
    const memory = buildMemoryInjection(db, task, workspace, agent.name, pickup.query);
    // ADR 0180 決定2・追記 #1239 / ADR 0279 決定2: meta-review は INDEX の代わりに指針の節を受け、主題の材料の節がその後ろに続く
    const material = buildMetaReviewMaterial(db, task.id, registryDeclarations(registry, workspacesDir), Object.values(registry.agents));
    // ADR 0149 決定2: `worker_spawned` → transcript の同期 open → spawn。transcript の file 名はこの event の id で session ごとに一意になる
    // (issue #379)。書くのは起動の**試み**で、process が起きなくてもどの欄も真である —— 続く spawn_failed が対を閉じる(issue #127)。
    // ADR 0405 決定2: 注入の記録は `worker_spawned` の id を指すので同じ transaction で書く。id は transaction の戻り値から取る ——
    // callback の中で外の変数に入れると、巻き戻った後に存在しない id が残る
    const spawnedEventId = db.transaction(() => {
      const id = appendEvent(db, {
        taskId: task.id,
        // 実際に走る agent の名義(ADR 0012 / issue #36)—— 盤面の既定 agent ではない
        actorId: agent.name,
        origin: "board",
        payload: {
          kind: "worker_spawned",
          registry_commit: registry.commit,
          definition_version: definition.version,
          // ADR 0110 決定3: 選んだ実行設定とその出所
          provider: setting.provider,
          model: setting.model,
          effort: setting.effort,
          tier_id: setting.tier_id,
          source: setting.source,
          ...facts,
          ...(unlock_missing.length > 0 && { unlock_missing }),
          ...(unlock_dropped_keys.length > 0 && { unlock_dropped_keys }),
          ...(github.hidden && { github_operations_hidden: github.hidden }),
          ...(write_target_instructions.length > 0 && { write_target_instructions }),
          proxied_tools: pickup.proxiedTools,
        },
        at: clock.now(),
      });
      recordMemoryInjection(db, task.id, agent.name, id, memory, clock.now());
      if (material) recordMetaReviewMaterial(db, task.id, agent.name, id, material, clock.now());
      return id;
    })();
    // ADR 0157 決定1・3: 盤面が書いた文面はどの Harness でも同じ正本から、この spawn の id で組む(ADR 0295 決定4)。
    // 組むのは open の前 —— 渡す部分の列そのものが transcript の3本目(ADR 0313 決定1)
    const parts = boardProse({
      db,
      recordDir: transcripts.dir,
      registry,
      task,
      spawnedEventId,
      definition,
      workspaceSkillNames: injection.carried,
      skillCallNames: injection.skillCallNames,
      injectedSkills: { workspace: place.name, skills: injection.injected },
      prBodyForm: injection.prBodyForm && { workspace: place.name, ...injection.prBodyForm },
      profile,
      doctrine: harness.doctrine,
      verbs,
      githubVerbs: github.verbs,
      proxied,
      allowedDomains: workspace.allowed_domains,
      reviewAllowedCommands: harness.reviewAllowedCommands,
      memory,
      material,
    });
    const record = workerPromptRecord(facts.harness, parts, taskPrompt(task), harness.workspaceInstructions);
    // shortcut: open からここより下が同期で投げると(起動の形の file の書き込み・spawn)、開いた Transcript の2本の fd は閉じず、投影待ちの印も
    // 残る(ADR 0118 の question が1枚ずつ立つ稀な経路、#4557)。積み上がりが観測されたら destroy する。
    const transcript = transcripts.open(task.id, session.sessionId, spawnedEventId, record);
    // issue #2570: 停止の帰責の門はこの session の Episode の投影が決着するまで開かない
    markProjectionPending(db, spawnedEventId);
    const form = harness.launchForm({ spawnedEventId, limit: transcript.limit, prompt: promptInput(record) });
    this.run({ ...session, spawnedEventId, transcript }, form, harness);
  }

  /** 開いた Transcript の下で session を走らせる。 */
  private run(
    session: LaunchingSession & { spawnedEventId: number; transcript: Transcript },
    form: LaunchForm,
    harness: HarnessSession,
  ): void {
    const { db, clock, containers } = this.board;
    const { taskId, sessionId, agent, spawnedEventId, transcript } = session;
    const container = String(sessionId);
    const command = basename(form.command);
    const forceReclaim = () => containers.forceReclaim(container);
    const register = ({ quarantine, value, reason }: LineStop["stop"]) => registerQuarantine(db, quarantine, value, reason, clock.now());

    // ADR 0099 決定2: 盤面が先に作った容器の中へ spawn するだけ。scheduler を通らずに直接動かされた adapter でも `open` が器を作るので、
    // force / reclaimed の相手が居ない session は生まれない。
    const child = containers.open(container, "worker_session").spawn(form.command, form.args, { cwd: form.cwd, env: form.env, stdin: "pipe" });
    // ADR 0477 決定3: どの記録も session の上限までで、届けば回収する
    containers.watchIngest(container, transcript.limit, (onLimit) => recordSession(child, transcript, form.ledgers, onLimit));
    const finishStderrTail = readStderrTail(child.stderr);
    // 走っている途中の停止は session に1回だけ(登録も強制回収も)
    let stoppedMidRun = false;
    let stopToExit: ResourceStop | undefined;
    const flushStdout = readLines(child.stdout, (line) => {
      const found = harness.readLine(line);
      if (!found || stoppedMidRun) return;
      stoppedMidRun = true;
      console.error(`[worker] stopping the session of task ${taskId}: ${found.stop.reason}`);
      // ADR 0544 決定3: 回収が先 —— 登録が投げても worker は止まる
      forceReclaim();
      register(found.stop);
      if (found.toExit) stopToExit = found.stop;
    });
    const root = {
      foldUp: () => {
        if (child.kill(harness.foldUp.signal)) harness.foldUp.delivered?.();
      },
    };
    this.running.set(taskId, root);
    // issue #127: spawn() の失敗は "error" を撃ち、"exit" は来ない —— worker_exited が書かれないので、ここがこの失敗の観測点である
    child.on("error", (error) =>
      settleFailure("workerSpawnError", error, {
        spawnFailed: () => {
          // "error" は spawn 専用ではない(kill の失敗も撃つ)—— 走っている session を落とさず、worker が1度も走らなかった事実も書かない
          if (!isSpawnFailure(error)) {
            console.error(`[worker] error on task ${taskId}:`, error);
            return;
          }
          this.running.delete(taskId);
          console.error(`[worker] failed to spawn ${command} for task ${taskId}:`, error);
          session.spawnFailed({ error_code: (error as NodeJS.ErrnoException).code ?? null, message: error.message });
        },
      }));

    const settle = (code: number | null, signal: NodeJS.Signals | null, outputClosed: boolean) => {
      if (this.running.get(taskId) === root) this.running.delete(taskId);
      // 最後の chunk は改行で終わるとは限らない —— 残りの行を読んでから exit の事実を聞く
      flushStdout();
      const process = { exit_code: code, signal, stderr_tail: finishStderrTail() };
      if (code !== 0) console.error(`[worker] ${command} exited with ${signal ?? code}`);
      const { fields, refusal, stop, cap } = harness.exit(process);
      const { reported_error, last_message, model_swaps, refusals } = fields;
      const exit: WorkerExit = {
        ...process,
        reported_error,
        last_message,
        ...(model_swaps.length > 0 && { model_swaps }),
        ...(refusals.length > 0 && { refusals }),
      };
      const registered = (stop: ResourceStop) =>
        ({ registered: { kind: "session_stopped_by_resource", ...stop, worker_spawned_event_id: spawnedEventId } }) as const;
      // 上限到達と停止の値が決まった時に決まる残り。時刻もここで1度だけ読む —— 所要時間はこれから導くので、受理の撃ち直しが受理の時刻を
      // 書かない(ADR 0315 決定2)。`!` で読めるのは、runner が分類を待ってから `writes` を撃つから(ADR 0342 決定6)
      let decided!: { at: Date; stop?: ResourceStop };
      const decide = (late: { capInterrupted: boolean } & Partial<LateExit>): WorkerExitFacts => {
        // ADR 0338 決定1: 停止は1 session に1つ。
        // shortcut: exit で見つけた停止と後から決まる停止が重なる形は未実測で、先のものを残す。観測されたら束に2つ載せる(ADR 0348 決定4)
        const lateStop = stop ? undefined : late.stop;
        decided = { at: clock.now(), stop: lateStop };
        if (late.usage_recheck) exit.usage_recheck = late.usage_recheck;
        return { capInterrupted: late.capInterrupted, ...(lateStop && { stop: registered(lateStop) }) };
      };
      // 決まっている値を Promise にしない —— 盤面が決める時点がずれる
      const classification = cap instanceof Promise ? cap.then(decide) : decide(cap);
      // ADR 0342 決定6: step を組んで並べるのはここで、撃つのは盤面の runner —— 投げたら受理がその step から撃ち直す。
      // ADR 0544 決定3: 資源の停止は worker_exited より先 —— 間で盤面が落ちても停止は残り、exit は起動時の復旧が書く
      const writes: TeardownAction[] = [
        ...(stop || cap instanceof Promise
          ? [() => {
              const found = stop ?? decided.stop;
              if (found) register(found);
            }]
          : []),
        ...closeSessionActions(
          db,
          () => ({
            taskId,
            actorId: agent,
            payload: { kind: "worker_exited", ...exit, worker_spawned_event_id: spawnedEventId, output_closed: outputClosed, ...fields },
            at: decided.at,
          }),
          session.removeDirs,
          () => projectWhenTranscriptCloses(db, transcript.stream, { workerSpawnedEventId: spawnedEventId, transcriptPath: transcript.streamPath, taskId },
            (step) => this.board.onSessionCloseStep(taskId, spawnedEventId, step)),
        ),
      ];
      // shortcut: 行の拒否が資源の停止と同じ session に重なる形は未実測で、重なれば未登録の行の拒否を残す側を取る。観測されたら束に2つ載せる
      const known = stop ?? stopToExit;
      const handed = refusal ? { refusal: { ...refusal, worker_spawned_event_id: spawnedEventId } } : known && registered(known);
      // ADR 0309: exit は分類を待たずに渡す。帰結は exit を受けた盤面が決める(ADR 0338 決定2)
      this.board.onWorkerExited(taskId, exit, {
        sessionId,
        workerSpawnedEventId: spawnedEventId,
        turnRan: fields.turn_ran,
        ...(handed && { stop: handed }),
        classification,
        writes,
      });
    };
    // ADR 0109 決定4: root process の exit は、容器に残るものが**孤児である証拠**である —— 行儀よく exit するのを待たずに強制回収を撃つ。
    // 読み切りより先に撃っても root が書き終えた出力は失われず、孤児が出力の口を握っていても読み切りが来る(ADR 0201 決定1)。これは
    // **送達であって回収の完了ではない**: 門は回収済み観測ただ1つで、後始末はその後ろでしか走らない(ADR 0099 決定1)。
    settleOnOutputClose(child, clock, this.board.reclaimTimeout ?? RECLAIM_TIMEOUT, forceReclaim, settle);
    sendWorkerPrompt(child, form.prompt, `[worker] could not send prompt for task ${taskId}:`, forceReclaim);
  }

  /** 畳み込み停止の合図を送る(ADR 0099 決定1)。知らない / 既に終わった task へは no-op。 */
  gracefulStop(taskId: string): void {
    this.running.get(taskId)?.foldUp();
  }

  /** `start` が返った後に投げた起動の片付け: 走行中の印を外す。 */
  forget(taskId: string): void {
    this.running.delete(taskId);
  }
}
