import type { Clock } from "./clock.js";
import type { Db } from "./db.js";
import { type Declarations, releaseMayCarry } from "./declarations.js";
import { DomainError } from "./domain-error.js";
import { getEvent, hideTaskCheckoutLocations, latestEventOfTask, listEvents, sessionWindow } from "./events.js";

import { quarantineFailedTeardown, quarantineUnclosedSession, sessionHaltQuestion, spawnOfCurrentPickup } from "./failed-teardown.js";
import { type GitHubAuth, tokenAcquisitionFailure } from "./github-auth.js";
import { requeueApprovedInstructionStops, sessionCompletionStopTip } from "./instruction-stop.js";
import { openQuarantineQuestion } from "./quarantine.js";
import { RegistryUnreadableError, registryStillUnavailable } from "./registry-unreadable-error.js";

import type { Slot } from "./slot.js";
import { getTask, owedReleases, redecompose, redecomposeCancelRoots, releasePickup, returnToQueue, runningResolverFallingWith, type Task, wasOverCopyLimit } from "./tasks.js";
import { QUIETLY, settleFailure } from "./unattended-failure.js";
import type { StopSession } from "./watchdog.js";
import {
  ensureWorkspaceToken,
  PlaceNotOpenError,
  quarantineWorkspace,
  type ReleaseSettlement,
  releaseReadCheckouts,
  releaseWorkspace,
  removeReleasedTaskCheckout,
  taskRunPlaceForBoard,
  type UnknownWorkspaceError,
  type WorkspaceConfig,
  workspaceNeedsHuman,
} from "./workspace.js";

/** 後始末(GLOSSARY.md「後始末」/ ADR 0109)に要るもの。上限到達による中断の
 *  ハンドラが既に持っていた引数と**同じ**であり、後始末へ入るすべての経路がこの1つの型を
 *  共有する(ADR 0109 決定1)。 */
export interface TeardownDeps {
  db: Db;
  clock: Clock;
  slot: Slot;
  /** watchdog / MCP と同じ resolver(`buildWorkspaceResolver` 製)。無ければ
   *  workspace 追跡の無い盤面なので work の tree rule は走らない(Interview の root と受験者は記録にある面接室に走る、
   *  ADR 0363 決定1〜3 の Status 追記)。 */
  resolve: ((taskWorkspace: string | null) => WorkspaceConfig) | undefined;
  githubAuth?: GitHubAuth;
  /** 盤面の家の識別子(ADR 0436 決定3): 解放が名前の場所へ運ぶ前に所属の印を照らす。Absent → 照らさない(家を通らないテスト盤面)。 */
  boardHomeId?: string;
  /** **この session が梯子の底で保留されているか**(ADR 0099 決定3)。回収 timeout で
   *  Containment quarantine に落ちた session は、確認 question ただ1つを解放の門とする ——
   *  遅れて届いた回収済み観測が、その門を跨いで workspace と slot を解放してはならない。
   *  盤面全体の quarantine ではなくこの述語を読むのは、無関係な理由(harness containment /
   *  前提検査)で開いた quarantine が完了の後始末を黙って no-op にすると、誰も再起動しない
   *  まま枠が刺さるからである。Absent → watchdog を持たない盤面(梯子そのものが無い)。 */
  heldForContainment?: (taskId: string) => boolean;
  /** pickup の契機(ADR 0119 決定3)。解放の後に1回撃つ —— 着地はこの契機が突く収束が撃つ(ADR 0241 決定5)。
   *  **必須**にしてあるのは、構築箇所の配線漏れを型に捕まえさせるためである(#536 の
   *  欠落は optional な配線の漏れそのものだった)。 */
  pollNow: () => void;
}

/** 経路ごとに違うのはここに挙げたものだけである。 */
export interface TeardownStep {
  /** ツリー規律の**後**の状態遷移 —— 上限到達による中断の todo 復帰がこれ。完了経路は
   *  タスクが既に決着しているので持たない。 */
  transition?: (task: Task, now: Date) => void;
  /** slot の再観測に加わる、経路ごとの状態の門(cap / watchdog は `in_progress` の
   *  ときだけ)。 */
  ready?: (task: Task) => boolean;
  /** 完了経路(ADR 0109 決定1・3): 退避ではなく検査を走らせ、work タスクの完了(`true`)なら保護ブランチの写しを fetch する(帰り先へは収束が
   *  運ぶ、ADR 0492 決定4)。①で止めた完了(`{ stopTip }`)は検査だけ(ADR 0483 決定1)。後始末と Quarantine の受理のやり直しが同じ値を読む。 */
  completion?: ReleaseSettlement;
  /** 完了の門が検査した走る場所(ADR 0363 決定1: 門は名前が解けなければ拒むので、渡るのは解けた場所だけ)。無ければ後始末が解く。 */
  workspace?: WorkspaceConfig;
}

/** `ended` は残り全部で、session が終わったことだけを言う —— 特定の経路を名乗らせない(issue #651)。 */
type Settlement = "completed" | "ended" | "interrupted" | "never_ran";

