import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { stderrTail } from "./child-stream.js";
import { claudeExitFields, claudeStreamObservation, observeClaudeLine } from "./claude-stream-reader.js";
import { codexExitFields, codexStreamObservation, observeCodexLine, parseJsonl } from "./codex-stream-reader.js";
import type { Db } from "./db.js";
import { appendEvent, type EventPayload, type EventRow, listEventsOfKinds, SESSION_WINDOW_KINDS, sessionWindow } from "./events.js";
import { quarantineUnclosedSession } from "./failed-teardown.js";
import { hasEpisodeOfAnyVersion, projectAndPersist } from "./precedent.js";
import type { Harness } from "./registry.js";
import { removeTree } from "./remove-tree.js";
import { parseStreamLine } from "./stream-json.js";
import { getTask, opensReviewCommandAllowlist } from "./tasks.js";
import type { TeardownAction } from "./teardown.js";
import { readRecordFile, wasCut } from "./transcript-store.js";
import { settleFailure, tryRead } from "./unattended-failure.js";

/** session の一時領域の名前の頭(ADR 0257 決定2)。adapter の mkdtemp と起動時の復旧の削除が共有する(ADR 0315 決定5)。短いのは CLI の socket の
 *  path の上限のため(`WORKER_AREA_PATH`)。末尾の `-` で、同じ区画に並ぶ checkout の番地(`<task id>`、`<task id>.checkout` など)には当たらない。 */
export const taskTempPrefix = (taskId: string) => `${taskId}-`;

/** session の dir の削除(ADR 0257 決定2): 失敗は log だけで、残りの後始末を止めない(issue #705)。`by` は log の名乗りで、`WorkerSessions` は
 *  既定で呼ぶ。 */
export function removeSessionDir(dir: string, by: "worker" | "recovery" = "worker"): void {
  try {
    removeTree(dir);
  } catch (err) {
    settleFailure("sessionDirRemoval", err, { logged: ({ error }) => console.error(`[${by}] could not remove ${dir}:`, error) });
  }
}

/** session を閉じる1本(ADR 0315 決定1): exit の記録 → 一時領域の削除 → 投影、この順で。exit は投影より先 ——
 *  投影は `worker_exited_event_id` を写し、同じ版では作り直せない。手に分けて返す: worker session の module は束に乗せて runner に撃たせ、投げた手から
 *  撃ち直す(ADR 0342 決定6)—— 1手に畳むと受理が `worker_exited` を2行書く。起動時の復旧はその場で順に撃つ。
 *  `exit` は撃つ時に読む —— Codex の読み直しの結果は分類の解決で入る。 */
export function closeSessionActions(
  db: Db,
  exit: () => { taskId: string; actorId: string; at: Date; payload: Extract<EventPayload, { kind: "worker_exited" }> },
  removeTaskTemp: () => void,
  project: () => void,
): TeardownAction[] {
  return [
    () => {
      const { taskId, actorId, payload, at } = exit();
      appendEvent(db, { taskId, actorId, origin: "board", payload, at });
    },
    removeTaskTemp,
    project,
  ];
}

/** `sessionDirParents`: session の dir を task の接頭辞で作る置き場 —— worker の区画の家の領域と、Codex の spawn ごとの `HOME` の置き場(ADR 0512 決定2)。 */
type RecordCloseOptions = { logDir: string; sessionDirParents: readonly string[]; watermark: number; now: Date };

/** 前の盤面が閉じ切らなかった session を閉じる起動時の復旧(ADR 0315 決定1〜5)。対象は `watermark`(起動時点の最大 event id)
 *  以下の spawn だけ —— 起動の後に走るとき、走行中の別の盤面の session に偽の exit を書かない。
 *  session を閉じる手が投げたら、閉じ切らなかった session の行を立てて走査を打ち切る(ADR 0344 決定2)。 */
