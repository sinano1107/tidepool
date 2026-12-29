import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_EMAIL_DOMAIN } from "./commit-references.js";
import type { EventPayload, ModelSwap, RowRefusal } from "./events.js";
import type { ExecutionSetting } from "./execution-setting.js";
import type { InjectionQuery } from "./memory.js";
import { canonicalHarness, type Harness } from "./registry.js";
import type { SessionStoppedByResource, Task } from "./tasks.js";
import type { TeardownAction } from "./teardown.js";

export type SpawnFailure = Pick<Extract<EventPayload, { kind: "spawn_failed" }>, "error_code" | "message"> & {
  /** 同じ tree を読む限り retry が同じ失敗になる task の失敗(ADR 0360 決定3 / ADR 0379 決定4)と、
   *  帰り先の無い系譜の task の fork 元(ADR 0421 決定3 / ADR 0380 決定3)と、spawn の時点で初めて見える worker に届けない節の
   *  宣言の不一致(`withheld-sections-mismatch`、ADR 0498 決定4)と skill の名前の重なり(`skill-name-overlap`、決定6)—— 書き手に返せず、
   *  同じ tree の retry は同じ失敗になる。event には載せない。
   *  `repo-disagreement` は spawn の失敗でなく、入口の後の登録し直しで止まった pickup(ADR 0419 決定1・2)—— question は入口のもの。
   *  この経路に乗せるのは、scheduler の持つ worker の無い pickup の一撃のうち failure question を書いて `todo` へ戻すのがこれだけだから
   *  で、別の deps を足すと scheduler を組むすべての盤面と test に写しが要る(#3922)。 */
  kind?: "unhideable-task-settings" | "unhideable-task-skills" | "no-return-lineage" | "withheld-sections-mismatch" | "skill-name-overlap" | "repo-disagreement";
};

/** 盤面の env から名指しで写す(ADR 0358 決定2)—— 盤面に無い名前は鍵ごと載せない。 */
export function boardEnvByName(...names: string[]): NodeJS.ProcessEnv {
  return Object.fromEntries(names.flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]]])));
}

/** ADR 0358 決定2: worker の形の env の土台 —— Harness の adapter はこの上に自分の注入一式だけを載せる。盤面の env は名指しで
 *  読み、spread しない(列挙の外は届かない、決定1)。`HOME` は Claude の credentials の置き場のため(ADR 0354 決定1)、git config の
 *  2つは `HOME` が運ぶ host の git config を閉じる。`TMPDIR` は temp を渡す呼び出しだけが持ち、渡さない Board call には口が worker の区画の dir を足す。
 *  ADR 0460 決定3: 道具が `$HOME` の下に書く先(XDG の4変数と、XDG に従わない npm の cache)も temp を渡す呼び出しだけが持ち、
 *  temp の下に向ける —— worker の sandbox では、Harness 本体の `$HOME` は書けない(コマンドには task temp の下の書ける `HOME` を
 *  別に渡す、ADR 0518 決定1 / ADR 0521 決定1)。提供元ごとには分けない。npm の userconfig を `/dev/null` に
 *  するのは書き込み先でなく、`HOME` が運ぶ host の `~/.npmrc`(registry の token を持ちうる)を閉じるため —— git config の2つと同じ。
 *  node の2つ(#4962)も temp を渡す呼び出しだけが持つ。`NODE_USE_ENV_PROXY` は床が渡した proxy の宛先を node に使わせるスイッチで、宛先ではない
 *  (ADR 0358 決定2 の「proxy は渡さない」のまま)—— Claude の床は立てず、無いと node だけが許可ドメイン(ADR 0072 決定1)に届かない。`NODE_NO_WARNINGS` は、それが立つと
 *  node が stderr に書く警告を止める(子 process の stderr を照合するテストが床の中でだけ落ちる)。
 *  ADR 0515 決定1: worker の spawn は `gitConfig` に agent の身元のファイル(`writeAgentGitConfig`)を渡し、検査の起動は渡さない。 */