/** 後始末中の status と、最後の pickup の後の spawn の記録が経路を一意に定める(ADR 0113 決定3 / ADR 0274 決定3)。
 *  `in_progress` / `done` 以外(`todo` / `cancelled`)は status では分けられない —— process を1つも持たなかった session の
 *  `todo` はエスカレーション・分解・人間の停止(failure question)と同じ値で、停止承認付き cancel と後始末の途中の直接 cancel は
 *  `cancelled` になる。`worker_spawned` は worker の process より前に必ず書かれ、後始末の印の後には書かれないので、最後の pickup に
 *  spawn が無ければ、決着の kind に依らず worker の process は無い(issue #2789)。spawn があれば session の窓の never-ran
 *  (`sessionWindow`、exit が勝つ —— ADR 0316 決定4)を読む。復旧・確認回答・回収済み観測と、読み口の経路フィールドが
 *  この1点を通る —— 経路を表す永続事実は持たないので、対応表がここ以外に増えたらそれは写しである。 */
function settlementOf(db: Db, task: Pick<Task, "id" | "status"> | undefined): Settlement {
  if (task?.status === "in_progress") return "interrupted";
  if (task?.status === "done") return "completed";
  if (task?.status !== "todo" && task?.status !== "cancelled") return "ended";
  const pickup = latestEventOfTask(db, task.id, "task_picked_up");
  if (!pickup) return "ended";
  const events = listEvents(db, task.id).filter((e) => e.id > pickup.id);
  const spawned = events.find((e) => e.kind === "worker_spawned");
  return !spawned || sessionWindow(events, spawned).neverRan ? "never_ran" : "ended";
}

export function teardownStep(db: Db, taskId: string): TeardownStep {
  const settlement = settlementOf(db, getTask(db, taskId));
  if (settlement === "interrupted") {
    return {
      ready: (current) => current.status === "in_progress",
      transition: (current, now) => returnToQueue(db, current, { kind: "cap_interrupted" }, now),
    };
  }
  if (settlement === "completed") return { completion: true };
  // ADR 0483 決定1: ①で止めた完了は done でないのでここへ来るが、解放は完了と同じく門の tip だけを残す
  const stopTip = sessionCompletionStopTip(db, taskId);
  return { completion: stopTip === undefined ? false : { stopTip } };
}

/** 後始末の一撃(ADR 0109 決定1): tree rule → 状態遷移 → slot 解放。
 *
 *  **門は `slot.currentTaskId` の再観測である。** 回収済み観測は非同期に届く
 *  ので、その間に次の session が枠に入っていることがありうる —— 他人の slot を
 *  解放しないために、ここで観測しなおす(上限到達による中断の経路が ADR 0104 の
 *  実装時に局所的に取った自衛と同じ形で、それが1つの session につきちょうど1回を
 *  保証する)。梯子の底で保留されている session(`heldForContainment`)も同じ点で
 *  弾く —— そこでの解放の門は確認 question ただ1つである(ADR 0099 決定3)。
 *
 *  呼び口は全部 fire-and-forget の `void` である(回収済み観測の `.then`、adapter の中断ハンドラ、
 *  起動時の復旧)。名前の場所の側の失敗はすでにその位置で quarantine に落ちている(`releaseWorkspace`)ので、
 *  ここへ届くのは host の失敗・registry の止まり・想定外だけである(ADR 0433 決定2・5)。registry の止まりは question を立てずに registry の
 *  Quarantine の受理を待つ(ADR 0444 決定2)。ほかで止まった後始末は**盤面全体の停止**である(ADR 0112 決定1):
 *  枠がまだ空いていないのではなく空かないので、後始末の runner(`runTeardownSteps`)が確認 question を
 *  1枚立てて停止の列挙に載せ、解放の門を後始末の再実行そのものにする(`acceptTeardownQuarantine`)。 */
export async function runTeardown(
  deps: TeardownDeps,
  taskId: string,
  step: TeardownStep = {},
): Promise<void> {
  // ADR 0112 決定4 / ADR 0342 決定6 / ADR 0344 決定4: 落ちた後始末・閉じ切らなかった session の残りを持つ session は、受理の撃ち直しのほかに後始末を走らせない ——
  // 遅れた回収済み観測や MCP の verb が枠を空けると、残りの手も question も宙に浮く。届いた後始末は残りの後ろに継ぐ ——
  // 捨てると受理の後に撃つ者が無く枠が空かない。受理は残りを取り出してから撃つ
  if (deferToSessionRest(deps, taskId, () => teardown(deps, taskId, step))) return;
  await runTeardownSteps(deps, taskId, () => teardown(deps, taskId, step));
}

/** 後始末の1手: 同期か Promise を返す関数(経路ごとの差分の `TeardownStep` とは別物)。`closesSpawn` は束の手の印で、値は spawn event id。 */
export type TeardownAction = (() => unknown) & { closesSpawn?: number };

/** 投げた手から先と、最後に投げた手の例外(ADR 0342 決定6 / ADR 0366 決定2)。 */
export interface TeardownRest {
  actions: TeardownAction[];
  cause: unknown;
}

/** session を閉じる手に印を付ける。runner は投げた手の印で停止の kind を選ぶ —— 枠の主かでは分けない(ADR 0344 決定1)。 */
export function sessionCloseSteps(spawnId: number, actions: TeardownAction[]): TeardownAction[] {
  return actions.map((action) => Object.assign(() => action(), { closesSpawn: spawnId }));
}

