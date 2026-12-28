import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Db } from "../src/db.js";
import { recordInstructionTrust } from "../src/instruction-stop.js";
import { registerResolver, registerTask, type Task } from "../src/tasks.js";
import type { RunPlace, WorkspaceConfig } from "../src/workspace.js";
import { checkoutTaskBranch, commitWork, git, HUMAN_WEBUI } from "./harness.js";

/** path ごとの本文 —— undefined はその側が消した file。 */
export type Files = Record<string, string | undefined>;

export type ResolverSides = { base?: Files; ours?: Files; theirs?: Files; counterpart?: "protected branch" | "child" };

/** setup のみ: `conflict.txt` で conflict した、まだ拾われていない解き手。`base` は両側の共通の祖先、`ours` は書く先、`theirs` は相手側に足す file で、
 *  相手側は保護ブランチか、merge back で運ばれる子のブランチ。 */
export function conflictedResolver(db: Db, ws: WorkspaceConfig, now: Date, { base = {}, ours = {}, theirs = {}, counterpart = "protected branch" }: ResolverSides): Task {
  const write = (files: Files) => {
    for (const [path, body] of Object.entries(files)) {
      if (body === undefined) {
        git(ws.path, "rm", "--quiet", path);
        git(ws.path, "commit", "--quiet", "-m", `remove ${path}`);
        continue;
      }
      mkdirSync(join(ws.path, dirname(path)), { recursive: true });
      commitWork(ws.path, path, body);
    }
  };
  const work = (title: string, parent_id?: string) =>
    registerTask(db, { type: "work", title, purpose: "p", completion_criteria: "c", ...(parent_id === undefined ? { workspace: ws.name } : { parent_id }) }, now, ...HUMAN_WEBUI);
  write(base);
  const owner = work("owner");
  checkoutTaskBranch(db, ws, owner.id);
  write({ ...ours, "conflict.txt": "our version\n" });
  git(ws.path, "checkout", "main");
  let ref = "refs/heads/main";
  if (counterpart === "child") {
    const child = work("carried work", owner.id);
    checkoutTaskBranch(db, ws, child.id);
    ref = `refs/heads/task/${child.id}`;
  }
  write({ ...theirs, "conflict.txt": "their version\n" });
  git(ws.path, "checkout", "main");
  return registerResolver(db, owner, { mark: { target: `task/${owner.id}`, counterpart: ref }, conflicted: ["conflict.txt"], prNumber: null }, now)!;
}

/** setup のみ: 書く先が変えた指示の file を人間が承認した版にする —— spawn の線(ADR 0448 決定1)を通す。 */
export function approveOurInstructions(db: Db, ws: Pick<WorkspaceConfig, "name" | "path">, { parent_id }: Pick<Task, "parent_id">, paths: string[]): void {
  const entries = paths.map((path) => ({ path, commit: git(ws.path, "log", "-1", "--format=%H", `task/${parent_id}`, "--", path) }));
  recordInstructionTrust(db, ws.name, entries, "approved", parent_id!, new Date(0));
}

/** 解き手が `conflict.txt` を両側を並べて解き、`git add -A` と `git commit` で進行中の merge を閉じる。 */
export function resolveConflict({ path }: Pick<RunPlace, "path">): void {
  writeFileSync(join(path, "conflict.txt"), "our version\ntheir version\n");
  git(path, "add", "-A");
  git(path, "commit", "--quiet", "--no-edit");
}