export function workerBaseEnv(temp?: string, gitConfig = "/dev/null"): NodeJS.ProcessEnv {
  return {
    ...boardEnvByName("PATH", "HOME"),
    ...(temp === undefined
      ? {}
      : {
          TMPDIR: temp,
          XDG_CONFIG_HOME: join(temp, "xdg", "config"),
          XDG_CACHE_HOME: join(temp, "xdg", "cache"),
          XDG_DATA_HOME: join(temp, "xdg", "data"),
          XDG_STATE_HOME: join(temp, "xdg", "state"),
          npm_config_cache: join(temp, "npm-cache"),
          npm_config_userconfig: "/dev/null",
          npm_config_update_notifier: "false",
          NODE_NO_WARNINGS: "1",
          NODE_USE_ENV_PROXY: "1",
        }),
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_CONFIG_NOSYSTEM: "1",
  };
}

/** ADR 0515 決定1: worker の agent の身元を `dir/config` に書いて path を返す —— worker の env の `GIT_CONFIG_GLOBAL` がこれを指す。
 *  env の身元と違い `-c` や repo の config が勝つので、身元を自分で設定する fixture はその身元で commit する。`dir` は worker が読めて
 *  書けない session の dir(書けると `git config --global` が身元を書き換える)。email の domain は完了の門の見分け方(ADR 0462 決定3)。 */
export function writeAgentGitConfig(dir: string, agentName: string): string {
  const path = join(dir, "config");
  // 値は引用も escape もしない —— agent の名前は registry の名前の規則(`[A-Za-z0-9_.-]`、src/registry-name.ts)を読み込みで通っている
  writeFileSync(path, `[user]\n\tname = ${agentName}\n\temail = ${agentName}@${AGENT_EMAIL_DOMAIN}\n`);
  return path;
}

/** worker のコマンドの `HOME`(ADR 0518 決定1 / ADR 0521 決定1)—— task temp の下の dir で、session を閉じると消える。Harness 本体の `HOME` とは別で、
 *  コマンドにだけ届ける(Codex は `commandEnvPolicy`、Claude は `prepareClaudeCommandHome`)。 */
export const commandHome = (taskTemp: string) => join(taskTemp, "home");

/** `commandHome` の空の dir を作って返す —— worker の形の起動は、どの経路も spawn の前にこれを1回呼ぶ。 */
export function makeCommandHome(taskTemp: string): string {
  const dir = commandHome(taskTemp);
  mkdirSync(dir);
  return dir;
}

/** root process の exit の観測(ADR 0145)。証拠は `worker_exited` そのものなので、その部分集合。
 *  `model_swaps` / `refusals` は `worker_exited` の同名の欄の写し(ADR 0215 決定5 / ADR 0416 決定3)で、無ければ欠ける ——
 *  event 側と違い常には置かない(読み手は文面の節だけ)。 */
export type WorkerExit = Pick<Extract<EventPayload, { kind: "worker_exited" }>, "exit_code" | "signal" | "stderr_tail" | "reported_error" | "last_message" | "usage_recheck"> & {
  model_swaps?: ModelSwap[];
  refusals?: (string | null)[];
};

/** 非同期の出所が1度に解決する exit の事実(ADR 0348 決定4)。 */
export interface WorkerExitFacts {
  capInterrupted: boolean;
  stop?: WorkerExitClassification["stop"];
}

/** exit の帰結に要る事実の束(ADR 0338 決定1)。盤面はこれが揃ってから1度だけ決める(決定2)。 */
export interface WorkerExitClassification {
  /** ADR 0353 決定3: この exit を観測した session の pickup event id。 */
  sessionId: number;
  /** この exit を観測した session の worker_spawned event id。後の pickup については決めない。 */
  workerSpawnedEventId: number;
  /** 読み手がモデルのターンを観測したか。同じ観測を `worker_exited.turn_ran` にも残す(ADR 0487 決定4)。 */
  turnRan: boolean;
  /** 1 session に1つ: worker session の module が登録する資源の停止(ADR 0331 決定1 / ADR 0544 決定2、登録は `writes` の中 —— 盤面は撃った後に読む)か、盤面が登録する未登録の行の拒否(ADR 0338 決定4)。非同期の出所からも classification に届く(ADR 0348 決定4)。 */
  stop?: { registered: SessionStoppedByResource } | { refusal: RowRefusal };
  /** 上限到達と停止の事実は1度に解決する(ADR 0348 決定4)。値だけを運び reject しない(ADR 0309 決定4)—— 記録の書き込みは `writes`。 */
  classification: WorkerExitFacts | Promise<WorkerExitFacts>;
  /** exit の記録を書く step。worker session の module が組み(ADR 0544 決定2)、盤面の runner が分類の後に1度ずつ撃つ —— 投げたら受理がその step から撃ち直す(ADR 0342 決定6)。
   *  必須の欄: 決定しない exit(後始末中・枠の主が替わった)でも撃つので、書き忘れは記録の欠落になる。 */
  writes: TeardownAction[];
}