/** 閉じ切らなかった session の残り(ADR 0344 決定2): spawn event id → 投げた手から先。枠の解放で消えないので `Slot` の欄にしない。
 *  鍵に `Slot` を使うのは盤面の process に1つで寿命が同じだから —— memory なので再起動を越えず、越えた受理は記録から閉じ直す。 */
const unclosedRests = new WeakMap<Slot, Map<number, TeardownRest>>();

function unclosedRestsOf(slot: Slot): Map<number, TeardownRest> {
  let rests = unclosedRests.get(slot);
  if (!rests) unclosedRests.set(slot, (rests = new Map()));
  return rests;
}

/** `Slot.appendFailedTeardownRest` と同じ形: 先の手の後ろに継ぎ、cause は継いだ側のもの。 */
function appendUnclosedRest(slot: Slot, spawnId: number, { actions, cause }: TeardownRest): void {
  const rests = unclosedRestsOf(slot);
  rests.set(spawnId, { actions: [...(rests.get(spawnId)?.actions ?? []), ...actions], cause });
}

function takeUnclosedRest(slot: Slot, spawnId: number): TeardownRest | undefined {
  const rests = unclosedRestsOf(slot);
  const rest = rests.get(spawnId);
  rests.delete(spawnId);
  return rest;
}

/** ADR 0112 決定4 の門(ADR 0344 決定4): 枠の主の session の行が開いているか(`sessionHaltQuestion`)。 */
export function sessionHaltOpen(db: Db, taskId: string, answeredSpawn?: number): boolean {
  return sessionHaltQuestion(db, taskId, answeredSpawn) !== undefined;
}

/** 枠の主の session の残りがあれば `action` をその後ろに継いで true —— 呼び手は自分では撃たず、受理に任せる(ADR 0112 決定4 / ADR 0344 決定4)。
 *  死んだ session の残りには継がない —— 走っている session の観測が、その session と関係ない回答まで止まる。 */
export function deferToSessionRest({ db, slot }: Pick<TeardownDeps, "db" | "slot">, taskId: string, action: TeardownAction): boolean {
  if (slot.deferToFailedTeardownRest(taskId, action)) return true;
  const spawnId = spawnOfCurrentPickup(db, taskId);
  if (spawnId === undefined) return false;
  const rest = unclosedRestsOf(slot).get(spawnId);
  if (!rest) return false;
  appendUnclosedRest(slot, spawnId, { actions: [action], cause: rest.cause });
  return true;
}

/** 投げた手から先を外へ運ぶ throw。外の runner / 受理が自分の残りを後ろに継ぎ、1つの残りとして持つ(ADR 0342 決定6)。 */
class TeardownThrew {
  constructor(
    readonly cause: unknown,
    readonly rest: TeardownAction[],
  ) {}
}

/** 同期に撃っている手の深さ。0 でなければ runner は入れ子 —— 投げた手は外の runner / 受理へ渡し、自分では question も残りも
 *  持たない(持つと外は成功に見え、受理が黙って通る)。入れ子の runner が返す Promise は、撃った手が返して外へ繋ぐ ——
 *  `void` すると reject が底へ落ちる。 */
let driving = 0;

/** 後始末の step の runner(ADR 0342 決定6 / ADR 0112 / ADR 0344)。手を順に撃ち、投げた手から先を残して question を同期に立てる ——
 *  行が立ってから返るので、watchdog の tick の門(ADR 0112 決定4)がすぐ効く。受理は残した手から撃ち直す。
 *
 *  投げた手が session の束の手なら閉じ切らなかった session で、枠の主かに依らず spawn ごとに持つ(ADR 0344 決定1・2)。残りの先頭は
 *  入れ子を越えても投げた手そのものである。それ以外の手は枠を握ったままの throw だけが落ちた後始末である: `slot.release()` より後 ——
 *  pickup の契機 —— で投げた例外は枠も行も既に空いており、盤面は次へ進める。 */
export function runTeardownSteps(
  deps: Pick<TeardownDeps, "db" | "clock" | "slot">,
  taskId: string,
  ...actions: TeardownAction[]
): Promise<void> | undefined {
  if (driving > 0) return drive(actions);
  const fail = (err: unknown) => {
    const { cause, rest } = err as TeardownThrew;
    holdThrownRest(deps, taskId, { actions: rest, cause });
  };
  try {
    return drive(actions)?.catch(fail);
  } catch (err) {
    fail(err);
    return undefined;
  }
}

/** runner の失敗の受け口: 投げた手から先を、手の印と枠の主で選んだ停止に持たせる。registry の止まりの受理も、registry と無関係な撃ち直しの失敗をここへ渡す。 */
function holdThrownRest(deps: Pick<TeardownDeps, "db" | "clock" | "slot">, taskId: string, { actions, cause }: TeardownRest): void {
  console.error(`[teardown] task ${taskId}:`, cause);
  const spawnId = actions[0]?.closesSpawn;
  if (spawnId !== undefined) {
    settleFailure("sessionCloseHand", cause, { unclosedSession: () => quarantineUnclosedSession(deps.db, spawnId, taskId, cause, deps.clock.now()) });
    appendUnclosedRest(deps.slot, spawnId, { actions, cause });
    return;
  }
  if (deps.slot.currentTaskId !== taskId) return;
  settleFailure("teardownHand", cause, {
    failedTeardown: () => quarantineFailedTeardown(deps.db, taskId, cause, deps.clock.now()),
    // ADR 0444 決定2: question を重ねず、残りと枠を握ったまま止まりの受理を待つ(`acceptRegistryWait`)
    holdForRegistry: () => {},
  });
  deps.slot.appendFailedTeardownRest(taskId, { actions, cause });
}

