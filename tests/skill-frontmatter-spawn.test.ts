import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentView } from "../src/agent-create.js";
import {
  api,
  bootClaudeOn,
  callAsTask,
  checkoutOf,
  claudeSpawnOf,
  commitSkill,
  commitWork,
  GIT_FIXTURE_TEST_TIMEOUT,
  git,
  HOUR,
  makeWorkspace,
  poseThroughAudit,
  questions,
  queueWork,
  runNow,
  type Tidepool,
  WORK_COMPLETION,
} from "./harness.js";

// ADR 0472 決定2・4: the Claude spawn closes the checkout's violating skills and commands from the version it runs on. The
// verdicts are stated at the domain seam (tests/skill-frontmatter.test.ts); here, the `off` names (ADR 0501 決定1), the record and the
// `permitted` set, a violation only on the task branch, a review's replaced tree, and an examinee whose agent permits a violating
// skill (ADR 0472 決定6; which skills an agent permits is stated in tests/skill-frontmatter.test.ts).

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(async () => {
  await t?.stop();
});

// the spawn line (ADR 0448 決定1) trusts an instruction maintainer's own earlier session, so the skill reaches the spawn
const MAINTAINER = { list: () => [{ name: "deckhand", instructionMaintainer: true } as AgentView] };
const FORKED = ".claude/skills/forked/SKILL.md";
const VIOLATING = "---\nname: forked\ncontext: fork\nagent: prober\n---\nbody\n";
const CLEAN = "---\nname: forked\ndescription: Fine.\n---\nbody\n";
const skillOff = (args: string[]) => Object.keys(JSON.parse(readFileSync(args[args.indexOf("--settings") + 1]!, "utf8")).skillOverrides ?? {});
const spawnedOf = async (id: string) =>
  ((await api(t.baseUrl, "GET", `/api/tasks/${id}/events`)).json as Array<{ kind: string; payload: any }>).filter(({ kind }) => kind === "worker_spawned");