/** Boundary between the board and whatever executes tasks (design principle 7:
 *  the board speaks tasks; adapters speak vendors). The real adapters run
 *  their CLI through `WorkerSessions`; tests substitute a scripted fake here.
 *
 *  終了の語彙のうち adapter が持つのは**畳み込み停止だけ**である(ADR 0099
 *  決定1/2): 強制回収と回収済み観測は worker 容器への操作であり、盤面側の
 *  supervisor(`ProcessContainers`)が1度だけ書く。 */
export interface WorkerAdapter {
  /** The board's default agent name (ADR 0012 / issue #36) — a pointer to
   *  whichever registry agent an unspecified assignee resolves to, not "the
   *  one worker" (that concept doesn't exist: slot is capacity, not
   *  identity). Pickup resolves an unspecified work assignee to it and writes
   *  the name onto the task (ADR 0233), so a task already picked up no longer
   *  follows a swapped default. */
  readonly id: string;
  /** Fire-and-forget: the worker acts back on the board via MCP.
   *
   *  `sessionId` は scheduler が pickup で書いた event id(ADR 0353 決定3)。adapter は記録から組み直さない。
   *
   *  `setting` は selector が pickup の瞬間に選んだ実行設定(ADR 0110 決定3)。
   *  adapter はこれをそのまま使い、spawn 時に解決し直さない —— 除外の文脈を
   *  持たない再解決は scheduler と違う entry を選びうる(温存中の Provider で
   *  走る)。
   *
   *  `query` は関連 leaf を何で引くか(ADR 0175): pickup が訳した英語の view か、訳せなかった理由。
   *  無ければ訳す対象外。task の文面は原語のまま運ぶ。
   *
   *  spawn までに await を挟む実装は、session が終わった(停止・解放・再 pickup)あとの継続で spawn しない ——
   *  各 await の後に `liveSession` を読み、閉じていれば何も書かずに終わる(#1973)。 */
  start(task: Task, sessionId: number, setting: ExecutionSetting, query?: InjectionQuery): void;
  /** 畳み込み停止(graceful stop): `taskId` の session に、自己終了と作業の
   *  畳み込みを促す合図を送る。**送達のみで、従われる保証はない** — 合図の
   *  選択(Claude なら SIGTERM)は Harness の性質なので adapter の実装詳細に
   *  沈み、watchdog が持つのはタイミングだけである(ADR 0099 決定1)。知らない
   *  / 既に終わった task への合図は no-op。 */
  gracefulStop(taskId: string): void;
  /** Just-in-time usage check (ADR 0008): the raw `result` text of
   *  `claude -p "/usage" --output-format json`, or null if the check itself
   *  failed (spawn error, non-zero exit, unparseable JSON). The scheduler
   *  treats a null the same as an unrecognized snapshot — fail-closed. */
  checkUsage(): Promise<string | null>;
}

/** The board-facing adapter that selects the one canonical Harness for a
 *  picked task. Each vendor adapter has its own `WorkerSessions`, which keeps the live root children; broadcasting
 *  graceful stop is safe because unknown task ids are no-ops and avoids a
 *  second routing table that could drift from process reality. */
export class CanonicalWorkerRouter implements WorkerAdapter {
  readonly id: string;
  private readonly adapters: Record<Harness, WorkerAdapter>;

  constructor(options: {
    id: string;
    adapters: Record<Harness, WorkerAdapter>;
  }) {
    this.id = options.id;
    this.adapters = options.adapters;
  }

  start(task: Task, sessionId: number, setting: ExecutionSetting, query?: InjectionQuery): void {
    // 選ばれた実行設定の Provider の正準経路へ出す —— 「どの Harness で
    // 走るか」を Provider と別に解決すると、選択と dispatch がずれる(ADR 0098)。
    this.adapters[canonicalHarness(setting.provider)].start(task, sessionId, setting, query);
  }

  gracefulStop(taskId: string): void {
    for (const adapter of Object.values(this.adapters)) adapter.gracefulStop(taskId);
  }

  /** Provider-specific usage selection belongs to #454. Until that slice,
   *  preserve the existing Claude board usage observation unchanged. */
  checkUsage(): Promise<string | null> {
    return this.adapters["claude-code"].checkUsage();
  }
}