/** 手を順に撃つ。投げれば `TeardownThrew` に投げた手から先を載せる —— 入れ子の runner の残りの後ろに、自分の残りを継ぐ。 */
function drive(actions: readonly TeardownAction[], from = 0): Promise<void> | undefined {
  const threw = (err: unknown, at: number) =>
    err instanceof TeardownThrew
      ? new TeardownThrew(err.cause, [...err.rest, ...actions.slice(at + 1)])
      : new TeardownThrew(err, actions.slice(at));
  for (let at = from; at < actions.length; at++) {
    let result: unknown;
    driving++;
    try {
      result = actions[at]!();
    } catch (err) {
      throw threw(err, at);
    } finally {
      driving--;
    }
    if (result instanceof Promise) {
      return result.then(
        () => drive(actions, at + 1),
        (err) => {
          throw threw(err, at);
        },
      );
    }
  }
  return undefined;
}

/** 行に残った後始末の未了を、枠を握ってから走らせる —— 起動時の復旧と、再起動を越えた後始末の再開
 *  (`resumeAfterRestart`、ADR 0254 決定2)、閉じ切らなかった session の受理(`answeredSpawn`)が通る1つの門。未了が無い / 枠がもう握られている /
 *  後始末中の session の行が開いている(撃てば同じ所で落ちて無言に戻る。ADR 0112 決定4 / ADR 0344 決定4)なら撃たない。
 *  枠を握っているのは task ではなく session である(ADR 0109 決定2)—— 走り切るまで pickup は進まない。 */
export function resumeUnfinishedTeardown(deps: TeardownDeps, answeredSpawn?: number): Promise<void> | undefined {
  const session = sessionInTeardown(deps.db);
  if (!session || deps.slot.currentTaskId !== null) return;
  if (sessionHaltOpen(deps.db, session.taskId, answeredSpawn)) return;
  deps.slot.occupy(session.taskId, latestEventOfTask(deps.db, session.taskId, "task_picked_up")!.id);
  deps.slot.enterTeardown();
  return runTeardown(deps, session.taskId, teardownStep(deps.db, session.taskId));
}

/** 落ちた後始末の受理の門(ADR 0112 決定3)。隣の門(`ContainmentCheck` /
 *  `RegistryAvailabilityCheck`)と違い可否を返さない —— 検査が後始末の再実行そのもの
 *  なので、答えは「通った」か「投げた」しかない。通れば確認を返し、回答の書き込みと同じ
 *  同期区間で呼ばれる(ADR 0343 決定1)。 */
export type FailedTeardownCheck = (taskId: string) => Promise<() => void>;

/** 閉じ切らなかった session の受理の門(ADR 0344 決定3)。形は `FailedTeardownCheck` と同じで、鍵が spawn event id。 */
export type UnclosedSessionCheck = (spawnId: number) => Promise<() => void>;

/** 受理が kind ごとに違うもの。 */
interface Rerun {
  take: () => TeardownRest | undefined;
  giveBack: (rest: TeardownRest) => void;
  /** 残りが無いとき —— 再起動を跨いだ受理 —— に撃つ手。 */
  fallback: () => TeardownAction[];
  overlapRefusal: string;
  threwAgain: (thrown: string) => string;
  /** 回答を拒まずに引き受ける撃ち直しの失敗(真を返せば、残りは自分で持った)。無ければ投げた失敗はすべて回答を拒む。 */
  absorb?: (rest: TeardownRest) => boolean;
}

/** 受理の共有の本体(ADR 0112 決定3 / ADR 0343 決定1・2 / ADR 0344 決定3): 残りが無くなるまで撃って通れば確認を返し、まだ投げるなら
 *  `DomainError` で回答を拒む。検査が返ってから回答を書くまでにも step は投げられるので、受理が証明するのは投げた step の再実行が
 *  回答を書く瞬間まで投げなかったことで、確認がそこで残りを読み直して拒む。重なりを拒む印も確認まで持つ。印は kind を跨いで1つ ——
 *  落ちた後始末の受理は後始末を同じ session の残りへ継ぐので、2つの受理が1つの残りを撃たない。 */
async function acceptRerun(deps: TeardownDeps, rerun: Rerun): Promise<() => void> {
  // 重なった回答は拒む: 残りは先の受理が取り出した後なので、2つ目は空の残りを見て question を閉じる。印は同期に取り、question は開いたまま
  const releaseAcceptance = deps.slot.takeTeardownAcceptanceMark();
  if (!releaseAcceptance) throw new DomainError(rerun.overlapRefusal);
  const threwAgain = (cause: unknown) =>
    new DomainError(rerun.threwAgain(cause instanceof RegistryUnreadableError ? cause.reason : cause instanceof Error ? cause.message : String(cause)));
  try {
    // ADR 0112 決定3 / ADR 0342 の Status 追記: 撃っている間に継がれた手も撃つ —— 残したまま通すと、枠を握ったまま question だけが閉じる
    for (let actions: TeardownAction[] | undefined = rerun.take()?.actions ?? rerun.fallback(); actions; actions = rerun.take()?.actions) await drive(actions);
  } catch (err) {
    const { cause, rest } = err as TeardownThrew;
    if (!rerun.absorb?.({ actions: rest, cause })) {
      releaseAcceptance();
      rerun.giveBack({ actions: rest, cause });
      throw threwAgain(cause);
    }
  }
  // ADR 0343 決定1: 通っても拒んでも印を放す —— 残すと、立った残りを撃ち直す次の回答まで拒む
  return () => {
    releaseAcceptance();
    const rest = rerun.take();
    if (!rest) return;
    rerun.giveBack(rest);
    // ADR 0366 決定2: 投げた本文は残りに添えた cause が運ぶ —— 残りは投げた手が立てるので cause は必ず在る
    throw threwAgain(rest.cause);
  };
}