it("task のブランチにだけある違反は task を失敗させず、次の spawn で違反した skill と command を off で閉じ、届けなかった列に載せ、許可した集合から外す(ADR 0472 決定2・4)", async () => {
  const ws = await makeWorkspace("skill-keys-task-branch");
  const listed = async () => ({ skills: ["clean", "forked"], agents: [], slashCommands: ["clean", "forked"] });
  const booted = await bootClaudeOn(ws, { agentAdmin: MAINTAINER, skillPings: { enumerateSkills: listed, enumerateHostSkills: async () => ({ skills: [], agents: [], slashCommands: [] }) } });
  t = booted.t;
  const task = queueWork(t, "add a skill", ws.name);
  await t.clock.advance(HOUR);
  await vi.waitFor(() => expect(claudeSpawnOf(booted.proc, task.id)).toBeDefined());
  const checkout = checkoutOf(t.db, task.id);
  mkdirSync(join(checkout, ".claude/skills/forked"), { recursive: true });
  mkdirSync(join(checkout, ".claude/skills/clean"), { recursive: true });
  mkdirSync(join(checkout, ".claude/commands/grp"), { recursive: true });
  commitWork(checkout, FORKED, VIOLATING);
  commitWork(checkout, ".claude/skills/clean/SKILL.md", CLEAN);
  commitWork(checkout, ".claude/commands/grp/inner.md", "---\nallowed-tools: Bash\n---\nbody\n");
  await callAsTask(t, task.id, "escalate", { context: "which name?", questions: [{ title: "which name?", options: ["forked", "other"], recommendation: "forked" }] });
  booted.proc.emitExit(0, null);
  const stop = (await questions(t)).find((q: any) => q.parent_id === task.id && q.status === "todo");
  expect((await api(t.baseUrl, "POST", `/api/tasks/${stop.id}/answer`, { answers: ["forked"] })).status).toBe(200);
  await t.clock.advance(HOUR);

  await vi.waitFor(async () => expect(await spawnedOf(task.id)).toHaveLength(2));
  const rerun = booted.proc.calls.filter((call) => call.args.some((arg) => arg.endsWith(`${task.id}.sandbox.json`))).at(-1)!;
  expect(skillOff(rerun.args)).toEqual(["forked", "grp:inner"]);
  expect((await spawnedOf(task.id)).at(-1)!.payload.skills).toMatchObject({
    permitted: ["clean"],
    withheld: [
      { name: "forked", path: FORKED, keys: ["context", "agent"] },
      { name: "grp:inner", path: ".claude/commands/grp/inner.md", keys: ["allowed-tools"] },
    ],
  });
  expect((await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("in_progress");
});

it("review の spawn は ADR 0448 決定5 で置き換えた後の tree を検査する(ADR 0472 決定4)", async () => {
  const ws = await makeWorkspace("skill-keys-review");
  mkdirSync(join(ws.path, ".claude/skills/forked"), { recursive: true });
  commitWork(ws.path, FORKED, VIOLATING);
  const booted = await bootClaudeOn(ws, { agentAdmin: MAINTAINER });
  t = booted.t;
  const parent = queueWork(t, "fix the skill", ws.name);
  await t.clock.advance(HOUR);
  await vi.waitFor(() => expect(claudeSpawnOf(booted.proc, parent.id)).toBeDefined());
  commitWork(checkoutOf(t.db, parent.id), FORKED, CLEAN);
  expect((await callAsTask(t, parent.id, "complete_task", WORK_COMPLETION)).isError).toBeFalsy();
  booted.proc.emitExit(0, null);
  const children = (await api(t.baseUrl, "GET", "/api/tasks")).json.filter((x: any) => x.parent_id === parent.id);
  const reviewId = children.find((child: any) => child.type === "review").id;
  await runNow(t, reviewId);
  await vi.waitFor(() => expect(claudeSpawnOf(booted.proc, reviewId)).toBeDefined());

  const { args, cwd } = claudeSpawnOf(booted.proc, reviewId)!;
  // the tip carries the clean version; the replacement put the trusted, violating one in the worktree
  expect(git(cwd, "show", `HEAD:${FORKED}`)).toBe(CLEAN.trimEnd());
  expect(skillOff(args)).toEqual(["forked"]);
  expect((await spawnedOf(reviewId))[0]!.payload.skills.withheld).toEqual([{ name: "forked", path: FORKED, keys: ["context", "agent"] }]);
});

/** 出題の head に skill `forked`(既定では違反した版)と許す鍵だけの `clean` を置いた Interview の受験者を、`skills` を持つ agent で拾わせる。 */
async function pickedExaminee(name: string, skills: string, forked = VIOLATING) {
  const ws = await makeWorkspace(name);
  const listed = async (cwd: string) => ({ skills: existsSync(join(cwd, FORKED)) ? ["clean", "forked"] : [], agents: [], slashCommands: [] });
  const booted = await bootClaudeOn(ws, {
    registryFiles: { "agents/deckhand.md": `---\nversion: "1"\nauthority: standard\ndescription: Answers probes.\nprovider: anthropic\nskills: ${skills}\n---\nYou are Deckhand.\n` },
    skillPings: { enumerateSkills: listed, enumerateHostSkills: async () => ({ skills: [], agents: [], slashCommands: [] }) },
  });
  t = booted.t;
  const root = (await api(t.baseUrl, "POST", "/api/tasks", {
    type: "interview", title: "parser interview", hypothesis: "the target can write a parser", tier: "frontier",
    interview_targets: [{ provider: "anthropic", model: "claude-opus-4-6", effort: "high" }],
  })).json;
  await vi.waitFor(() => expect(claudeSpawnOf(booted.proc, root.id)).toBeDefined());
  const checkout = checkoutOf(t.db, root.id);
  commitSkill(checkout, FORKED, forked);
  commitSkill(checkout, ".claude/skills/clean/SKILL.md", CLEAN);
  let exited = 0;
  const [examinee] = await poseThroughAudit(t, root.id, { title: "parser probe", probe: "write a parser", completion_criteria: "parses fixtures", rubric: "tests pass" }, async (taskId) => {
    await vi.waitFor(() => expect(claudeSpawnOf(booted.proc, taskId)).toBeDefined());
    booted.proc.emitExitAt(exited++, 0, null);
  });
  await runNow(t, examinee!);
  return { proc: booted.proc, examinee: examinee! };
}

it("受験者の agent が許した skill が出題の head で違反していれば、受験者は worker を起こさずに task の失敗になり、組の停止は立たない(ADR 0472 決定6)", async () => {
  const { proc, examinee } = await pickedExaminee("skill-keys-examinee-permitted", "['@workspace']");

  const failure = await vi.waitFor(async () => {
    const question = (await questions(t)).find((q: any) => q.parent_id === examinee);
    expect(question).toBeDefined();
    return question;
  });
  expect(failure).toMatchObject({ title: "worker never started for task: parser probe", question_cancel_option: "abandon" });
  expect(failure.purpose).toContain(`\n- ${FORKED}: "context", "agent"`);
  expect(failure.purpose).not.toContain("clean");
  // the examinee reads this text in its history after a retry (ADR 0263)
  expect(failure.purpose).not.toMatch(/interview/i);
  expect(claudeSpawnOf(proc, examinee)).toBeUndefined();
  expect((await questions(t)).filter((q: any) => q.question_quarantine_kind)).toEqual([]);
});

it("受験者の agent が許していない skill の違反では、受験者は走り、その skill を閉じて記録するだけになる(ADR 0472 決定6)", async () => {
  const { proc, examinee } = await pickedExaminee("skill-keys-examinee-unpermitted", "[clean]");

  const { args } = await vi.waitFor(() => {
    const call = claudeSpawnOf(proc, examinee);
    expect(call).toBeDefined();
    return call!;
  });
  expect(skillOff(args)).toEqual(["forked"]);
  expect((await spawnedOf(examinee))[0]!.payload.skills).toMatchObject({ permitted: ["clean"], withheld: [{ name: "forked", path: FORKED, keys: ["context", "agent"] }] });
  expect((await questions(t)).filter((q: any) => q.parent_id === examinee || q.question_quarantine_kind)).toEqual([]);
});

it("受験者が自分のブランチに書いた違反では、許した skill でも再実行は失敗せず、その skill を閉じて記録するだけになる(ADR 0472 決定6)", async () => {
  const { proc, examinee } = await pickedExaminee("skill-keys-examinee-rerun", "['@workspace']", CLEAN);
  await vi.waitFor(() => expect(claudeSpawnOf(proc, examinee)).toBeDefined());
  commitWork(checkoutOf(t.db, examinee), FORKED, VIOLATING);
  const escalated = await callAsTask(t, examinee, "escalate", { context: "which format?", questions: [{ title: "which format?", options: ["yaml", "toml"], recommendation: "yaml" }] });
  expect(escalated.isError, JSON.stringify(escalated)).toBeFalsy();
  proc.emitExit(0, null);
  const question = (await questions(t)).find((q: any) => q.parent_id === examinee);
  expect((await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, { answers: ["yaml"] })).status).toBe(200);
  await runNow(t, examinee);

  await vi.waitFor(async () => expect(await spawnedOf(examinee)).toHaveLength(2));
  const rerun = proc.calls.filter((call) => call.args.some((arg) => arg.endsWith(`${examinee}.sandbox.json`))).at(-1)!;
  expect(skillOff(rerun.args)).toEqual(["forked"]);
  expect((await spawnedOf(examinee))[1]!.payload.skills).toMatchObject({ permitted: ["clean"], withheld: [{ name: "forked", path: FORKED, keys: ["context", "agent"] }] });
  expect((await questions(t)).filter((q: any) => (q.parent_id === examinee && q.id !== question.id) || q.question_quarantine_kind)).toEqual([]);
});