export function closeUnclosedSessions(db: Db, opts: RecordCloseOptions): void {
  const events = listEventsOfKinds(db, SESSION_WINDOW_KINDS);
  for (const spawned of events) {
    if (spawned.id > opts.watermark || spawned.task_id === null) continue;
    try {
      closeSpawned(db, events, spawned, opts);
    } catch (err) {
      const { id, task_id: taskId } = spawned;
      settleFailure("unclosedSessionRecovery", err, {
        unclosedSession: ({ error }) => {
          // 行は例外の本文だけを持つので、stack は log に残す(後始末の runner の fail と同じ)
          console.error(`[recovery] could not close session ${id} of task ${taskId}:`, error);
          quarantineUnclosedSession(db, id, taskId, error, opts.now);
        },
      });
      // ADR 0344 決定2: 1原因に session の数だけ回答を求めない —— 残りは直して立て直した次の起動の復旧に任せる
      return;
    }
  }
}

/** 1つの spawn を記録から閉じ直す(ADR 0344 決定3)。閉じ切らなかった session の受理の、再起動を跨いだ側の検査。投げたら呼び手へ返す。
 *  ここでの `watermark` は一時領域の削除の門にだけ使う(ADR 0344 決定5)—— 対象は名指しの spawn で、線では選ばない。 */
export function closeSessionFromRecord(db: Db, spawnId: number, opts: RecordCloseOptions): void {
  const events = listEventsOfKinds(db, SESSION_WINDOW_KINDS);
  const spawned = events.find((e) => e.id === spawnId);
  if (spawned) closeSpawned(db, events, spawned, opts);
}

/** 起動時の復旧と受理が共有する spawn ごとの閉じ方(ADR 0344 決定3: 写しを増やさない)。冪等: exit があれば書かず、Episode があれば投影しない。
 *  資源の停止の登録は撃たない(ADR 0316 決定3)。 */
function closeSpawned(db: Db, events: EventRow[], spawned: EventRow, opts: RecordCloseOptions): void {
  if (spawned.payload.kind !== "worker_spawned" || spawned.task_id === null) return;
  // shortcut: spawn ごとに盤面全体の event を舐める O(n²)、transcript も読み手と投影器で2度読む。起動が遅くなったら task ごとに分けて渡し、読みを1度にする
  const window = sessionWindow(events, spawned);
  // process を1つも持たなかった session は閉じない —— exit も Episode も一時領域の削除も無い(ADR 0316 決定4 / #2633)
  if (window.neverRan) return;
  const taskId = spawned.task_id;
  const { harness } = spawned.payload;
  const base = join(opts.logDir, `${taskId}.${spawned.id}`);
  const transcriptPath = `${base}.stream.jsonl`;
  const task = getTask(db, taskId);
  const commandFloor = task !== undefined && opensReviewCommandAllowlist(task.type);
  // transcript が無い session は投影できない —— 試みず記録もしない。exit があっても起動のたびに報告し続けない(ADR 0316 決定2)
  const transcript = existsSync(transcriptPath);
  const project = () => {
    if (transcript && !hasEpisodeOfAnyVersion(db, spawned.id)) projectAndPersist(db, { workerSpawnedEventId: spawned.id, transcriptPath });
  };
  if (window.exited) {
    project();
    return;
  }
  const actions = closeSessionActions(
    db,
    () => {
      const fields = streamExitFields(harness, transcriptPath, commandFloor);
      return {
        taskId,
        actorId: spawned.actor_id,
        at: opts.now,
        payload: {
          kind: "worker_exited",
          exit_observed: false,
          exit_code: null,
          signal: null,
          stderr_tail: readStderrTail(`${base}.stderr.log`),
          ...fields,
          // ADR 0490 決定3: 盤面の sandbox が拒んだ通信先は、落ちた盤面の memory にしか無かった
          ...(calledBoardSandbox(db, spawned) && { allowlist_refusals: { ...fields.allowlist_refusals, board_sandbox: null } }),
          worker_spawned_event_id: spawned.id,
          output_closed: false,
        },
      };
    },
    // ADR 0344 決定5: path は session ごとに記録に無く、task 接頭辞の削除は watermark より後の走っている session の領域も消す。watermark 以下の後の spawn は死んでいるので止めない
    // shortcut: 飛ばした一時領域は後から消えない —— 閉じ直しは window.exited で削除の前に返り、`WorkerSessions` はその session の path しか消さない。ほかにも、
    // 検査が session の dir(Codex の task temp・HOME・git の設定、Claude の task temp・config・git の設定・plugin)を作ってから `worker_spawned` を書くまでに
    // 盤面が止まると、その dir はどの復旧にも当たらない(spawn の記録が無い)。代理 MCP の上流の `tools/list` を待つ間もここに入る。preflight の
    // 最中に殺されると `codex-homes` に `tidepool-codex-preflight-read-*` が、区画に `tidepool-codex-preflight-*` と nil UUID の task temp
    // `00000000-0000-0000-0000-000000000000-*` が残る(起動時の復旧は実在の task id しか掃かない)。区画にも、呼び出しの最中に盤面が殺された Board call の
    // 置き場と `@containment-check` と、盤面の sandbox の検査の置き場が残る。どちらの置き場も再起動では消えない。残骸を観測したら見直す
    () => {
      if (!events.some((e) => e.kind === "worker_spawned" && e.task_id === taskId && e.id > opts.watermark)) removeTaskTemps(opts.sessionDirParents, taskId);
    },
    project,
  );
  for (const action of actions) action();
}