/** 落ちた後始末の解放の門(ADR 0112 決定3)。他の quarantine 族が受理の直前に資源を
 *  検証するのと同じ位置で走るが、検証すべき資源が無いので検査は後始末の再実行そのもの
 *  に一致する。
 *
 *  再起動を跨いだ受理では枠が空いている(起動時復旧は落ちた後始末を撃ち直さず、枠も
 *  占めない)。その枠をここで取り直すのは、後始末の門である `slot.currentTaskId` の
 *  再観測を満たすためである —— 満たさなければ早期 return で静かに受理され、tree rule が
 *  走っていない workspace のまま question だけが閉じる(issue #382 の形)。 */
export function acceptTeardownQuarantine(deps: TeardownDeps, taskId: string): Promise<() => void> {
  return acceptRerun(deps, {
    // ADR 0342 決定6: process が生きていれば投げた手から撃ち直す
    take: () => deps.slot.takeFailedTeardownRest(taskId),
    giveBack: (rest) => deps.slot.appendFailedTeardownRest(taskId, rest),
    // 再起動を跨げば残りは無く、後始末そのものを撃ち直す。枠を取り直すのは再起動を跨いだ受理だけ —— 残りを持つ受理で枠が空いているのは
    // 先の受理の後始末が既に解放した後で、取り直すと解放する者が無い
    fallback: () => {
      if (deps.slot.currentTaskId === null) {
        deps.slot.occupy(taskId, latestEventOfTask(deps.db, taskId, "task_picked_up")!.id);
        deps.slot.enterTeardown();
      }
      return [() => teardown(deps, taskId, teardownStep(deps.db, taskId))];
    },
    overlapRefusal: "a failed teardown is already being re-run by another answer — answer again if this question stays open",
    // ADR 0485 決定3: 拒否の文は人間に届く —— 本文が名指す task の checkout の在り処を伏せる
    threwAgain: (thrown) => `the teardown for task ${taskId} threw again: ${hideTaskCheckoutLocations(deps.db, taskId, thrown)}`,
  });
}

/** registry の止まりの受理が撃つ、止まりを待っていた後始末(ADR 0444 決定2)。撃ち直しの門(`acceptRerun`)と同じ扱いで、枠に保持した残りを撃ち直す。
 *  残りが無ければ(再起動を越えた)後始末の再開を、`resumable`(前の盤面の process が残っていない証明)が通るときだけ pickup の門と
 *  同じ形(`resumeAfterRestart`)で走らせる。撃ち直しがまた registry の読みで止まれば、残りを保持したまま回答を拒む。registry と無関係な例外は
 *  runner と同じ受け口が落ちた後始末を立て、止まりの回答は通す。 */
export function acceptRegistryWait(deps: TeardownDeps, resumable: () => boolean, closeLeftOpenSessions?: () => void): Promise<() => void> {
  // 待つ後始末の task: 枠の主か、再起動を越えて行に残った後始末の task
  const taskId = () => deps.slot.currentTaskId ?? sessionInTeardown(deps.db)?.taskId;
  return acceptRerun(deps, {
    take: () => takeRegistryWaitRest(deps),
    giveBack: (rest) => {
      const owner = deps.slot.currentTaskId;
      if (owner !== null) deps.slot.appendFailedTeardownRest(owner, rest);
    },
    fallback: () => (resumable() ? [() => resumeAfterRestart(deps, closeLeftOpenSessions)] : []),
    overlapRefusal: "a teardown waiting for the registry is already being re-run by another answer — answer again if this question stays open",
    // ADR 0485 決定3: 拒否の文は人間に届く —— 本文が名指す task の checkout の在り処を伏せる
    threwAgain: (thrown) => registryStillUnavailable(hideTaskCheckoutLocations(deps.db, taskId() ?? null, thrown)),
    absorb: (rest) => {
      const owner = taskId();
      if (rest.cause instanceof RegistryUnreadableError || owner === undefined) return false;
      holdThrownRest(deps, owner, rest);
      return true;
    },
  });
}

/** 枠の主が registry を待って保持している残り。落ちた後始末の行が開いていれば、残りはその受理のもの —— 閉じ切らなかった session の行は
 *  落ちた後始末の残りを撃たないので、この受理が撃つ(撃った後始末はその session の残りへ継がれる)。 */
function takeRegistryWaitRest({ db, slot }: Pick<TeardownDeps, "db" | "slot">): TeardownRest | undefined {
  const taskId = slot.currentTaskId;
  if (taskId === null || openQuarantineQuestion(db, "failedTeardown", taskId)) return undefined;
  return slot.takeFailedTeardownRest(taskId);
}

