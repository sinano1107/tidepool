import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { openDb } from "../src/db.js";
import { DomainError } from "../src/domain-error.js";
import { getTask, pickupTask, registerTask, type Task } from "../src/tasks.js";
import { type RunPlace, recordTaskCheckoutTip, refusedEntries, type WorkspaceConfig } from "../src/workspace.js";
import {
  addSubmodule,
  checkoutTaskBranch,
  commitWork,
  completeOnTaskBranch,
  GIT_FIXTURE_TEST_TIMEOUT,
  git,
  HUMAN_WEBUI,
  makeLandingWorkspace,
  prepareAtPickup,
  rememberFixtureHeadRepos,
  submoduleSource,
} from "./harness.js";
import { tempDir } from "./temp-dir.js";

// ADR 0482 決定6 / ADR 0492 決定3: 解き手(根の書く先 `task/<root>` に保護ブランチを merge する子)の完了の門と差分

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

const NOW = new Date("2026-12-12T00:00:00.000Z");

/** done の根 —— `task/<root>` は `conflict.txt` を変え、origin の保護ブランチも同じ行を変えた。`protectedSide` は保護ブランチ側に
 *  足す内容(publisher の clone で commit して push する)。名前の場所の写し `refs/remotes/origin/main` はその後に引く。 */
async function conflictedRoot(name: string, protectedSide: (publisher: string, ws: WorkspaceConfig, db: ReturnType<typeof openDb>) => void | Promise<void> = () => {}) {
  const db = openDb(":memory:");
  onTestFinished(() => {
    db.close();
  });
  const { workspace: ws } = await makeLandingWorkspace(name);
  rememberFixtureHeadRepos(db);
  const root = registerTask(db, { type: "work", title: "root", purpose: "ship the root change", completion_criteria: "the PR exists" }, NOW, ...HUMAN_WEBUI);
  checkoutTaskBranch(db, ws, root.id);
  commitWork(ws.path, "conflict.txt", "root version\n");
  git(ws.path, "checkout", "main");
  completeOnTaskBranch(db, root, "worker", NOW);
  const publisher = await tempDir("tidepool-protected-side-");
  git(publisher, "clone", ws.repo!, ".");
  commitWork(publisher, "conflict.txt", "protected version\n");
  await protectedSide(publisher, ws, db);
  git(publisher, "push", "origin", "main");
  git(ws.path, "fetch", "origin", "main");
  return { db, ws, root: getTask(db, root.id)! };
}

/** 根の子として拾った work の checkout で、名前の場所の保護ブランチを merge し、conflict を両側を並べて解いて commit する。 */
async function childMergingProtected(db: ReturnType<typeof openDb>, ws: WorkspaceConfig, root: Task) {
  const registered = registerTask(db, { type: "work", parent_id: root.id, title: "merge main", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  const child = pickupTask(db, registered, "deckhand", NOW)!;
  const place = await prepareAtPickup(db, ws, child);
  git(place.path, "fetch", "--quiet", ws.path, "refs/remotes/origin/main:refs/protected");
  expect(() => git(place.path, "merge", "--quiet", "refs/protected")).toThrow();
  writeFileSync(join(place.path, "conflict.txt"), "root version\nprotected version\n");
  git(place.path, "add", "-A");
  git(place.path, "commit", "--quiet", "--no-edit");
  return { child, place };
}

/** 完了の門の形(`complete_task`): tip を記録してから、拒む entry を判じる。他の task の commit は記録の前に DomainError で拒まれる。 */
const gate = (db: ReturnType<typeof openDb>, ws: WorkspaceConfig, child: Task, place: RunPlace) =>
  recordTaskCheckoutTip(db, place, child.id, NOW, (tip) => refusedEntries(db, ws, getTask(db, child.id)!, () => NOW, tip));

// 特性: 解き手の始点を置き換える前、保護ブランチを merge した子の門は保護ブランチ側から来た path を子の差分に数える(ADR 0482 決定6 の前)
it("特性: 保護ブランチを merge した子の門は、保護ブランチ側の人間しか書けない path を子の変更として拒む", async () => {
  const { db, ws, root } = await conflictedRoot("resolver-char-human-only", (publisher) => commitWork(publisher, ".mcp.json", "{}\n"));
  const { child, place } = await childMergingProtected(db, ws, root);

  expect(gate(db, ws, child, place).refusal).toMatchObject({ axis: "human_only", paths: [".mcp.json"] });
});

it("特性: 保護ブランチを merge した子の門は、保護ブランチ側の gitlink を子の変更として拒む", async () => {
  const source = await submoduleSource("resolver-char-gitlink-source");
  const { db, ws, root } = await conflictedRoot("resolver-char-gitlink", (publisher) => {
    addSubmodule(publisher, source);
    git(publisher, "commit", "--quiet", "-m", "add the library as a submodule");
  });
  const { child, place } = await childMergingProtected(db, ws, root);

  expect(gate(db, ws, child, place).refusal).toMatchObject({ axis: "gitlink", paths: ["mod"] });
});

it("特性: 保護ブランチを merge した子の門は、保護ブランチの履歴にある別の task の commit では拒まない", async () => {
  let other: Task | undefined;
  const { db, ws, root } = await conflictedRoot("resolver-char-other-task", (publisher, workspace, board) => {
    other = registerTask(board, { type: "work", title: "other", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
    checkoutTaskBranch(board, workspace, other.id, "origin/main");
    commitWork(workspace.path, "other.txt", "other\n");
    git(workspace.path, "checkout", "main");
    git(publisher, "fetch", "--quiet", workspace.path, `task/${other.id}:landed`);
    git(publisher, "merge", "--quiet", "--no-ff", "--no-edit", "landed");
  });
  const { child, place } = await childMergingProtected(db, ws, root);

  expect(() => gate(db, ws, child, place)).not.toThrow(DomainError);
  expect(git(ws.path, "merge-base", "--is-ancestor", `task/${other!.id}`, `task/${child.id}`)).toBe("");
});
