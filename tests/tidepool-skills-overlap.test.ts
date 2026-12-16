import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { api, bootTidepool, callAsTask, checkoutOf, commitWork, GIT_FIXTURE_TEST_TIMEOUT, git, HOUR, makeRemoteBackedWorkspace, makeWorkspace, questions, registerWork, type Tidepool, WORK_COMPLETION } from "./harness.js";

// `.tidepool/skills/` の名前と checkout の skill の名前の重なり(ADR 0497 決定5)は、直せば検査が通る所が持つ(ADR 0498 決定6):
// 保護ブランチの tree なら workspace の Quarantine、その task 自身の commit なら完了の門の拒否、残りは task の失敗。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(async () => {
  await t?.stop();
});

const SKILL = "---\ndescription: File an issue.\n---\nFile it.\n";
/** 置き場の dir を作ってから commit する。 */
const commitSkill = (repo: string, path: string, body = SKILL) => {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  commitWork(repo, path, body);
};
const openWorkspaceQuarantine = async (name: string) =>
  (await questions(t)).find((q: any) => q.question_quarantine_kind === "workspace" && q.question_quarantine_value === name && q.status === "todo");

it("保護ブランチの tree の重なりは workspace の Quarantine で、直した後の回答で pickup が再開し、直す前の回答は拒まれる", async () => {
  const { workspace: ws, publish } = await makeRemoteBackedWorkspace("skills-overlap-protected");
  publish(".tidepool/skills/filing/SKILL.md", SKILL, "add the filing skill");
  publish(".agents/skills/issue-filer/SKILL.md", "---\nname: filing\n---\nbody\n", "add a skill Codex calls filing");
  t = await bootTidepool({ workspace: ws });
  const task = await registerWork(t, "file the notes");
  await t.clock.advance(HOUR);
  const question = (await openWorkspaceQuarantine(ws.name))!;
  const answer = () => api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, { answers: ["repaired"] });

  expect(question.purpose).toContain('"filing" (.tidepool/skills/filing, .agents/skills/issue-filer)');
  expect(t.worker.started.some(({ id }) => id === task.id)).toBe(false);
  expect((await answer()).json.error).toContain('"filing" (.tidepool/skills/filing, .agents/skills/issue-filer)');
  publish(".agents/skills/issue-filer/SKILL.md", "---\nname: issue-filer\n---\nbody\n", "rename the Codex skill");
  const repaired = await answer();
  expect(repaired.status, JSON.stringify(repaired.json)).toBe(200);
  await t.clock.advance(HOUR);

  expect(t.worker.started.some(({ id }) => id === task.id)).toBe(true);
});

it("その task 自身の commit が作った重なりは完了の門が拒み、worker が直せば門を通る", async () => {
  const ws = await makeWorkspace("skills-overlap-own");
  commitSkill(ws.path, ".tidepool/skills/filing/SKILL.md");
  t = await bootTidepool({ workspace: ws });
  const task = await registerWork(t, "add a checkout skill");
  await t.clock.advance(HOUR);
  const checkout = checkoutOf(t.db, task.id);
  commitSkill(checkout, ".claude/skills/filing/SKILL.md");

  const refused = await callAsTask(t, task.id, "complete_task", WORK_COMPLETION);
  expect(refused.isError).toBe(true);
  expect(refused.content[0].text).toContain("rename or remove one skill of each shared name and commit, then call complete_task again\n- .tidepool/skills/filing\n- .claude/skills/filing");

  git(checkout, "mv", ".claude/skills/filing", ".claude/skills/issue-filing");
  git(checkout, "commit", "-m", "rename the checkout skill");
  // 門を通った完了は、保守役でない worker の指示の file の変更として承認 question に止まる(ADR 0448 決定4 ①)
  expect((await callAsTask(t, task.id, "complete_task", WORK_COMPLETION)).isError ?? false).toBe(false);
});

// ADR 0498 決定1・4・6: 書き手に返せない重なり(ここでは人間の手の commit が保護ブランチの skill と組み合わさった tree)は、workspace を止めず
// その task の失敗(出口は abandon だけ)
it("人間の手の commit が作った重なりは、spawn せずにその task の失敗になり、workspace は止まらない", async () => {
  const ws = await makeWorkspace("skills-overlap-human");
  commitSkill(ws.path, ".tidepool/skills/filing/SKILL.md");
  t = await bootTidepool({ workspace: ws });
  const parent = await registerWork(t, "write the skills myself", undefined, "human");
  const workbench = (await api(t.baseUrl, "POST", `/api/tasks/${parent.id}/start-work`, {})).json.path;
  commitSkill(workbench, ".claude/skills/filing/SKILL.md");
  expect((await api(t.baseUrl, "POST", `/api/tasks/${parent.id}/take-in`, {})).status).toBe(200);
  const child = (await api(t.baseUrl, "POST", "/api/tasks", {
    type: "work", title: "file the notes", purpose: "p", completion_criteria: "c", parent_id: parent.id, decompose_reason: "file what the skills say", assignee: "tako",
  })).json;
  await t.clock.advance(HOUR);

  const failure = (await questions(t)).find((q: any) => q.parent_id === child.id && q.status === "todo");
  expect(failure.title).toBe("worker never started for task: file the notes");
  expect(failure.purpose).toContain('"filing" (.tidepool/skills/filing, .claude/skills/filing)');
  expect(failure.question_items[0].options).toEqual(["abandon"]);
  expect(t.worker.started.some(({ id }) => id === child.id)).toBe(false);
  expect(await openWorkspaceQuarantine(ws.name)).toBeUndefined();

  const next = await registerWork(t, "write the notes");
  await t.clock.advance(HOUR);
  expect(t.worker.started.some(({ id }) => id === next.id)).toBe(true);
});