/** 再起動を越えた後始末の再開(ADR 0254 決定2): 閉じ切らなかった session を閉じる復旧を先に走らせ(ADR 0315 決定1)、起動時の復旧と同じ門を通す。
 *  pickup の門と Containment の受理(ともに watchdog の `resumeTeardown`)、registry の止まりの受理が通る1つの形。 */
export function resumeAfterRestart(deps: TeardownDeps, closeLeftOpenSessions?: () => void): Promise<void> | undefined {
  closeLeftOpenSessions?.();
  return resumeUnfinishedTeardown(deps);
}

/** 閉じ切らなかった session の解放の門(ADR 0344 決定3): その session を閉じ直す。process が生きていれば memory の残りを投げた手から
 *  撃ち切る。無ければ記録から閉じ直す —— 既に閉じていれば no-op で通り、行が起動時の再開を止めていた後始末はその後ろで走らせる。 */
export function acceptUnclosedSession(deps: TeardownDeps, spawnId: number, closeFromRecord: () => void): Promise<() => void> {
  return acceptRerun(deps, {
    take: () => takeUnclosedRest(deps.slot, spawnId),
    giveBack: (rest) => appendUnclosedRest(deps.slot, spawnId, rest),
    fallback: () => [closeFromRecord, () => resumeUnfinishedTeardown(deps, spawnId)],
    overlapRefusal: "a worker session close or teardown is already being re-run by another answer — answer again if this question stays open",
    // 残りには session に継がれた決定と後始末も並ぶので、投げた手を閉じる手とは言わない
    // ADR 0485 決定3: 拒否の文は人間に届く —— 本文が名指すその session の task の checkout の在り処を伏せる
    threwAgain: (thrown) => `the re-run for worker session ${spawnId} threw again: ${hideTaskCheckoutLocations(deps.db, getEvent(deps.db, spawnId)?.task_id ?? null, thrown)}`,
  });
}

/** 投げる後始末。捕まえる版が `runTeardown` で、受理の検査はこちらを走らせる
 *  (ADR 0112 決定3: フラグ引数で分岐を型に持ち込まない)。ファイル外に呼び手は
 *  無いので export しない(ADR 0107 決定5)。 */
async function teardown(
  deps: TeardownDeps,
  taskId: string,
  step: TeardownStep,
): Promise<void> {
  const { db, clock, slot } = deps;
  // 解放してよいか。枠の主がまだこの session であること(回収済み観測は非同期に届く)と、
  // 梯子の底で保留されていないこと(ADR 0099 決定3)の2つを1点から読む。
  const releasable = () =>
    slot.currentTaskId === taskId && deps.heldForContainment?.(taskId) !== true;
  if (!releasable()) return;
  const task = getTask(db, taskId);
  if (!task) return;
  if (step.ready && !step.ready(task)) return;
  // 後始末は走る場所(task の checkout、ADR 0356 決定1)に効く。門が渡した workspace は解決済みの走る場所
  const workspace = step.workspace ?? runPlaceToRelease(deps, task);
  const fetchProtected = step.completion === true && task.type === "work";
  // ADR 0093: 完了の後始末は保護ブランチの写しを fetch する(帰り先へ運ぶのは収束、ADR 0492 決定4)。その token の取得だけが
  // ネットワークなので、同期の `releaseWorkspace` の手前で撃つ。失敗は投げずに持ち越す
  // —— ここで投げると tree rule も slot の解放も走らない。
  let tokenFailure: unknown;
  if (workspace && fetchProtected) {
    try {
      await ensureWorkspaceToken(workspace, deps.githubAuth);
    } catch (err) {
      tokenFailure = tokenAcquisitionFailure(err);
    }
  }
  // その await を跨ぐ間に枠の主が変わる / 梯子の底へ落ちることがありうるので、門をもう一度読む
  if (!releasable()) return;
  // 同じ await の間に別の手が落ちた後始末を立てたなら解放しない —— 解放すると残りの手が消え、受理が2度目の後始末を撃つ(ADR 0342 決定6)
  if (deferToSessionRest(deps, taskId, () => teardown(deps, taskId, step))) return;
  const now = clock.now();
  if (workspace) {
    releaseWorkspace(
      db,
      workspace,
      task,
      now,
      fetchProtected,
      deps.githubAuth,
      tokenFailure,
      step.completion,
      deps.boardHomeId,
    );
  }
  // ADR 0112 決定3: 印を消す書き込みで投げて状態遷移だけ残ると、撃ち直しの `ready` が外れて解放せずに受理が通る
  db.transaction(() => {
    step.transition?.(task, now);
    clearTeardown(db, taskId);
    requeueApprovedInstructionStops(db, now, taskId);
  })();
  slot.release();
  // 早期 return はすべてこの手前にある —— ここを越えた後始末だけが pickup の契機を撃つ。着地を直接は呼ばない ——
  // この契機が収束を突き、印を消した後に盤面が落ちても、起動の収束が同じ根を導く(ADR 0241 決定5 / ADR 0240)
  deps.pollNow();
}