/** この spawn の session が盤面の sandbox の verb を呼んだか。session の id は、spawn の前の最後の pickup の event。 */
function calledBoardSandbox(db: Db, spawned: EventRow): boolean {
  return db
    .prepare("SELECT 1 FROM board_sandbox_calls WHERE task_id = ? AND session_id = (SELECT max(id) FROM events WHERE task_id = ? AND kind = 'task_picked_up' AND id < ?)")
    .get(spawned.task_id, spawned.task_id, spawned.id) !== undefined;
}

/** live の adapter と同じ読み手に transcript の行を食わせる(ADR 0316 決定1)。読み手は投影器と同じく `worker_spawned.harness` で選ぶ。
 *  末尾の改行の無い行も1行として読む(live の flush と同じ)。無い・読めない transcript は欄を欠測にし(決定2)、`stream_read: false` の印を付ける(ADR 0432 決定1)—— 閉じる事実は変わらない(決定2)。
 *  上限で切れた transcript も同じ欠測にする(ADR 0477 決定3)—— 切れた先にあった拒否・差し替え・応答を「無かった」と記録しない。 */
function streamExitFields(harness: Harness, path: string, commandFloor: boolean) {
  const read = tryRead("closedTranscript", () => readRecordFile(path)?.split("\n"));
  const lines = read.ok ? read.value : undefined;
  if (lines === undefined || wasCut(lines)) {
    // ADR 0432 決定1: 欠測を印で残す —— 配列の欄は `[]` のままで、印が無ければ「読んで無かった」と区別できない
    // ADR 0487 決定5: 読めなかった transcript を0ターンとは記録しない
    const { turn_ran: _turnRan, ...fields } = observedExitFields(harness, [], commandFloor);
    return { ...fields, stream_read: false as const };
  }
  return observedExitFields(harness, lines, commandFloor);
}

/** ADR 0490 決定3: コマンドの床は spawn の時点の床 —— Claude の session で、task の type が Review command allowlist を開くとき。 */
function observedExitFields(harness: Harness, lines: readonly string[], commandFloor: boolean) {
  if (harness === "codex") {
    const observed = codexStreamObservation();
    for (const line of lines) observeCodexLine(observed, parseJsonl(line));
    return codexExitFields(observed);
  }
  const observed = claudeStreamObservation({ commandFloor });
  for (const line of lines) observeClaudeLine(observed, parseStreamLine(line));
  return claudeExitFields(observed);
}

function readStderrTail(path: string): string | null {
  const tail = tryRead("closedStderrTail", () => stderrTail(readRecordFile(path) ?? ""));
  return tail.ok ? tail.value : null;
}

function removeTaskTemps(parents: readonly string[], taskId: string): void {
  // 削除の失敗は log だけで、閉じる手を投げない(`removeSessionDir` と同じ、issue #705)—— 投げると行が立ち、閉じ直しは window.exited で削除を撃たないまま受理を通す
  for (const parent of parents) {
    const names = tryRead("sessionDirNames", () => readdirSync(parent));
    if (!names.ok) {
      // Codex の HOME の置き場は、Codex の worker を1度も起こしていない家には無い
      if ((names.reason as NodeJS.ErrnoException).code !== "ENOENT") console.error(`[recovery] could not read ${parent}:`, names.reason);
      continue;
    }
    for (const name of names.value) {
      if (name.startsWith(taskTempPrefix(taskId))) removeSessionDir(join(parent, name), "recovery");
    }
  }
}
