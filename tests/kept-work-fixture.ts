import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import type { Db } from "../src/db.js";
import { appendEvent, type EventKind, type EventPayload, keptWorktreeRef, listEvents } from "../src/events.js";
import { questionKindOf } from "../src/question-kind.js";
import { listChildren } from "../src/tasks.js";
import { boardRefWriter, type WorkspaceConfig } from "../src/workspace.js";
import { commitWork, git, SETUP_REF_WRITE } from "./harness.js";

export type KeptEvent = Extract<EventPayload, { kind: "task_checkout_beyond_branch_kept" }>;

/** ADR 0511 決定3: 別々の段が並ぶ解放の記録に、隠れた `.gitignore` の観測の代わりに残る理由。 */
export const SEPARATE_STAGES = { reason: "the release record may hold work from separate stages of this release, so the board did not check the task checkout for hidden .gitignore files" };

/** task の取り置きの event(ADR 0481 決定4)の payload。 */
export const keptEvents = (db: Db, taskId: string): KeptEvent[] =>
  listEvents(db, taskId).flatMap(({ payload }) => (payload.kind === "task_checkout_beyond_branch_kept" ? [payload] : []));

/** task の子の取り置きの question(ADR 0481 決定5)。 */
export const keptQuestions = (db: Db, taskId: string) => listChildren(db, taskId).filter((child) => child.type === "question" && questionKindOf(child).kind === "kept_work");

/** ADR 0485 決定1: 解放が worktree だけを取り置いた event(最初の項目が `keptWorktreeRef` —— 後ろに入れ子の worktree の項目が続きうる、ADR 0494 決定3)。 */
export const worktreeSetAsides = (db: Db, taskId: string): KeptEvent[] =>
  keptEvents(db, taskId).filter(({ pickup, refs }) => refs[0]?.ref === keptWorktreeRef(taskId, pickup));

/** ADR 0485 決定2: 盤面が checkout を持った event の payload。 */
export const heldEvents = (db: Db, taskId: string) =>
  listEvents(db, taskId).flatMap(({ payload }) => (payload.kind === "task_checkout_held" ? [payload] : []));

/** worktree に git が tree に持てない名前(`git~1/x`)を置く —— worktree だけの取り置きが落ち、盤面が checkout を持つ(ADR 0485 決定2 の `untreeable`)。 */
export function leaveUntreeablePath(checkout: string): void {
  mkdirSync(join(checkout, "git~1"));
  writeFileSync(join(checkout, "git~1", "x"), "x\n");
}

/** task の子の failure question(cancel option が abandon)。 */
export const failureQuestionOf = (db: Db, taskId: string) => listChildren(db, taskId).find((child) => child.question_cancel_option === "abandon");

/** `dir` に入れ子の repo を作り、1つ commit して未 commit の編集と untracked の file を残す。 */
export function nestedRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "--quiet");
  commitWork(dir, "a.txt", "committed\n");
  writeFileSync(join(dir, "a.txt"), "edited\n");
  writeFileSync(join(dir, "untracked.txt"), "untracked\n");
}

/** `kind` の event を書く前に止まる解放(`release`)を1回撃つ —— ref を書いた後に止まった解放のやり直しを作る。
 *  記録を拒んだ DB の失敗は盤面のバグなので、解放は投げる(ADR 0433 決定2)。 */
export function releaseStoppedBefore(db: Db, kind: EventKind, release: () => void): void {
  db.exec(`CREATE TEMP TRIGGER stop_release BEFORE INSERT ON events WHEN NEW.kind = '${kind}' BEGIN SELECT RAISE(ABORT, 'stop the release'); END`);
  expect(release).toThrow("stop the release");
  db.exec("DROP TRIGGER stop_release");
}

/** setup のみ: `task/<id>` が失われた —— 盤面の口で ref を消し、give-up と同じ event を刻む。 */
export function loseTaskBranch(db: Db, named: WorkspaceConfig, taskId: string, at: Date): void {
  const ref = `refs/heads/task/${taskId}`;
  const sha = git(named.path, "rev-parse", ref);
  boardRefWriter(db, named, SETUP_REF_WRITE)(ref, "", () => git(named.path, "update-ref", "-d", ref));
  appendEvent(db, { taskId, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "task_branch_lost", sha }, at });
}