/** 後始末が tree rule を当てる走る場所(無ければ当てない)。ADR 0363 決定2: 走った後の drift(解決できない名前)の観測者は work では
 *  決着の種類を問わず後始末 1 人で、再起動の復旧も同じ経路 —— verb は登録しない(拒むか回収する、ADR 0424 決定2・3)。Interview の root と受験者は面接室を
 *  解放し、実環境を解かない(ADR 0363 決定1〜3 の Status 追記)。process を1つも持たなかった session の drift も同じく登録する ——
 *  止めた pickup の門が開いた question は登録口が冪等なのでそのまま(ADR 0366 決定1・3)。準備の後で止まった task の checkout は今日どおり解放する(read-only 保証を運ぶ type は退避せず記録して消す、ADR 0463 決定2)。
 *  記録が今の宣言と食い違う task は、済んでいない解放と同じく今の場所へ解放せず、checkout を残す(ADR 0435 決定1)。done は比べない —— 削除の扉が
 *  後始末の済まない done を残さず(ADR 0421 決定4)、session の間の保護ブランチの書き換えで完了の解放を落とさない。 */
function runPlaceToRelease({ db, clock, resolve }: Pick<TeardownDeps, "db" | "clock" | "resolve">, task: Task): WorkspaceConfig | undefined {
  // 解放しない後始末でも、読み専用の checkout は記録の価値が無いので消し(issue #3105 の spec)、解放済みで残った checkout も消す
  const skipRelease = () => {
    releaseReadCheckouts(db, task.id);
    removeReleasedTaskCheckout(db, task.id, clock.now());
    return undefined;
  };
  let place: ReturnType<typeof taskRunPlaceForBoard>;
  try {
    place = taskRunPlaceForBoard(db, task, resolve);
  } catch (err) {
    // この session の task の checkout が開いていなければ worker も走っておらず、触る checkout が無い(ADR 0356 決定2)。
    // 開いた event は repo 完成後に書く(ADR 0329)。repo が消えた checkout は解放が worker の repo の故障として読む
    if (err instanceof PlaceNotOpenError) return undefined;
    return settleFailure("teardownPlaceLookup", err, {
      placeQuarantine: ({ cause }) => {
        // ADR 0369 決定6: 理由は解決の失敗だけ —— 残した checkout は受理が運ぶので、在り処を告げない
        quarantineWorkspace(db, (cause as UnknownWorkspaceError).workspaceName, cause, clock.now());
        return skipRelease();
      },
    });
  }
  if (!place || task.status === "done") return place;
  const { namedPlace } = place;
  return releaseMayCarry(db, () => namedPlace)(task, namedPlace.name) ? place : skipRelease();
}

/** ADR 0477 決定6: 取り分の停止への回答が、写しの上限を超えて済まなかった解放を、後始末と同じ口でやり直す。場所の Quarantine が開いている解放は
 *  その受理のもの(ADR 0369)。`overLimit` は、まだ超える task の扱い。返すのは、まだ上限を超えて残った task。`boardHomeId` は省略できない ——
 *  渡し忘れると、別の家の印を持つ場所へ運ぶ(ADR 0436 決定3・4)。解放が投げれば残りの task は撃たずに投げ、扱いは回答の側が決める。 */
export function redoReleasesOverLimit(
  deps: Pick<TeardownDeps, "db" | "clock" | "resolve" | "githubAuth"> & { boardHomeId: string | undefined; declarations: Declarations },
  defaultWorkspaceName: string | undefined,
  overLimit: (taskId: string) => Parameters<typeof releaseWorkspace>[9],
): Task[] {
  const { db, clock } = deps;
  const carriesRelease = releaseMayCarry(db, deps.declarations);
  const owed = () =>
    owedReleases(db, defaultWorkspaceName, carriesRelease)
      .filter(({ task, place }) => wasOverCopyLimit(db, task.id, releasePickup(db, task.id)) && !workspaceNeedsHuman(db, place))
      .map(({ task }) => task);
  for (const task of owed()) {
    const place = runPlaceToRelease(deps, task);
    if (!place) continue;
    try {
      releaseWorkspace(db, place, task, clock.now(), false, deps.githubAuth, undefined, teardownStep(db, task.id).completion, deps.boardHomeId, overLimit(task.id));
    } catch (err) {
      // 解放を記録した後に落ちれば、もう負った解放でも後始末の再実行でもない —— checkout を消す者はここだけ(ADR 0369 決定7)
      try {
        removeReleasedTaskCheckout(db, task.id, clock.now());
      } catch (left) {
        settleFailure("quietHand", left, QUIETLY);
      }
      throw err;
    }
  }
  return owed();
}

/** ADR 0304 決定1: 盤面が走っている task を倒す —— 解き手(ADR 0482 決定4 / ADR 0492 決定7・8)か、CI 修理子の cancel の範囲で走っている task(ADR 0516 決定9)。
 *  その session を止める手の中で、task の cancel を含む `act` と後始末の印を1つの transaction で書く。止められなければ何も書かず、止められない理由を
 *  返す(観測は読み直しに任せて捨て、人間の扉は拒否にする)。 */
export function stopRunningTaskByBoard(db: Db, stopSession: StopSession | undefined, taskId: string, now: Date, act: () => void): string | undefined {
  if (!stopSession) return "session stopping is unavailable";
  return stopSession(taskId, () =>
    db.transaction(() => {
      act();
      markTeardown(db, taskId, now);
    })(),
  );
}

/** ADR 0492 決定8 / ADR 0304 決定1: 根たち `rootIds` を倒す書き込み `write` —— 範囲に走っている解き手が入れば(`runningResolverFallingWith`)、盤面がその
 *  session を止める手の中で書き、その解き手の id を `write` に渡す(cascade の止める承認)。止められなければ何も書かずに拒む。実行枠の数に依らない。 */
export function writeStoppingFallingResolver<T>(db: Db, stopSession: StopSession | undefined, rootIds: string[], now: Date, write: (stoppedResolver?: string) => T): T {
  return writeStopping(db, stopSession, runningResolverFallingWith(db, rootIds), now, write);
}

/** 走っている task `falling` を倒す書き込み `write` を、盤面がその session を止める手の中で撃つ —— 倒れる走っている task が無ければそのまま撃ち、止められ
 *  なければ何も書かずに拒む。解き手(ADR 0492 決定8)と CI 修理子(ADR 0516 決定9)が通る。 */
export function writeStopping<T>(db: Db, stopSession: StopSession | undefined, falling: string | undefined, now: Date, write: (stopped?: string) => T): T {
  if (falling === undefined) return write();
  let written: { value: T } | undefined;
  const refusal = stopRunningTaskByBoard(db, stopSession, falling, now, () => {
    written = { value: write(falling) };
  });
  if (refusal) throw new DomainError(`cannot stop task ${falling}: ${refusal}`);
  return written!.value;
}

/** 再分解(ADR 0121)の盤面の口 —— 破綻した判断の範囲の持ち主と一緒に倒れる走っている解き手は、盤面が同じ行為でその session を止める(ADR 0492 決定8)。 */
export function redecomposeStoppingResolver(
  db: Db,
  stopSession: StopSession | undefined,
  parent: Task,
  input: Parameters<typeof redecompose>[2],
  actorId: string,
  now: Date,
  authority: Parameters<typeof redecompose>[5],
  isProtectedWorkspace: ((name: string) => boolean) | undefined,
  origin: Parameters<typeof redecompose>[7],
  assigneeDeps: Parameters<typeof redecompose>[8],
): Task[] {
  return writeStoppingFallingResolver(db, stopSession, redecomposeCancelRoots(db, parent), now, (stopped) =>
    redecompose(db, parent, input, actorId, now, authority, isProtectedWorkspace, origin, assigneeDeps, stopped),
  );
}

/** session が決着した = 後始末に入った(ADR 0113)。in-memory の callback は
 *  盤面の crash を越えないので、未了は行に持つ。 */
export function markTeardown(db: Db, taskId: string, now: Date): void {
  db.prepare("UPDATE tasks SET teardown_started_at = ? WHERE id = ?").run(
    now.toISOString(),
    taskId,
  );
}

function clearTeardown(db: Db, taskId: string): void {
  db.prepare("UPDATE tasks SET teardown_started_at = NULL WHERE id = ?").run(taskId);
}

/** slot を取ってから `worker_spawned` を書くまでの継続の門(#1973 / ADR 0118 決定1 / ADR 0305): その継続が属する pickup が
 *  まだ生きた session か。継続の冒頭で呼んで pickup の記録(status・後始末の印・最後の `task_picked_up` の id)を取り、返った述語を
 *  各 await の後・次の副作用の前に読む —— 後始末の印が置かれた・status が動いた・別の pickup が来た(停止 → 解放 → 同じ task の
 *  retry)のどれでも閉じる。pickup は時刻でなく event id で見分ける(時刻を進めない retry で衝突する)。status は `in_progress` と
 *  比べず冒頭の値と比べる —— 盤面の継続の冒頭は必ず `in_progress` で、pickup を経ずに adapter を直接走らせる呼び手を閉じない。 */
export function liveSession(db: Db, taskId: string): () => boolean {
  const record = () => {
    const row = db.prepare("SELECT status, teardown_started_at FROM tasks WHERE id = ?").get(taskId) as
      | { status: Task["status"]; teardown_started_at: string | null }
      | undefined;
    return { ...row, pickup: latestEventOfTask(db, taskId, "task_picked_up")?.id };
  };
  const started = record();
  return () => {
    const now = record();
    return now.status === started.status && now.teardown_started_at === started.teardown_started_at && now.pickup === started.pickup;
  };
}

/** 後始末が未了の session(あれば)。concurrency = 1 なので高々1つである。
 *  起動時の復旧・後始末の時限・「今なぜ pickup が起きないか」の読み口が共有する。 */
export function sessionInTeardown(
  db: Db,
): { taskId: string; startedAt: string; settlement: Settlement; humanStop?: { reason: string | null } } | undefined {
  const row = db
    .prepare(
      "SELECT id, status, teardown_started_at FROM tasks WHERE teardown_started_at IS NOT NULL " +
        "ORDER BY teardown_started_at LIMIT 1",
    )
    .get() as { id: string; status: Task["status"]; teardown_started_at: string } | undefined;
  const stopped = row && latestEventOfTask(db, row.id, "session_stopped_by_human");
  const pickup = row && latestEventOfTask(db, row.id, "task_picked_up");
  return (
    row && {
      taskId: row.id,
      startedAt: row.teardown_started_at,
      // 読み手が行の status から経路を導き直さないように、ここで写像を1度だけ当てる
      settlement: settlementOf(db, row),
      ...(stopped && pickup && stopped.id > pickup.id ? { humanStop: { reason: stopped.payload.reason ?? null } } : {}),
    }
  );
}
