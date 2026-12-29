import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { mkdir, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { BOARD_ACTOR_ID, HUMAN_ACTOR_ID } from "../src/actor-id.js";
import type { AgentView } from "../src/agent-create.js";
import { boardDoctrine } from "../src/board-prose.js";
import { BOARD_TERMS } from "../src/board-terms.js";
import type { CodexAppServerProbe } from "../src/codex-app-server.js";
import { CODEX_FEATURE_SNAPSHOT, checkoutRootReads, closedSurfaceConfig, configArgs, createCodexWorkspaceCheck, exposedToolsConfig, listedSkillPaths, permissionConfig, resolveCodexExecutable } from "../src/codex-worker.js";
import { openDb } from "../src/db.js";
import { appendEvent, type EventPayload, listEvents, listEventsOfKinds, type TaskDiffRecord } from "../src/events.js";
import { executionSettingsFor } from "../src/execution-setting.js";
import { fenced } from "../src/fence.js";
import { quarantineChecks, submitAnswer } from "../src/human-verbs.js";
import { buildMemoryInjection, buildMetaReviewMaterial, humanEntryInput, type InjectionQuery, invalidateMemoryEntry, recordBehavior, recordKnowledge } from "../src/memory.js";
import { registerMetaReview } from "../src/meta-review.js";
import { EXTRACTOR_VERSION, listEpisodes, projectionPending } from "../src/precedent.js";
import { type ContainerSpawn, ProcessContainers } from "../src/process-container.js";
import { FAILED_TEARDOWN_QUESTION_TITLE, openQuarantineValues, type QuarantineKind, UNCLOSED_SESSION_QUESTION_TITLE } from "../src/quarantine.js";
import { loadRegistry } from "../src/registry.js";
import { RegistryUnreadableError } from "../src/registry-unreadable.js";
import { Slot } from "../src/slot.js";
import { cancelTaskDirectly, getTask, interviewRoomPath, listBoard, listChildren, logDecision, pickupTask, poseProbe, registerResolver, registerTask, retryInterviewRoot, sessionReadCheckoutOf, sessionRealEnvironmentCheckout, type Task, taskCheckoutPath } from "../src/tasks.js";
import { acceptTeardownQuarantine, acceptUnclosedSession } from "../src/teardown.js";
import { getProviderUsage } from "../src/throttle.js";
import { RecordContainerError, TranscriptStore } from "../src/transcript-store.js";
import { commitTriage, raiseObjection, startTriage } from "../src/triage.js";
import { queueReturnHandler, RECLAIM_TIMEOUT, spawnFailureHandler, startWatchdog } from "../src/watchdog.js";
import { workbenchPath } from "../src/workbench.js";
import type { WorkerExit, WorkerExitClassification } from "../src/worker.js";
import type { WorkspaceConfig } from "../src/workspace.js";
import { announcePublishedRepo, assertRememberedRepo, withRememberedRepoCheck } from "../src/workspace.js";
import { stubBoardNode } from "./board-node-path.js";
import { declared, fixtureMemoryWrites } from "./declared.js";
import {
  answerSkillsFromDisk,
  answerSkillsList,
  areaFullAtSpawn,
  CODEX_DISK_SKILL,
  closedCodexSkillsCall,
  codexSkillsListAt,
  definitionPart,
  driveCodexPreflight,
  FakeClock,
  FakeContainerRuntime,
  FakeWorkerArea,
  fakeAppServerCall,
  healthyOpenai,
  passthroughContainers,
  recordingSpawn,
  recordPrompt,
  settlingTranscripts,
  unusedLanding,
  withHealthyUsage,
} from "./fakes.js";
import {
  api,
  bootTidepool,
  type CodexSessionOptions,
  callAsTask,
  checkoutOf,
  checkoutTaskBranch,
  codexWorker,
  codexWorkerOnBoard,
  commitWork,
  completeOnTaskBranch,
  decomposeTaskViaWorker,
  examineeRootId,
  failEventInsert,
  failTeardownMark,
  failWorkerExited,
  fireWrites,
  GIT_FIXTURE_TEST_TIMEOUT,
  git,
  HOUR,
  HUMAN_WEBUI,
  humanDecomposeTaskViaWebui,
  judgmentRepairTask,
  leaveBaseline,
  leaveReadOnlyFixture,
  makeWorkspace,
  markPickedUp,
  mcpClient,
  openTestInterviewCheckout,
  openTestInterviewRoom,
  POSED_HEAD,
  poseAccepted,
  poseThroughAudit,
  quarantineQuestion,
  questions,
  recordCheckoutAtWorkspace,
  registerWork,
  routingJudgmentRepairTask,
  runNow,
  seedZeroPaddedTree,
  sessionId,
  settleReviews,
  shimGit,
  stubHostEnvDecoys,
  type Tidepool,
  unhandledRejectionsDuring,
  WORK_COMPLETION,
  WORKER_SPAWNED,
  whenPrepared,
} from "./harness.js";
import { breakRegistry, makeRegistry, TEST_BOARD_HOME } from "./registry-fixture.js";
import { approveOurInstructions, conflictedResolver, type ResolverSides } from "./resolver-fixture.js";
import { tempDir } from "./temp-dir.js";

const CLI_VERSION = "codex-cli 0.147.0";

let t: Tidepool;
afterEach(() => t?.stop());

async function bootCodexOn(workspace: WorkspaceConfig, instructionMaintainer = false, definition = "skills: []\n---\nCodex worker.", auditorName?: string, boardCall = closedCodexSkillsCall(), entry: object = {}) {
  const registryDir = await makeRegistry({
    "agents/codex-agent.md": `---\ndescription: Codex agent\nversion: 1.2.3\nauthority: standard\nprovider: openai\n${definition}`,
    "workspaces.yaml": JSON.stringify({ [workspace.name]: { path: workspace.path, ...entry } }),
  });
  const proc = recordingSpawn();
  const codexHome = await tempDir("codex-board-home-");
  const codexHomesDir = await tempDir("codex-board-homes-");
  t = await bootTidepool({
    workspace,
    auditorName,
    agentAdmin: { list: () => [{ name: "codex-agent", provider: "openai", instructionMaintainer } as AgentView] },
    openaiUsage: healthyOpenai,
    containerRuntime: new FakeContainerRuntime(proc.spawn),
    taskExecutionCandidates: (value) => executionSettingsFor(t.db, { provider: ["openai"] }, value),
    workerAdapter: (deps) => withHealthyUsage(codexWorkerOnBoard(deps, {
      registry: { dir: registryDir, mode: "purely-local", homeId: TEST_BOARD_HOME },
      agent: "codex-agent",
      auditorName,
      workspace: workspace.name,
      workspacesDir: tmpdir(),
      mcpUrl: "http://127.0.0.1:1/mcp",
      codexHome,
      codexHomesDir,
      cliVersion: CLI_VERSION,
      executable: "/opt/tidepool/bin/codex",
      boardCall,
    }), deps.clock),
  });
  return proc;
}

it("Codex does not start in a workspace whose registry entry declares invalid tree-context fields, and the pair is held (ADR 0453 decision 5)", async () => {
  const workspace = await makeWorkspace("invalid-codex-declaration");
  const proc = await bootCodexOn(workspace, false, undefined, undefined, undefined, { tree_context: [] });
  await registerWork(t, "held by the declaration");

  await vi.waitFor(async () => expect((await questions(t)).filter((q) => q.question_quarantine_kind === "workspaceDeclaration")).toHaveLength(1));
  expect(proc.calls).toHaveLength(0);
}, GIT_FIXTURE_TEST_TIMEOUT);

it("Codex receives the resolver handoff in its user turn and enabled verbs", async () => {
  const workspace = await makeWorkspace("resolver-codex-prompt");
  commitWork(workspace.path, "conflict.txt", "original\n");
  const start = git(workspace.path, "rev-parse", "HEAD");
  commitWork(workspace.path, "conflict.txt", "protected side\n");
  const proc = await bootCodexOn(workspace);
  const now = t.clock.now();
  const root = registerTask(t.db, { type: "work", title: "root", purpose: "change the default", completion_criteria: "documented", workspace: workspace.name }, now, ...HUMAN_WEBUI);
  const target = `task/${root.id}`;
  checkoutTaskBranch(t.db, workspace, root.id, start);
  commitWork(workspace.path, "conflict.txt", "task side\n");
  git(workspace.path, "switch", "main");
  completeOnTaskBranch(t.db, root, "codex-agent", now);
  settleReviews(t.db, now);
  const resolver = registerResolver(t.db, getTask(t.db, root.id)!, { mark: { target, counterpart: "refs/heads/main" }, conflicted: ["conflict.txt"], prNumber: null }, now)!;
  appendEvent(t.db, { taskId: resolver.id, actorId: BOARD_ACTOR_ID, origin: "board", at: now, payload: {
    kind: "instruction_rework_requested",
    question_id: "rework-question",
    text: 'A human answered "rework". The board restored these paths:\n- "AGENTS.md"\n\n' +
      "These are instruction files: agents read them as instructions, and only an instruction maintainer may change them. Reach the task's goal " +
      "without changing, moving or deleting these paths; if changing one is truly needed, escalate.\n\nHuman steering.",
  } });
  await runNow(t, resolver.id);
  await vi.waitFor(() => expect(proc.calls).toHaveLength(1));

  const prompt = proc.processes[0]!.stdin.read()?.toString();
  expect(prompt).toContain("call `hand_conflict_to_human`");
  expect(prompt).toContain("if changing one is necessary to resolve the conflict, use `hand_conflict_to_human`");
  expect(prompt).toContain("Human steering.");
  expect(prompt).not.toMatch(/\bescalat\w*|\b(?:re)?decompose\b|continue_decomposition|premise breach/i);
  const client = await mcpClient(t.mcpBaseUrl, resolver.id);
  try {
    const tools = (await client.listTools()).tools;
    expect(enabledTools(proc.calls[0]!.args).sort()).toEqual(tools.map(({ name }) => name).sort());
    expect(tools.map(({ description }) => description).join("\n")).not.toMatch(/\bescalat\w*|\b(?:re)?decompose\b|continue_decomposition|premise breach/i);
  } finally {
    await client.close();
  }
}, GIT_FIXTURE_TEST_TIMEOUT);

/** 解き手(`conflictedResolver`)を Codex に拾わせ、起動した session の user turn・spawn の記録・checkout の AGENTS.md を返す(ADR 0536)。 */
async function codexResolver(sides: ResolverSides, definition?: string) {
  const workspace = await makeWorkspace("work");
  const proc = await bootCodexOn(workspace, false, definition);
  const resolver = conflictedResolver(t.db, workspace, t.clock.now(), sides);
  approveOurInstructions(t.db, workspace, resolver, Object.keys(sides.ours ?? {}));
  await runNow(t, resolver.id);
  await vi.waitFor(() => expect(proc.calls).toHaveLength(1));
  const events = (await api(t.baseUrl, "GET", `/api/tasks/${resolver.id}/events`)).json;
  return {
    userTurn: proc.processes[0]!.stdin.read()!.toString() as string,
    spawned: events.find((event: { kind: string }) => event.kind === "worker_spawned").payload,
    agentsMd: readFileSync(join(checkoutOf(t.db, resolver.id), "AGENTS.md"), "utf8"),
  };
}

const harborGuide = (tests: string) => `# Guide\n\n## Local\n\nUse gh.\n\n## Tests\n\n${tests}\n`;
const SECTIONS_WITHHELD = ".tidepool/worker-instructions.yaml";

it("conflict した AGENTS.md と skill は書く先の側の版が Codex の user turn に入り、節を落とさず、宣言が無い見出しを名指しても走り、代えた path を記録と1文に残す(ADR 0536 決定1・4・5)", async () => {
  const path = ".agents/skills/harbor-guide/SKILL.md";
  const skill = (body: string) => `---\nname: harbor-guide\n---\n${body}\n`;
  const { userTurn, spawned, agentsMd } = await codexResolver({
    base: { "AGENTS.md": harborGuide("Run base."), [path]: skill("Base rule.") },
    ours: { "AGENTS.md": harborGuide("Run ours."), [path]: skill("Our rule.") },
    theirs: { "AGENTS.md": `${harborGuide("Run theirs.")}\n## Added\n\nx\n`, [path]: skill("Their rule."), [SECTIONS_WITHHELD]: 'AGENTS.md: ["## Local", "## Added"]\n' },
  }, "skills: ['@workspace']\ninject_skills: [harbor-guide]\n---\nCodex worker.");

  expect(userTurn).toContain(`## Workspace instructions (AGENTS.md)\n\n${harborGuide("Run ours.")}\n\n--- Task ---`);
  expect(userTurn).toContain("Our rule.");
  expect(userTurn).not.toContain("<<<<<<<");
  expect(userTurn).toContain('The board gave you the text of ".agents/skills/harbor-guide", "AGENTS.md"');
  expect(spawned).toMatchObject({ write_target_instructions: [{ skill: "harbor-guide", path: ".agents/skills/harbor-guide" }, { path: "AGENTS.md" }] });
  expect(agentsMd).toContain("<<<<<<< HEAD");
}, GIT_FIXTURE_TEST_TIMEOUT);

it("Codex の user turn に代えて置くのは checkout から選んだ file の書く先の側の版で、相手側が消した AGENTS.override.md は戻さない(ADR 0536 決定1)", async () => {
  const { userTurn, spawned } = await codexResolver({
    base: { "AGENTS.override.md": "Override.\n", "AGENTS.md": "Base.\n" },
    ours: { "AGENTS.md": "Ours.\n" },
    theirs: { "AGENTS.override.md": undefined, "AGENTS.md": "Theirs.\n" },
  });

  expect(userTurn).toContain("## Workspace instructions (AGENTS.md)\n\nOurs.\n");
  expect(spawned).toMatchObject({ write_target_instructions: [{ path: "AGENTS.md" }] });
}, GIT_FIXTURE_TEST_TIMEOUT);

it.each([
  ["書く先の側が消した", { base: { "AGENTS.md": "Base.\n" }, ours: { "AGENTS.md": undefined }, theirs: { "AGENTS.md": "Theirs.\n" } }],
  ["conflict していない", { base: { "AGENTS.md": "Base.\n" }, theirs: { "AGENTS.md": "Theirs.\n" } }],
] as const)("%s AGENTS.md は checkout の版が Codex の user turn に入り、記録の欄が無い(ADR 0536 決定3・5)", async (_, sides) => {
  const { userTurn, spawned } = await codexResolver(sides);

  expect(userTurn).toContain("## Workspace instructions (AGENTS.md)\n\nTheirs.\n");
  expect(spawned).not.toHaveProperty("write_target_instructions");
}, GIT_FIXTURE_TEST_TIMEOUT);

it("delivers the Codex skill by its declared name in the user turn and records its owner", async () => {
  const workspace = await makeWorkspace("work");
  const path = ".agents/skills/different-directory/SKILL.md";
  await mkdir(join(workspace.path, ".agents/skills/different-directory"), { recursive: true });
  commitWork(workspace.path, path, "---\nname: harbor-guide\n---\nFollow the harbor chart.\n");
  const proc = await bootCodexOn(workspace, false, "skills: ['@workspace']\ninject_skills: [harbor-guide]\n---\nUse {{skill:harbor-guide}}.");
  const work = await registerWork(t, "tidy the docs", workspace.name);
  await vi.waitFor(() => expect(proc.calls).toHaveLength(1));

  const userTurn = proc.processes[0]!.stdin.read()?.toString();
  const events = (await api(t.baseUrl, "GET", `/api/tasks/${work.id}/events`)).json;
  const spawned = events.find((event: { kind: string }) => event.kind === "worker_spawned");
  const recorded = new TranscriptStore(t.dir).readPrompt(work.id, spawned.id)!;
  expect(userTurn).toContain(`## Workspace skill harbor-guide (work: ${path})\n\nFollow the harbor chart.\n`);
  expect(recorded.board).toContainEqual(expect.objectContaining({ part: "injected_skill", workspace: "work", name: "harbor-guide", path }));
  expect(recorded.board[0]).toMatchObject({ text: "Use harbor-guide." });
}, GIT_FIXTURE_TEST_TIMEOUT);

it("delivers the skill the workspace's pr_body names to a Codex landing root in its user turn (ADR 0453 決定5)", async () => {
  const workspace = await makeWorkspace("work");
  await mkdir(join(workspace.path, ".agents/skills/pr"), { recursive: true });
  commitWork(workspace.path, ".agents/skills/pr/SKILL.md", "---\nname: pr\n---\nSummary, then evidence.\n");
  const proc = await bootCodexOn(workspace, false, undefined, undefined, undefined, { repo: "/nonexistent/origin", pr_body: { skill: "pr" } });
  await registerWork(t, "tidy the docs", workspace.name);
  await vi.waitFor(() => expect(proc.calls).toHaveLength(1));

  expect(proc.processes[0]!.stdin.read()?.toString()).toContain("its skill pr (.agents/skills/pr/SKILL.md):\n\nSummary, then evidence.\n");
}, GIT_FIXTURE_TEST_TIMEOUT);

it.each([
  ["inject_skills", 'Required checkout skills are missing: "harbor-guide"'],
  ["unlock_skills", `Skills on the agent's unlock list are in no skill place of the checkout, or are ambiguous there (two different skills share the name): "harbor-guide"`],
])("routes a %s name missing on the posed head to the examinee's failure question (ADR 0448 decision 8 / ADR 0497 decision 4)", async (column, message) => {
  const workspace = await makeWorkspace("work");
  await mkdir(join(workspace.path, ".agents/skills/harbor-guide"), { recursive: true });
  commitWork(workspace.path, ".agents/skills/harbor-guide/SKILL.md", "---\nname: harbor-guide\n---\nPresent only in the real workspace.\n");
  const proc = await bootCodexOn(workspace, false, `skills: ['@workspace']\n${column}: [harbor-guide]\n---\nCodex worker.`);
  const registered = await api(t.baseUrl, "POST", "/api/tasks", {
    type: "interview", title: "interview", hypothesis: "the target writes a parser", tier: "standard", interview_targets: [SOL],
  });
  expect(registered.status).toBe(201);
  const root = registered.json;
  await vi.waitFor(() => expect(proc.calls).toHaveLength(1));
  let processIndex = 0;
  const [examinee] = await poseThroughAudit(t, root.id, {
    title: "parser probe", probe: "write a parser", completion_criteria: "parses fixtures", rubric: "tests pass",
  }, async () => {
    await vi.waitFor(() => expect(proc.calls).toHaveLength(processIndex + 1));
    proc.emitExitAt(processIndex++, 0, null);
  });

  await runNow(t, examinee!);
  const getFailure = async () => (await questions(t)).find((q) => q.parent_id === examinee);
  await vi.waitFor(async () => expect(await getFailure()).toBeDefined());
  expect(await getFailure()).toMatchObject({ question_cancel_option: "abandon", purpose: expect.stringContaining(message) });
  expect((await questions(t)).some((q) => q.question_quarantine_kind === "skillInjection")).toBe(false);
  expect(proc.calls).toHaveLength(2);
}, GIT_FIXTURE_TEST_TIMEOUT);

it("Codex の spawn は許す鍵の外の鍵を持つ skill を skills.config で閉じ、届けなかった列に載せて許可した集合から外し、許す鍵だけの skill は開けたままにする(ADR 0472 決定2・4)", async () => {
  const workspace = await makeWorkspace("work");
  for (const [name, text] of [["clean", "---\nname: clean\ndescription: Fine.\n---\nbody\n"], ["forked", "---\nname: forked\ncontext: fork\nagent: prober\n---\nbody\n"]] as const) {
    await mkdir(join(workspace.path, ".agents/skills", name), { recursive: true });
    commitWork(workspace.path, `.agents/skills/${name}/SKILL.md`, text);
  }
  const proc = await bootCodexOn(workspace, false, "skills: ['@workspace']\n---\nCodex worker.", undefined, fakeAppServerCall(answerSkillsWithHome).call);
  const work = await registerWork(t, "tidy the docs", workspace.name);
  await vi.waitFor(() => expect(proc.calls).toHaveLength(1));

  expect([...closedPaths(proc.calls[0]!.args)]).toEqual([join(realpathSync(checkoutOf(t.db, work.id)), ".agents/skills/forked/SKILL.md")]);
  const events = (await api(t.baseUrl, "GET", `/api/tasks/${work.id}/events`)).json;
  expect(events.find((event: { kind: string }) => event.kind === "worker_spawned").payload.skills).toEqual({
    workspace: ["clean", "forked"],
    host: [],
    permitted: ["clean"],
    paths: { clean: "<task checkout>/.agents/skills/clean/SKILL.md" },
    withheld: [{ name: "forked", path: ".agents/skills/forked/SKILL.md", keys: ["context", "agent"] }],
  });
}, GIT_FIXTURE_TEST_TIMEOUT);

it("Codex の user turn と prompt 記録は盤面の文の後に workspace の AGENTS.md を運ぶ(ADR 0448 決定6)", async () => {
  const workspace = await makeWorkspace("work");
  const instructions = "Use the harbor terminology.\nKeep the Japanese examples (魚).\n";
  commitWork(workspace.path, "AGENTS.md", instructions);
  const proc = await bootCodexOn(workspace);
  const work = await registerWork(t, "tidy the docs", workspace.name);
  await vi.waitFor(() => expect(proc.calls).toHaveLength(1));

  const userTurn = proc.processes[0]!.stdin.read()?.toString();
  const events = (await api(t.baseUrl, "GET", `/api/tasks/${work.id}/events`)).json;
  const spawned = events.find((event: { kind: string }) => event.kind === "worker_spawned");
  const recorded = new TranscriptStore(t.dir).readPrompt(work.id, spawned.id)!;
  const section = `\n\n## Workspace instructions (AGENTS.md)\n\n${instructions}`;
  expect(userTurn).toContain(`${section}\n\n--- Task ---\n\nFirst call get_current_task for task ${work.id}`);
  expect(userTurn?.startsWith("Codex worker.")).toBe(true);
  expect(recorded.workspaceInstructions).toBe(section);
  expect(recorded.task).toContain("tidy the docs");
  expect(recorded.task).not.toContain(instructions);
}, GIT_FIXTURE_TEST_TIMEOUT);

it("Codex の work の user turn の Workspace instructions は、workspace が宣言した節を落とした AGENTS.md である(ADR 0493 決定4)", async () => {
  const workspace = await makeWorkspace("work");
  commitWork(workspace.path, "AGENTS.md", "# Guide\n\n## Workflow\n\nRead workflow.md first.\n\n## Style\n\nUse the harbor terminology.\n");
  await mkdir(join(workspace.path, ".tidepool"), { recursive: true });
  commitWork(workspace.path, ".tidepool/worker-instructions.yaml", 'AGENTS.md: ["## Workflow"]\n');
  const proc = await bootCodexOn(workspace);
  await registerWork(t, "tidy the docs", workspace.name);
  await vi.waitFor(() => expect(proc.calls).toHaveLength(1));

  const userTurn = proc.processes[0]!.stdin.read()?.toString();
  expect(userTurn).toContain("## Workspace instructions (AGENTS.md)\n\n# Guide\n\n## Style\n\nUse the harbor terminology.\n");
  expect(userTurn).not.toContain("Read workflow.md first.");
}, GIT_FIXTURE_TEST_TIMEOUT);

it("Codex の review は置き換え後の AGENTS.md と注入する skill を user turn で受け取る(ADR 0448 決定5・6・7)", async () => {
  const workspace = await makeWorkspace("work");
  const skill = ".agents/skills/style-guide/SKILL.md";
  await mkdir(join(workspace.path, ".agents/skills/style-guide"), { recursive: true });
  commitWork(workspace.path, skill, "---\nname: style-guide\n---\nApply the published skill.\n");
  commitWork(workspace.path, "AGENTS.md", "Use the published style guide.\n");
  const proc = await bootCodexOn(workspace, true, "skills: ['@workspace']\ninject_skills: [style-guide]\n---\nCodex worker.", "codex-agent");
  const work = await registerWork(t, "update the docs", workspace.name);
  await vi.waitFor(() => expect(proc.calls).toHaveLength(1));
  commitWork(checkoutOf(t.db, work.id), "AGENTS.md", "Use the proposed style guide.\n");
  commitWork(checkoutOf(t.db, work.id), skill, "---\nname: style-guide\n---\nApply the proposed skill.\n");
  expect((await callAsTask(t, work.id, "complete_task", WORK_COMPLETION)).isError).toBeFalsy();
  proc.emitExitAt(0, 0, null);
  const tasks = (await api(t.baseUrl, "GET", "/api/tasks")).json;
  const review = tasks.find((value: Task) => value.parent_id === work.id && value.type === "review");
  await runNow(t, review.id);
  await vi.waitFor(() => expect(proc.calls).toHaveLength(2));

  const userTurn = proc.processes[1]!.stdin.read()?.toString();
  expect(userTurn).toContain("## Workspace instructions (AGENTS.md)\n\nUse the published style guide.\n");
  expect(userTurn).not.toContain("Use the proposed style guide.");
  expect(userTurn).toContain("Apply the published skill.");
  expect(userTurn).not.toContain("Apply the proposed skill.");
}, GIT_FIXTURE_TEST_TIMEOUT);

it("Codex の受験者は再実行でも出題の head の AGENTS.md から節を落とした版と注入する skill を受け取る(ADR 0493 決定5)", async () => {
  const workspace = await makeWorkspace("work");
  commitWork(workspace.path, "AGENTS.md", "Use the real workspace guide.\n");
  const proc = await bootCodexOn(workspace, false, "skills: ['@workspace']\ninject_skills: [parser-guide]\n---\nCodex worker.");
  const registered = await api(t.baseUrl, "POST", "/api/tasks", {
    type: "interview", title: "interview", hypothesis: "the target writes a parser", tier: "standard", interview_targets: [SOL],
  });
  expect(registered.status, JSON.stringify(registered.json)).toBe(201);
  const root = registered.json;
  await vi.waitFor(() => expect(proc.calls).toHaveLength(1));
  commitWork(checkoutOf(t.db, root.id), "AGENTS.md", "Use the posed parser guide.\n## Local workflow\nUse the examiner's editor.\n");
  await mkdir(join(checkoutOf(t.db, root.id), ".tidepool"), { recursive: true });
  commitWork(checkoutOf(t.db, root.id), ".tidepool/worker-instructions.yaml", 'AGENTS.md: ["## Local workflow"]\n');
  const skill = ".agents/skills/parser-guide/SKILL.md";
  await mkdir(join(checkoutOf(t.db, root.id), ".agents/skills/parser-guide"), { recursive: true });
  commitWork(checkoutOf(t.db, root.id), skill, "---\nname: parser-guide\n---\nApply the posed parser skill.\n");
  let processIndex = 0;
  const [examinee] = await poseThroughAudit(t, root.id, {
    title: "parser probe", probe: "write a parser", completion_criteria: "parses fixtures", rubric: "tests pass",
  }, async () => {
    await vi.waitFor(() => expect(proc.calls).toHaveLength(processIndex + 1));
    proc.emitExitAt(processIndex++, 0, null);
  });
  await runNow(t, examinee!);
  await vi.waitFor(() => expect(proc.calls).toHaveLength(3));
  const firstTurn = proc.processes[2]!.stdin.read()?.toString();
  expect(firstTurn).toContain("## Workspace instructions (AGENTS.md)\n\nUse the posed parser guide.\n");
  expect(firstTurn).not.toContain("Use the examiner's editor.");

  git(checkoutOf(t.db, examinee!), "update-index", "--no-skip-worktree", "AGENTS.md");
  // ADR 0498 決定2: 名指す見出しを消すと門の無い解放が取り置く —— 見出しは残して書き換える
  commitWork(checkoutOf(t.db, examinee!), "AGENTS.md", "Use the answer writer's parser guide.\n## Local workflow\nUse the answer writer's editor.\n");
  commitWork(checkoutOf(t.db, examinee!), "AGENTS.override.md", "Use the answer writer's parser guide.\n");
  commitWork(checkoutOf(t.db, examinee!), skill, "---\nname: parser-guide\n---\nApply the answer writer's parser skill.\n");
  const escalated = await callAsTask(t, examinee!, "escalate", {
    context: "which format?", questions: [{ title: "which format?", options: ["yaml", "toml"], recommendation: "yaml" }],
  });
  expect(escalated.isError, JSON.stringify(escalated)).toBeFalsy();
  proc.emitExitAt(2, 0, null);
  const question = (await questions(t)).find((value) => value.parent_id === examinee);
  expect((await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, { answers: ["yaml"] })).status).toBe(200);
  await runNow(t, examinee!);
  await vi.waitFor(() => expect(proc.calls).toHaveLength(4));

  const userTurn = proc.processes[3]!.stdin.read()?.toString();
  expect(userTurn).toContain("## Workspace instructions (AGENTS.md)\n\nUse the posed parser guide.\n");
  expect(userTurn).not.toContain("Use the examiner's editor.");
  expect(userTurn).not.toContain("Use the answer writer's parser guide.");
  expect(userTurn).not.toContain("Use the real workspace guide.");
  expect(userTurn).toContain("Apply the posed parser skill.");
  expect(userTurn).not.toContain("Apply the answer writer's parser skill.");
  const checkout = checkoutOf(t.db, examinee!);
  expect(readFileSync(join(checkout, "AGENTS.md"), "utf8")).toBe("Use the posed parser guide.\n");
  expect(git(checkout, "status", "--porcelain")).toBe("");
  git(checkout, "add", "-A");
  expect(git(checkout, "diff", "--cached", "--name-only")).toBe("");
}, GIT_FIXTURE_TEST_TIMEOUT);

it.each(["completion", "WIP"] as const)("Codex %s sees changes to tracked Claude settings (ADR 0360 決定2)", async (operation) => {
  const workspace = await makeWorkspace("work");
  await mkdir(join(workspace.path, ".claude"));
  await writeFile(join(workspace.path, ".claude", "settings.json"), "{}\n");
  await writeFile(join(workspace.path, ".claude", "settings.local.json"), "{}\n");
  git(workspace.path, "add", "-f", ".claude");
  git(workspace.path, "commit", "-m", "share both settings");
  const proc = await bootCodexOn(workspace);
  const work = task(t.db, "change tracked Claude settings");
  await t.clock.advance(HOUR);
  await vi.waitFor(() => expect(proc.calls).toHaveLength(1));
  const checkout = checkoutOf(t.db, work.id);
  await unlink(join(checkout, ".claude", "settings.json"));
  await writeFile(join(checkout, ".claude", "settings.local.json"), '{"language":"English"}\n');

  if (operation === "completion") {
    const result = await callAsTask(t, work.id, "complete_task", WORK_COMPLETION);
    expect(result).toMatchObject({
      isError: true,
      content: [{ text: expect.stringContaining("- .claude/settings.json\n- .claude/settings.local.json") }],
    });
    // ADR 0362 決定2: Codex が普通に書いた settings も、commit すれば完了の門が Harness に依らず拒む
    git(checkout, "add", "-A", "-f", "--", ".claude");
    git(checkout, "commit", "-m", "change tracked Claude settings");
    const committed = await callAsTask(t, work.id, "complete_task", WORK_COMPLETION);
    expect(committed.isError).toBe(true);
    expect(committed.content[0].text).toContain("this path is written only by a human");
    expect(committed.content[0].text.split("\n").slice(1)).toEqual(["- .claude/settings.json", "- .claude/settings.local.json"]);
  } else {
    proc.emitExit(0, null);
    await vi.waitFor(() => expect(existsSync(checkout)).toBe(false));
    // ADR 0491 決定4: 人間しか書けない path を変えた WIP は取り置きに入る
    const kept = git(workspace.path, "for-each-ref", "--format=%(objectname)", `refs/board/kept/${work.id}/`);
    expect(git(workspace.path, "diff", "--name-status", "main", kept)).toBe("D\t.claude/settings.json\nM\t.claude/settings.local.json");
  }
}, GIT_FIXTURE_TEST_TIMEOUT);

it("保守役でない Codex の worker が違反した skill を書いた完了は、指示の承認 question より前に拒み、許す鍵だけに直せばその question になる(ADR 0472 決定5)", async () => {
  const workspace = await makeWorkspace("work");
  const proc = await bootCodexOn(workspace);
  const work = task(t.db, "write a skill");
  await t.clock.advance(HOUR);
  await vi.waitFor(() => expect(proc.calls).toHaveLength(1));
  const checkout = checkoutOf(t.db, work.id);
  const stops = async () => (await questions(t)).filter((q: any) => q.parent_id === work.id).map((q: any) => q.question_items[0].title);
  await mkdir(join(checkout, ".agents/skills/filing"), { recursive: true });
  commitWork(checkout, ".agents/skills/filing/SKILL.md", "---\nname: filing\nhooks: {}\n---\nFile it.\n");

  const refused = await callAsTask(t, work.id, "complete_task", WORK_COMPLETION);

  expect(refused).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('- .agents/skills/filing/SKILL.md: "hooks"') }] });
  expect(await stops()).toEqual([]);

  commitWork(checkout, ".agents/skills/filing/SKILL.md", "---\nname: filing\n---\nFile it.\n");
  expect((await callAsTask(t, work.id, "complete_task", WORK_COMPLETION)).isError ?? false).toBe(false);
  expect(await stops()).toEqual(["instruction files changed: write a skill"]);
}, GIT_FIXTURE_TEST_TIMEOUT);

function task(db: ReturnType<typeof openDb>, title = "codex-task") {
  return registerTask(db, {
    type: "work",
    assignee: "codex-agent",
    workspace: "work",
    title,
    purpose: "keep the board correct",
    completion_criteria: "the focused tests pass",
  }, new Date("2026-08-24T00:00:00.000Z"), ...HUMAN_WEBUI);
}

function reviewTask(db: ReturnType<typeof openDb>) {
  return registerTask(db, {
    type: "review",
    assignee: "codex-agent",
    workspace: "work",
    title: "codex-review",
    purpose: "read the diff",
    completion_criteria: "findings are filed",
  }, new Date("2026-08-24T00:00:00.000Z"), ...HUMAN_WEBUI);
}

/** 空の commit を1つ足し、main を生まれた状態にする。 */
const commitIn = (dir: string) => git(dir, "-c", "user.name=t", "-c", "user.email=t@e", "commit", "--quiet", "--allow-empty", "-m", "a commit");

/** 名前の場所と別の task の checkout —— disk に skill を持つ。 */
async function taskCheckoutWithSkill() {
  const dir = await realpath(await tempDir("tidepool-codex-task-checkout-"));
  git(dir, "init", "--quiet", "-b", "main");
  await commitSkill(dir);
  return dir;
}

/** `dir` の今の branch に skill を commit する。 */
async function commitSkill(dir: string) {
  await mkdir(join(dir, dirname(CODEX_DISK_SKILL)), { recursive: true });
  await writeFile(join(dir, CODEX_DISK_SKILL), "a tracked skill\n");
  git(dir, "add", "-A");
  commitIn(dir);
}

/** meta-review task —— enabled_tools と盤面の tool 一覧は meta-review の主題でだけ形が変わる(ADR 0122 決定2)。 */
function metaReviewTask(db: ReturnType<typeof openDb>, subject: "memory" | "routing" = "memory") {
  return registerTask(db, {
    type: "review",
    assignee: "codex-agent",
    title: `${subject} meta-review`,
    purpose: `keep the ${subject} correct`,
    completion_criteria: "it is reviewed",
    meta_review_subject: subject,
  }, new Date("2026-08-24T00:00:00.000Z"), ...HUMAN_WEBUI);
}

/** Interview の root(openai の対象1つ)と、出題で立った pin の子 —— verb の差し替えと doctrine はこの2つでだけ形が変わる(ADR 0245 / ADR 0253)。 */
const SOL = { provider: "openai", model: "gpt-6.2-sol", effort: "high" };
function interviewRoot(db: ReturnType<typeof openDb>) {
  const root = registerTask(db, {
    type: "interview",
    assignee: "codex-agent",
    title: "interview",
    hypothesis: "the target writes the parser",
    tier: "standard",
    interview_targets: [SOL],
  }, new Date("2026-08-24T00:00:00.000Z"), ...HUMAN_WEBUI);
  // root は面接室で走る(ADR 0273 決定1)—— pickup の代わりに開く
  openTestInterviewRoom(db, root);
  return root;
}
function pinnedChild(db: ReturnType<typeof openDb>) {
  const probe = { title: "probe", probe: "run the probe", completion_criteria: "the probe's deliverable", rubric: "it runs" };
  const root = interviewRoot(db);
  const head = git(interviewRoomPath(db, root.id)!, "rev-parse", "HEAD");
  const child = poseAccepted(db, root, probe, "auditor", new Date("2026-08-24T00:00:00.000Z"), "worker", head)[0]!;
  // 受験者は自分の checkout で走る(ADR 0276 決定1)—— pickup の代わりに開く
  openTestInterviewCheckout(db, child);
  return child;
}
const posedInterviewRoot = (db: ReturnType<typeof openDb>) => getTask(db, examineeRootId(db, pinnedChild(db).id))!;

/** 記憶の書き込みの行への異議の修理 task(memory_repair)—— 記憶の修理 verb はこの type にだけ足される(ADR 0252 決定4 / ADR 0272 決定3)。 */
function writeRepairTask(db: ReturnType<typeof openDb>) {
  const at = new Date("2026-08-24T00:00:00.000Z");
  const objected = task(db, "wrote a note");
  markPickedUp(db, objected.id, at, "codex-agent");
  const author = { activity: "worker_verb" as const, name: "codex-agent" };
  const { event_id } = recordKnowledge(db, fixtureMemoryWrites(declared), { scope: "work", path: "build", title: "t", text: "x.", source: { commit: "0a46a46" }, author }, "worker", at, objected.id);
  raiseObjection(db, event_id, "undo it", at);
  commitTriage(db, at);
  // 束ねが立てた memory_repair(assignee は異議された task の列 codex-agent を写す)
  return listChildren(db, objected.id).find((child) => child.type === "memory_repair")!;
}

/** routing meta-review の判断の行への異議の修理 task(routing_repair、ADR 0279 決定4)。束ねは後続の ticket なので、束ねと同じ人間の名義で立てる。 */
function routingRepairTask(db: ReturnType<typeof openDb>) {
  const at = new Date("2026-08-24T00:00:00.000Z");
  const objected = task(db, "judged the routing table");
  return registerTask(db, { type: "routing_repair", assignee: "codex-agent", title: "routing repair", purpose: "p", completion_criteria: "c", parent_id: objected.id }, at, ...HUMAN_WEBUI);
}

/** 祖先の cancel の下の RCA(self)—— 成果が捨てられた task は分解の verb を伏せる(ADR 0271 決定2)。 */
function discardedRca(db: ReturnType<typeof openDb>) {
  const at = new Date("2026-08-24T00:00:00.000Z");
  const root = task(db, "discarded root");
  const [child] = decomposeTaskViaWorker(db, root, { reason: "split", children: [{ title: "c", purpose: "p", completion_criteria: "c" }] }, "codex-agent", at);
  const entry = logDecision(db, child!, "codex-agent's call", "codex-agent", at, "worker");
  completeOnTaskBranch(db, child!, "codex-agent", at);
  startTriage(db, at);
  raiseObjection(db, entry, "redo it", at);
  commitTriage(db, at);
  cancelTaskDirectly(db, getTask(db, root.id)!, null, at, {}, "webui");
  return listChildren(db, child!.id).find((c) => c.title.startsWith("rca (self)"))!;
}

/** 異議の commit が立てた RCA(self は異議された行の書き手 codex-agent、auditor は Auditor の pointer)—— complete_task の代わりに
 *  complete_rca を持つ(ADR 0278 決定1)。異議された task が meta-review なら行の主題を持つ RCA(ADR 0283 追記1)。 */
function rca(kind: "self" | "auditor", objectedTask: (db: ReturnType<typeof openDb>) => Task = (db) => task(db, `objected for ${kind}`)) {
  return (db: ReturnType<typeof openDb>) => {
    const at = new Date("2026-08-24T00:00:00.000Z");
    const objected = objectedTask(db);
    const entry = logDecision(db, objected, "codex-agent's call", "codex-agent", at, "worker");
    startTriage(db, at);
    raiseObjection(db, entry, "redo it", at);
    commitTriage(db, at);
    return listChildren(db, objected.id).find((c) => c.title.startsWith(`rca (${kind})`))!;
  };
}

/** 完了時に盤面が立てた統合レビュー(review_by で codex-agent が担う)—— complete_task の代わりに complete_integration_review を持つ(ADR 0278 決定1)。 */
function integrationReview(db: ReturnType<typeof openDb>) {
  const work = registerTask(db, { type: "work", assignee: "codex-agent", workspace: "work", title: "reviewed", purpose: "p", completion_criteria: "c", review_by: ["codex-agent"] }, new Date("2026-08-24T00:00:00.000Z"), ...HUMAN_WEBUI);
  completeOnTaskBranch(db, work, "codex-agent", new Date("2026-08-24T00:00:00.000Z"));
  return listChildren(db, work.id).find((child) => child.type === "review")!;
}

/** `-c <prefix>…` の引数をそのまま返す。 */
const configEntry = (args: string[], prefix: string) => args.find((arg, i) => args[i - 1] === "-c" && arg.startsWith(prefix))!;

/** `-c <prefix><値>` を読む。値は toml() = JSON.stringify なので JSON.parse で戻す。 */
function configValue<T>(args: string[], prefix: string): T {
  return JSON.parse(configEntry(args, prefix).slice(prefix.length)) as T;
}

/** `-c permissions.<name>.filesystem=` の値(TOML の inline table のまま)。 */
const filesystem = (args: string[], name: string) => configEntry(args, `permissions.${name}.filesystem=`);

/** profile `name` の書ける root —— filesystem の `"write"` の行と workspace_roots の root。 */
const writableRoots = (args: string[], name: string) =>
  [...filesystem(args, name).matchAll(/"([^"]+)"="write"/g), ...configEntry(args, `permissions.${name}.workspace_roots=`).matchAll(/"([^"]+)"=true/g)].map((match) => match[1]!);

/** `-c skills.config=` の引数(ADR 0259 決定2)。 */
const skills = (args: readonly string[]) => configEntry([...args], "skills.config=");

/** `skills.config` で閉じた path。 */
const closedPaths = (args: readonly string[]) =>
  new Set([...skills(args).matchAll(/path=("(?:[^"\\]|\\.)*")/g)].map((match) => JSON.parse(match[1]!) as string));

/** 閉じた設定を正直に当てる app-server: 列挙には実物の応答を返し、観測ではそのうち閉じられなかった skill を有効と答える。 */
function honestSkillsList(args: readonly string[], cwds: readonly string[]) {
  const listed = codexSkillsListAt(cwds) as { data: Array<{ skills: Array<{ path: string; enabled: boolean }> }> };
  if (!args.includes("--strict-config")) return listed;
  const closed = closedPaths(args);
  for (const skill of listed.data.flatMap((entry) => entry.skills)) skill.enabled = !closed.has(skill.path);
  return listed;
}

/** disk を読む Codex の代役: cwd の `.agents/skills/*` を `repo`、口に渡した `$HOME/.agents/skills/*` を `user` で(dir 名を名前に)返し、
 *  観測では閉じた path を無効と答える。 */
function answerSkillsWithHome(args: readonly string[], cwds: readonly string[], env: NodeJS.ProcessEnv) {
  const closed = args.includes("--strict-config") ? closedPaths(args) : new Set<string>();
  const at = (root: string, scope: string) =>
    existsSync(root) ? readdirSync(root).map((name) => ({ name, path: join(root, name, "SKILL.md"), scope, enabled: !closed.has(join(root, name, "SKILL.md")) })) : [];
  return { data: cwds.map((cwd) => ({ cwd, skills: [...at(join(cwd, ".agents/skills"), "repo"), ...at(join(env.HOME!, ".agents/skills"), "user")], errors: [] })) };
}

const HOME_SKILL = "/board/fixture/home/.agents/skills/home-skill/SKILL.md";
const SKILL_CREATOR = "/board/fixture/codex-home/skills/.system/skill-creator/SKILL.md";

/** 実体を checkout に置いた2つの skill・同梱1つ・user 1つを返す app-server(ADR 0337 決定2)。観測では閉じた path を無効と、
 *  閉じなかった path を `enabled(path)` で答える(既定は有効)。 */
function allowlistSkillsList(enabled: (path: string) => boolean = () => true) {
  return (args: readonly string[], cwds: readonly string[]) => {
    const [cwd] = cwds as [string];
    const closed = args.includes("--strict-config") ? closedPaths(args) : null;
    const skills = [
      { name: "ws-skill", path: join(cwd, ".agents/skills/ws-skill/SKILL.md"), scope: "repo" },
      { name: "other", path: join(cwd, ".agents/skills/other/SKILL.md"), scope: "repo" },
      { name: "skill-creator", path: SKILL_CREATOR, scope: "system" },
      { name: "home-skill", path: HOME_SKILL, scope: "user" },
    ].map((skill) => ({ ...skill, enabled: closed === null || (!closed.has(skill.path) && enabled(skill.path)) }));
    return { data: [{ cwd, skills, errors: [] }] };
  };
}

/** `skills` の allowlist を持つ codex-agent と、checkout に SKILL.md の実体を置いた workspace。 */
async function allowlistFixture(allowlist: string[], enabled?: (path: string) => boolean) {
  const f = await fixture(undefined, undefined, undefined, undefined, {
    appServer: allowlistSkillsList(enabled),
    registryFiles: {
      "agents/codex-agent.md": `---\ndescription: Codex agent\nversion: 1.2.3\nauthority: standard\nprovider: openai\nskills: ${JSON.stringify(allowlist)}\n---\nYou are the Codex worker.`,
    },
  });
  for (const name of ["ws-skill", "other"]) {
    await mkdir(join(f.workspace, ".agents/skills", name), { recursive: true });
    await writeFile(join(f.workspace, ".agents/skills", name, "SKILL.md"), `---\nname: ${name}\n---\n`);
  }
  return f;
}

const spawnedSkills = (f: { db: ReturnType<typeof openDb> }) =>
  (listEventsOfKinds(f.db, ["worker_spawned"])[0]!.payload as { skills: unknown }).skills;

/** The short empty override closes ambient developer instructions (ADR 0326). */
const developerInstructions = (args: string[]) => configValue<string>(args, "developer_instructions=");
const boardByArgs = new WeakMap<string[], string>();
const boardText = (args: string[]) => boardByArgs.get(args)!;

/** spawn が `-c mcp_servers.tidepool.enabled_tools=` で Codex に宣言した verb 列。 */
const enabledTools = (args: string[]) => configValue<string[]>(args, "mcp_servers.tidepool.enabled_tools=");
/** spawn が `-c mcp_servers.tidepool.tools.<verb>.output_token_limit=10000` で直接呼びの応答の上限を渡した verb 列(ADR 0467 決定3)。 */
const cappedTools = (args: string[]) =>
  args.flatMap((arg, index) => (args[index - 1] === "-c" ? [arg.match(/^mcp_servers\.tidepool\.tools\.([^.]+)\.output_token_limit=10000$/)?.[1]].filter((verb) => verb !== undefined) : []));
async function fixture(
  onSpawnFailed?: (taskId: string, sessionId: number, failure: { error_code: string | null; message: string }) => void,
  allowedDomains = "\n  allowed_domains:\n    - api.github.com",
  onWorkerExited?: CodexSessionOptions["onWorkerExited"],
  spawn?: ContainerSpawn,
  {
    registryFiles = {},
    linkWorkspace = false,
    appServer = honestSkillsList,
    usageProbe,
    containers,
    auditorName,
    onPickupStopped,
    onRecordContainerFailed,
    boardState,
    board,
    exitBoard,
    taskCheckout,
    taskDiff,
    repo,
    githubIdentity,
    proxiedEndpoints,
  }: {
    /** 代理 MCP の上流(ADR 0327 決定4)。 */
    proxiedEndpoints?: CodexSessionOptions["proxiedEndpoints"];
    /** 盤面に GitHub 身元があるか(ADR 0450 決定2)。 */
    githubIdentity?: boolean;
    /** registry が `work` に宣言する repo。workspace の記憶は宣言の repo の記録で効く(ADR 0435 決定1)ので、記憶の注入を見るテストが渡す。 */
    repo?: string;
    /** 名前の場所と別の task の checkout。無ければ task の checkout は名前の場所に重なる。 */
    taskCheckout?: string;
    /** `taskCheckout` を開いた event が記録する、差分を読む task(ADR 0457 決定3)。 */
    taskDiff?: TaskDiffRecord;
    /** 盤面の本物の一撃をそのまま繋ぐ(spawn_failed の書き込みを一撃に渡す形)。無ければ `onSpawnFailed` は書き込みの後に呼ぶ観測。 */
    board?: CodexSessionOptions["onSpawnFailed"];
    /** 本物の watchdog の exit の一撃をそのまま繋ぐ(束の書く step は watchdog が撃つ)。無ければ `onWorkerExited` は step を撃ってから呼ぶ観測。 */
    exitBoard?: CodexSessionOptions["onWorkerExited"];
    auditorName?: string;
    registryFiles?: Record<string, string>;
    linkWorkspace?: boolean;
    appServer?: Parameters<typeof fakeAppServerCall>[0];
    usageProbe?: CodexAppServerProbe;
    containers?: ProcessContainers;
    onPickupStopped?: CodexSessionOptions["onPickupStopped"];
    onRecordContainerFailed?: CodexSessionOptions["onRecordContainerFailed"];
    boardState?: (workspace: string) => CodexSessionOptions["boardState"];
  } = {},
) {
  // 実体のパスで持つ —— spawn は登録 path を realpath する(issue #864)ので、macOS の tmpdir の /var でも assert がそのまま読める
  const workspace = await realpath(await tempDir("tidepool-codex-workspace-"));
  execFileSync("git", ["init", "-b", "main"], { cwd: workspace });
  const registeredWorkspace = linkWorkspace ? join(await tempDir("tidepool-codex-link-"), "work") : workspace;
  if (linkWorkspace) await symlink(workspace, registeredWorkspace);
  const registry = await makeRegistry({
    "agents/codex-agent.md": `---
description: Codex agent
version: 1.2.3
authority: standard
provider: openai
skills: []
---
You are the Codex worker.`,
    "workspaces.yaml": `work:
  path: ${registeredWorkspace}${repo === undefined ? "" : `\n  repo: ${repo}`}${allowedDomains}
`,
    ...registryFiles,
  });
  const db = openDb(":memory:");
  const process = recordingSpawn();
  const codexHome = await tempDir("tidepool-codex-home-");
  // ADR 0512 決定1: spawn ごとの HOME の置き場(盤面の家の中)。まだ無い dir —— worker が作る
  const codexHomesDir = join(await tempDir("tidepool-board-home-"), "codex-homes");
  const logDir = await tempDir("tidepool-codex-logs-");
  // 下で積む exit の後片付けより後に走り、`tempDir` が dir を消すより先に投影の決着を待つ(#3414)
  const transcripts = settlingTranscripts(db, logDir);
  // 多くの test が exit を撃たないまま終わる —— #705 の後始末は exit / spawn-error 経路
  // 止まりなので、それらは task の一時ディレクトリを区画に残す(issue #1001)。
  onTestFinished(() => process.emitExit(0, null));
  const appServerCall = fakeAppServerCall(appServer);
  const clock = new FakeClock();
  // 組の停止は作業台をこの基点に開く(ADR 0373 決定9)—— 共有の tmpdir に残さない
  const workspacesDir = await tempDir("tidepool-codex-workbenches-");
  const workerContainers = containers ?? passthroughContainers(spawn ?? process.spawn);
  const worker = codexWorker({
    db,
    clock,
    githubIdentity,
    proxiedEndpoints,
    registry: { dir: registry, mode: "purely-local", homeId: TEST_BOARD_HOME },
    agent: "codex-agent",
    workspace: "work",
    workspacesDir,
    mcpUrl: "http://127.0.0.1:4590/mcp",
    transcripts,
    codexHome,
    codexHomesDir,
    cliVersion: CLI_VERSION,
    executable: "/opt/tidepool/bin/codex",
    containers: workerContainers,
    boardCall: appServerCall.call,
    onSpawnFailed:
      board ??
      (onSpawnFailed &&
        ((taskId, _sessionId, failure, record) => {
          record();
          onSpawnFailed(taskId, _sessionId, failure);
        })),
    onWorkerExited:
      exitBoard ??
      (onWorkerExited &&
        ((taskId, exit, facts) => {
          fireWrites(facts);
          onWorkerExited(taskId, exit, facts);
        })),
    usageProbe,
    auditorName,
    onPickupStopped,
    onRecordContainerFailed,
    boardState: boardState?.(workspace),
  });
  // scheduler が pickup の瞬間に選ぶ実行設定(除外なし)を渡す
  const agent = loadRegistry(registry, "purely-local").agents["codex-agent"]!;
  const start = (value: Task, query?: InjectionQuery) => {
    if (taskCheckout) {
      appendEvent(db, { taskId: value.id, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "task_checkout_opened", path: taskCheckout, ...(taskDiff && { task_diff: taskDiff }) }, at: new Date(0) });
    }
    else recordCheckoutAtWorkspace(db, value, { dir: registry, mode: "purely-local" }, "work", tmpdir());
    const started = worker.start(value, sessionId(db, value.id), executionSettingsFor(db, agent, value)[0]!, query);
    return started?.then(() => {
      const spawned = listEvents(db, value.id).filter((e) => e.kind === "worker_spawned").at(-1);
      const call = process.calls.at(-1);
      if (spawned && call) {
        const record = new TranscriptStore(logDir).readPrompt(value.id, spawned.id);
        if (record) boardByArgs.set(call.args, record.board.map((part) => part.text).join(""));
      }
    });
  };
  return { db, worker, start, process, clock, codexHome, codexHomesDir, workspace, workspacesDir, registeredWorkspace, logDir, transcripts, registry, containers: workerContainers, appServer: appServerCall.calls, boardCall: appServerCall.call };
}

describe("CodexWorker (ADR 0098)", () => {
  it("task の checkout が差分を読む task を持てば、Codex の spawn の文面に差分の始点の1文が載る(ADR 0457 決定4)", async () => {
    const taskDiff = { task: "t-read", start: "s" };
    const f = await fixture(undefined, undefined, undefined, undefined, { taskCheckout: await taskCheckoutWithSkill(), taskDiff });

    await f.start(task(f.db));

    expect(boardText(f.process.calls[0]!.args)).toContain("\n\nIn your checkout, the changes of task t-read run from the ref refs/board/diff-start to HEAD: `git diff refs/board/diff-start...HEAD` shows them.");
  });

  it("Codex は root の AGENTS.override.md があれば AGENTS.md に優先する(#4058)", async () => {
    const f = await fixture();
    await writeFile(join(f.workspace, "AGENTS.md"), "Public instructions.\n");
    await writeFile(join(f.workspace, "AGENTS.override.md"), "Workspace override instructions.\n");

    await f.start(task(f.db));

    const userTurn = f.process.processes[0]!.stdin.read()?.toString();
    expect(userTurn).toContain("## Workspace instructions (AGENTS.override.md)\n\nWorkspace override instructions.\n");
    expect(userTurn).not.toContain("Public instructions.");
  });

  it("Codex の指示の注入は AGENTS.override.md の checkout 外を指す symlink を辿らない(#4058)", async () => {
    const f = await fixture();
    const outside = join(await tempDir("outside-workspace-"), "instructions.txt");
    await writeFile(outside, "Outside instructions.\n");
    await writeFile(join(f.workspace, "AGENTS.md"), "Workspace instructions.\n");
    await symlink(outside, join(f.workspace, "AGENTS.override.md"));

    await f.start(task(f.db));

    const userTurn = f.process.processes[0]!.stdin.read()?.toString();
    expect(userTurn).toContain("## Workspace instructions (AGENTS.md)\n\nWorkspace instructions.\n");
    expect(userTurn).not.toContain("Outside instructions.");
  });

  // Codex には指示の file の Edit を deny しない(ADR 0448 決定2)ので、新しく作った指示の file は worker の git add -A に載る
  it("Codex の spawn は task の checkout の info/exclude を変えない", async () => {
    const f = await fixture();
    const exclude = join(f.workspace, ".git", "info", "exclude");
    writeFileSync(exclude, "# sandbox stubs\n/.bashrc\n");

    await f.start(task(f.db));

    expect(f.process.calls).toHaveLength(1);
    expect(readFileSync(exclude, "utf8")).toBe("# sandbox stubs\n/.bashrc\n");
  });

  it("registry が読めないと、start() は RegistryUnreadableError を投げて registryUnreadable を1枚立てる(ADR 0403 決定5)", async () => {
    const f = await fixture();
    const value = task(f.db);
    const setting = executionSettingsFor(f.db, loadRegistry(f.registry, "purely-local").agents["codex-agent"]!, value)[0]!;
    breakRegistry(f.registry);

    expect(() => f.worker.start(value, sessionId(f.db, value.id), setting)).toThrow(RegistryUnreadableError);
    expect(openQuarantineValues(f.db, "registryUnreadable")).toEqual([null]);
  });

  it.each([
    { type: "item.started", item: { type: "command_execution", command: "ls" } },
    { type: "item.updated", item: { type: "agent_message", text: "working" } },
    { type: "item.completed", item: { type: "reasoning", text: "considering" } },
    { type: "turn.completed" },
  ])("モデルの応答($type $item.type)を観測した exit は資源を止め、ターンが走った束で通知する(ADR 0331 決定2 / ADR 0338 決定1)", async (event) => {
    const onWorkerExited = vi.fn();
    const f = await fixture(undefined, undefined, onWorkerExited);
    const value = task(f.db);
    await f.start(value);
    f.process.processes[0]!.stdout.write(`${JSON.stringify(event)}\n`);
    f.process.processes[0]!.stderr.write("Failed to initialize session: required MCP servers failed to initialize: tidepool: failed");
    f.process.emitExit(1, null);

    expect(openQuarantineValues(f.db, "workerMcpReachability")).toEqual(["codex"]);
    expect(onWorkerExited).toHaveBeenCalledOnce();
    expect(onWorkerExited.mock.calls[0]?.[2]).toMatchObject({ turnRan: true, stop: { registered: { quarantine: "workerMcpReachability" } } });
  });

  it.each([
    "handshaking with MCP server failed: error sending request for url (http://127.0.0.1:1/mcp), when send initialize request",
    "Mcp error: -32601: Method not found (code -32603)",
    "handshaking with MCP server failed: JSON-RPC error: -32000: unknown probe id (code -32603)",
  ])("required tidepool MCP の実測した起動時 exit(%s)は資源を止め、exit の束の停止に登録済みの到達性の停止を乗せる(ADR 0331 / ADR 0338 決定1)", async (cause) => {
    const onWorkerExited = vi.fn();
    const f = await fixture(undefined, undefined, onWorkerExited);
    const value = task(f.db);
    await f.start(value);
    const spawned = listEvents(f.db, value.id).find((event) => event.kind === "worker_spawned")!;
    const signature = `Error: thread/start: Failed to initialize session: required MCP servers failed to initialize: tidepool: ${cause}`;

    f.process.processes[0]!.stderr.write(signature);
    f.process.emitExit(1, null);

    expect(openQuarantineValues(f.db, "workerMcpReachability")).toEqual(["codex"]);
    expect(onWorkerExited.mock.calls).toEqual([[value.id, expect.objectContaining({ exit_code: 1, stderr_tail: signature }), {
      sessionId: sessionId(f.db, value.id),
      workerSpawnedEventId: spawned.id,
      turnRan: false,
      stop: { registered: {
        kind: "session_stopped_by_resource", quarantine: "workerMcpReachability", value: "codex",
        reason: expect.stringContaining(signature), worker_spawned_event_id: spawned.id,
      } },
      classification: { capInterrupted: false },
      writes: expect.any(Array),
    }]]);
  });

  it.each([
    [1, "config rejected"],
    [1, "Failed to initialize session: required MCP servers failed to initialize: other: tidepool: unavailable"],
    [1, "Failed to initialize session: required MCP servers failed to initialize: tidepool-proxy: unavailable"],
    [1, "required MCP servers failed to initialize: tidepool: unavailable"],
    [0, "Failed to initialize session: required MCP servers failed to initialize: tidepool: unavailable"],
  ])("署名の条件を満たさない exit(%s, %s)は到達性を止めず通常の exit として通知する", async (code, stderr) => {
    const onWorkerExited = vi.fn();
    const f = await fixture(undefined, undefined, onWorkerExited);
    const value = task(f.db);
    await f.start(value);
    f.process.processes[0]!.stderr.write(stderr);
    f.process.emitExit(code, null);

    expect(openQuarantineValues(f.db, "workerMcpReachability")).toEqual([]);
    expect(onWorkerExited.mock.calls[0]?.[2]).not.toHaveProperty("stop");
    expect(onWorkerExited.mock.calls[0]?.[1]).toMatchObject({ exit_code: code, stderr_tail: stderr });
  });

  it("thread / turn の開始や CLI のエラーだけではモデルのターンを観測したことにならない", async () => {
    const onWorkerExited = vi.fn();
    const f = await fixture(undefined, undefined, onWorkerExited);
    const value = task(f.db);
    await f.start(value);
    f.process.processes[0]!.stdout.write([
      "not json",
      ...[
        { type: "thread.started" }, { type: "turn.started" },
        { type: "error", message: "request failed" },
        { type: "item.completed", item: { type: "error", message: "request failed" } },
        { type: "turn.failed", error: { message: "request failed" } },
      ].map((event) => JSON.stringify(event)),
    ].join("\n"));
    f.process.processes[0]!.stderr.write("Failed to initialize session: required MCP servers failed to initialize: tidepool: failed");
    f.process.emitExit(1, null);

    expect(onWorkerExited).toHaveBeenCalledOnce();
    expect(onWorkerExited.mock.calls[0]?.[2]).toMatchObject({ turnRan: false, stop: { registered: { quarantine: "workerMcpReachability" } } });
  });

  it("spawns the pinned Codex route with isolated auth home and closed worker surfaces", async () => {
    stubBoardNode("/board/it's node/bin/node");
    const f = await fixture();
    const value = task(f.db);
    await f.start(value);

    const call = f.process.calls[0]!;
    expect(call.command).toBe("/opt/tidepool/bin/codex");
    expect(call.cwd).toBe(f.workspace);
    expect(call.env.CODEX_HOME).toBe(f.codexHome);
    expect(call.args).toEqual(expect.arrayContaining([
      "--ask-for-approval", "never", "exec", "--json", "--ephemeral", "--ignore-user-config",
      "--ignore-rules", "--strict-config", "--dangerously-bypass-hook-trust",
      "-C", f.workspace, "-m", "gpt-6.1-terra",
    ]));
    const config = call.args.filter((_, index) => call.args[index - 1] === "-c").join("\n");
    // 前提の破綻と自タスク外の発見の2文(ADR 0121 / issue #631)
    expect(boardText(call.args)).toContain("When the premise of the decomposition decision your task rests on turns out to be false, declare a premise breach rather than working around it or escalating it.");
    expect(boardText(call.args)).toContain("A finding outside your task's scope is not your task: record the decision not to act on it with `log_decision`, and never decompose it into a child.");
    expect(config).toContain('model_reasoning_effort="medium"');
    expect(config).toContain('default_permissions="tidepool-work"');
    expect(config).toContain('\":root\"=\"deny\"');
    expect(config).toContain('\":slash_tmp\"=\"deny\"');
    expect(config).toContain("permissions.tidepool-work.workspace_roots=");
    // workspace の allowed_domains が network の許可に載る(ADR 0072 決定1 / issue #763)
    expect(config).toContain('\"api.github.com\"=\"allow\"');
    // 既定拒否(ADR 0135 決定1): snapshot が "false" の名前は全部 `-c` に載る(code_mode は欄を運ぶ table で閉じる、ADR 0467 決定3)
    const closed = Object.entries(CODEX_FEATURE_SNAPSHOT).filter(([, state]) => state === "false");
    const closes = (name: string) => config.includes(name === "code_mode" ? "features.code_mode={enabled=false," : `features.${name}=false`);
    expect(closed.filter(([name]) => !closes(name)).map(([name]) => name)).toEqual([]);
    expect(config).toContain('forced_login_method="chatgpt"');
    expect(config).toContain("project_doc_max_bytes=0");
    expect(config).toContain('web_search="disabled"');
    // ADR 0098 決定3: rust-v0.174.0 の exec は root の `--ask-for-approval never` を写さず既定(on-request)で走る(#4036 の実測)
    expect(config).toContain('approval_policy="never"');
    expect(config).toContain("mcp_servers.tidepool.enabled_tools=");
    // ADR 0467 決定3: 面に出す verb ごとに直接呼びの応答の上限
    expect(cappedTools(call.args)).toEqual(enabledTools(call.args));
    expect(config).toContain("get_current_task");
    expect(config).toContain("mcp_servers.tidepool.required=true");
    expect(config).toContain('mcp_servers.tidepool.default_tools_approval_mode="approve"');
    expect(config).toContain("agents.max_concurrent_threads_per_session=3");
    // snapshot が "true" の名前を盤面は書かない —— 開ける名前は書けば版の宣言になり(ADR 0134 決定2)、
    // `=false` が届かない名前は書いても届かない(ADR 0135 決定4)。例外の2つだけ別経路で明示している:
    // network_proxy は closedSurfaceConfig()、hooks は hookConfig()。
    expect(config).toContain("features.network_proxy=true");
    const unwritten = Object.entries(CODEX_FEATURE_SNAPSHOT)
      .filter(([name, state]) => state === "true" && name !== "network_proxy" && name !== "hooks");
    expect(unwritten.filter(([name]) => config.includes(`features.${name}=`)).map(([name]) => name)).toEqual([]);
    // 中身は skills/list の列挙から —— 下の ADR 0259 決定2 のテストが固定する
    expect(config).toContain("skills.config=");
    expect(config).toContain("?task=" + value.id);
    expect(config).toContain("features.hooks=true");
    // 盤面 verb の門(ADR 0130 決定1)・子の操作の台帳の hook(ADR 0452 決定3)・Hook の台帳の hook(ADR 0469 決定1)は event ごとに1つの値に
    // 並ぶ —— 同じ key の `-c` は後のものが前のものを置き換える。台帳は session ごとで、hook のコマンドの引数で渡る。Hook の台帳は記録の dir の
    // transcript の隣で、子の操作の台帳(Codex home)と別のファイル(ADR 0469 決定2)
    const spawnedId = listEvents(f.db, value.id).find((event) => event.kind === "worker_spawned")!.id;
    // ADR 0520 決定2: どの hook も盤面の node を引用した絶対 path で起こす
    const hook = (script: string) => `'/board/it'\\''s node/bin/node' '${join(f.codexHome, "tidepool-hooks", script)}'`;
    const ledgerHook = (ledger: string) => `${hook("ledger.mjs")} '${ledger}'`;
    const record = ledgerHook(join(f.codexHome, "tidepool-ledgers", `${value.id}.${sessionId(f.db, value.id)}.jsonl`));
    const hookLedger = ledgerHook(join(f.logDir, `${value.id}.${spawnedId}.hooks.jsonl`));
    const declared = (matcher: string | null, command = record) => `{${matcher === null ? "" : `matcher="${matcher}",`}hooks=[{type="command",command=${JSON.stringify(command)}}]}`;
    const configs = call.args.filter((_, index) => call.args[index - 1] === "-c");
    // 上限(ADR 0477 決定3)は下のテストが固定する
    expect(configs.filter((entry) => entry.startsWith("hooks.")).map((entry) => entry.replace(/(\.jsonl') '\d+'/g, "$1"))).toEqual([
      `hooks.PreToolUse=[{matcher="mcp__tidepool__.*",hooks=[{type="command",command=${JSON.stringify(hook("main-thread-mcp.mjs"))}}]},${declared("^(collaboration.*|spawn_agent|multi_agent_v1.*)$")},${declared("^(Bash|apply_patch)$", hookLedger)}]`,
      `hooks.PostToolUse=[${declared("^(collaboration.*|spawn_agent|multi_agent_v1.*)$")},${declared("^(Bash|apply_patch)$", hookLedger)}]`,
      `hooks.SubagentStart=[${declared(null)}]`,
      `hooks.SubagentStop=[${declared(null)}]`,
      `hooks.PreModelRequest=[${declared(null)}]`,
    ]);
    // 門の識別は agent_id 1本(ADR 0130 決定1)—— state file の env は渡らない
    expect(call.env.TIDEPOOL_SUBAGENT_STATE).toBeUndefined();
    expect(listEvents(f.db, value.id).find((event) => event.kind === "worker_spawned")?.payload).toMatchObject({
      kind: "worker_spawned",
      // ADR 0110 決定3: -m と model_reasoning_effort に渡した値そのもの、および
      // ティアの出所(この agent は tier を書いていないので盤面既定)
      provider: "openai",
      model: "gpt-6.1-terra",
      effort: "medium",
      source: { tier: "board", provider: "only" },
      harness: "codex",
      cli_version: CLI_VERSION,
      // skills の3列と paths は下の ADR 0337 決定2 のテストが固定する
    });
  });

  // ADR 0358 決定1・2・5: spawn env は盤面が列挙したものだけ —— host の囮(秘密の形の名前、OpenAI / Anthropic / GitHub の
  // 資格情報、host の PATH)はどれも届かず、expected は literal。TMPDIR は spawn ごとの mkdtemp なので観測から取る
  it("Codex の spawn env は列挙と完全一致し、host の囮は届かない", async () => {
    stubBoardNode("/board/node/bin/node");
    const f = await fixture();
    stubHostEnvDecoys();
    vi.stubEnv("CODEX_API_KEY", "decoy-codex-api-key");
    vi.stubEnv("GITHUB_TOKEN", "decoy-github-token");
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "decoy-claude-oauth-token");
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "decoy-anthropic-auth-token");
    await f.start(task(f.db));
    const { env } = f.process.calls[0]!;
    expect(env.TMPDIR).toEqual(expect.any(String));
    // ADR 0510 決定2: HOME は盤面の HOME でなく spawn ごとの空の dir —— 置き場と写しは別のテストが固定する
    expect(env.HOME).not.toBe(process.env.HOME);
    expect(readdirSync(env.HOME!)).toEqual([]);
    expect(env).toStrictEqual({
      // ADR 0520 決定2: 盤面の node の dir でなく道具立ての node の dir
      PATH: ["/opt/tidepool/bin", "/usr/local/lib/tidepool/toolchain-node/bin", "/Library/Developer/CommandLineTools/usr/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(delimiter),
      HOME: env.HOME,
      TMPDIR: env.TMPDIR,
      // ADR 0460 決定3: 道具が $HOME の下に書く先は task temp の下(Claude の spawn env と同じ値)、offline の強制は無い
      XDG_CONFIG_HOME: join(env.TMPDIR!, "xdg", "config"),
      XDG_CACHE_HOME: join(env.TMPDIR!, "xdg", "cache"),
      XDG_DATA_HOME: join(env.TMPDIR!, "xdg", "data"),
      XDG_STATE_HOME: join(env.TMPDIR!, "xdg", "state"),
      npm_config_cache: join(env.TMPDIR!, "npm-cache"),
      npm_config_userconfig: "/dev/null",
      npm_config_update_notifier: "false",
      NODE_NO_WARNINGS: "1",
      NODE_USE_ENV_PROXY: "1",
      // 中身と置き場は下の「身元の global config」のテストが固定する
      GIT_CONFIG_GLOBAL: expect.any(String),
      GIT_CONFIG_NOSYSTEM: "1",
      CODEX_HOME: f.codexHome,
      GIT_DIR: "/nonexistent",
    });
  });

  // ADR 0515 決定1: 身元は env の4変数でなく global config のファイル(env に4変数が無いことは上の列挙が固定する)。ファイルは worker の
  // shell に届き(shell_environment_policy が外さない)、読みだけ開き、書ける root の下に無い
  it.each(["work", "review"] as const)("%s の Codex の spawn は身元の global config を worker の shell に渡し、読みだけ開き、書き込み先の外に置く", async (type) => {
    const f = await fixture();
    await f.start(type === "review" ? reviewTask(f.db) : task(f.db));
    const { env, args } = f.process.calls[0]!;
    const gitConfig = env.GIT_CONFIG_GLOBAL!;
    // 身元の書式は Claude の側の「worker の env の下で…」の commit のテストが固定する —— ここは解決された agent が渡ることだけ
    expect(execFileSync("git", ["config", "--file", gitConfig, "user.name"]).toString().trim()).toBe("codex-agent");
    expect(args.filter((arg, i) => args[i - 1] === "-c" && arg.startsWith("shell_environment_policy.") && arg.includes("GIT_CONFIG_GLOBAL"))).toEqual([]);
    const profile = type === "review" ? "tidepool-review" : "tidepool-work";
    const covering = (roots: string[]) => roots.filter((root) => gitConfig.startsWith(`${root}/`));
    expect(covering([...filesystem(args, profile).matchAll(/"([^"]+)"="read"/g)].map((match) => match[1]!))).toEqual([dirname(gitConfig)]);
    expect(covering(writableRoots(args, profile))).toEqual([]);
  });

  // ADR 0465 決定2 / #4341: 2つは組でだけ働く。値を消すと Codex harness 自身の git が sandbox の外で checkout を repo として開き、
  // worker が書いた config(filter など)を読む。除外を消すと worker の shell にも値が届き、worker の git が `.git` を開けない
  it("Codex の spawn は harness の git だけに向けた GIT_DIR を worker の shell から外す(env の値は上の列挙が固定する)", async () => {
    const f = await fixture();
    await f.start(task(f.db));
    const { args } = f.process.calls[0]!;
    expect(args.filter((_, index) => args[index - 1] === "-c")).toContain('shell_environment_policy.exclude=["GIT_DIR"]');
  });

  // ADR 0518 決定1・2: worker のコマンドの HOME は task temp の下の空の dir。Codex 本体の HOME(env の HOME)は worker に書かせないまま
  it("Codex の spawn は worker のコマンドの HOME を task temp の下の空の home にし、exclude の行と並べる", async () => {
    const f = await fixture();
    await f.start(task(f.db));
    const { args, env } = f.process.calls[0]!;
    const commandHome = join(env.TMPDIR!, "home");
    const config = args.filter((_, index) => args[index - 1] === "-c");
    const set = config.indexOf(`shell_environment_policy.set={"HOME"=${JSON.stringify(commandHome)}}`);
    expect(set).toBeGreaterThan(0);
    expect(config[set - 1]).toMatch(/^shell_environment_policy\.exclude=/);
    expect(readdirSync(commandHome)).toEqual([]);
  });

  it("allowed_domains を持たない workspace では network の許可は 127.0.0.1 だけのまま(issue #763)", async () => {
    const f = await fixture(undefined, "");
    await f.start(task(f.db));

    // ADR 0517 決定1: unix_sockets の行は書かない —— path を持つ unix socket を開けると Harness の messaging socket に繋げる
    expect(f.process.calls[0]!.args).toContain(
      'permissions.tidepool-work.network={"enabled"=true,"domains"={"127.0.0.1"="allow"},"allow_local_binding"=true}',
    );
  });

  it("review task の spawn にも workspace の allowed_domains が network の許可に載る(issue #763)", async () => {
    const f = await fixture();
    await f.start(registerTask(
      f.db,
      { type: "review", assignee: "codex-agent", workspace: "work", title: "codex-review", purpose: "read the diff", completion_criteria: "findings are filed" },
      new Date("2026-08-24T00:00:00.000Z"),
      ...HUMAN_WEBUI,
    ));

    const config = f.process.calls[0]!.args.filter((_, index, args) => args[index - 1] === "-c").join("\n");
    expect(config).toContain('permissions.tidepool-review.network={"enabled"=true,"domains"={"api.github.com"="allow","127.0.0.1"="allow"}');
  });

  it.each([
    ["memory_repair", writeRepairTask],
    ["routing_repair", routingRepairTask],
  ] as const)("%s task の spawn は review と同じ read-only の permission profile で走る(ADR 0272 決定3 / ADR 0279 決定4)", async (_, register) => {
    const f = await fixture();
    await f.start(register(f.db));

    const args = f.process.calls[0]!.args;
    expect(configEntry(args, "default_permissions=")).toBe('default_permissions="tidepool-review"');
    expect(configEntry(args, "permissions.tidepool-review.extends=")).toBe('permissions.tidepool-review.extends=":read-only"');
  });

  // work task の .git の行(write / hooks・config は read)は下の issue #864 のテストが同じ seam で固定する(ADR 0107 決定3)
  it("review task の filesystem 表で workspace の .git は根の entry として read に束縛され、write も hooks・config の行も無い(issue #849 / ADR 0033 / ADR 0464 決定1)", async () => {
    const f = await fixture();
    await f.start(reviewTask(f.db));

    const rows = filesystem(f.process.calls[0]!.args, "tidepool-review");
    expect(rows).toContain(`${JSON.stringify(join(f.workspace, ".git"))}="read"`);
    expect(rows).not.toContain(`${join(f.workspace, ".git")}/`);
  });

  it("checkoutRootReads は read-only 保証を運ぶ type で根の直下の entry を名前順に返し、symlink は飛ばし、work では空を返す(ADR 0464 決定1・2)", async () => {
    const checkout = await realpath(await tempDir("tidepool-codex-root-"));
    await mkdir(join(checkout, "src"));
    await writeFile(join(checkout, "package.json"), "{}\n");
    await mkdir(join(checkout, ".git"));
    // ADR 0464 決定2: Codex は symlink への read を与えると起動しない
    await symlink("package.json", join(checkout, "CLAUDE.md"));
    for (const type of ["review", "memory_repair", "routing_repair"] as const) {
      expect(checkoutRootReads(type, checkout)).toEqual([".git", "package.json", "src"].map((name) => join(checkout, name)));
    }
    expect(checkoutRootReads("work", checkout)).toEqual([]);
  });

  // APFS は UTF-8 で綴れない名前を作れないので、Linux でだけ測る
  it.runIf(process.platform === "linux")("checkoutRootReads は UTF-8 で綴れない根の entry があれば投げる —— 在らない path の行で実物を書けるまま残さない(ADR 0464 決定1)", async () => {
    const checkout = await realpath(await tempDir("tidepool-codex-root-"));
    writeFileSync(Buffer.concat([Buffer.from(`${checkout}/bad`), Buffer.from([0xff]), Buffer.from(".js")]), "");

    expect(() => checkoutRootReads("review", checkout)).toThrow("not valid UTF-8");
  });

  it("permissionConfig は read-only 保証を運ぶ type で checkout の根を write にし、渡した行をすべて read に束縛する。work の出力は行に依らない(ADR 0464 決定1)", () => {
    const reads = ["/w/checkout/package.json", "/w/checkout/src"];
    const filesystemOf = (type: Task["type"], profile: string, rootReads: string[]) =>
      filesystem(configArgs(permissionConfig(type, "/w/checkout", "/t", "/usr/bin/codex", [], [], rootReads)), profile);
    for (const type of ["review", "memory_repair", "routing_repair"] as const) {
      expect(filesystemOf(type, "tidepool-review", reads)).toContain('":workspace_roots"={"."="write"},"/w/checkout"="write","/w/checkout/package.json"="read","/w/checkout/src"="read","/t"="write"');
    }
    expect(filesystemOf("work", "tidepool-work", reads)).toBe(filesystemOf("work", "tidepool-work", []));
  });

  // ADR 0520 決定2: 盤面の置いた hook は盤面の node で、worker のコマンドは道具立ての node で走る。道具立ては dir ごと —— `bin/npm` は
  // `../lib/node_modules` への symlink。盤面の node は binary の dir だけ —— 1つ上は host 次第で `~/.local` のような所になる
  it.each([["work", "tidepool-work"], ["review", "tidepool-review"]] as const)("%s の permissionConfig は盤面の node の binary の dir と道具立ての node の dir 全体を読みに開ける", (type, profile) => {
    stubBoardNode("/board/node/bin/node");
    const table = filesystem(configArgs(permissionConfig(type, "/w/checkout", "/t", "/usr/bin/codex", [], [], [])), profile);
    expect(table).toContain('"/board/node/bin"="read"');
    expect(table).toContain('"/usr/local/lib/tidepool/toolchain-node"="read"');
    expect(table).not.toContain('"/board/node"=');
  });

  it("read-only 保証を運ぶ type の spawn は start() の時点で根に在る entry をすべて read に束縛し、symlink は渡さず、封じ込めの観測にも同じ行を載せる(ADR 0464 決定1・2 / ADR 0259 決定3)", async () => {
    const f = await fixture();
    const outside = await tempDir("tidepool-codex-outside-");
    // start() の前に足した entry は載り、消した entry は載らない
    await mkdir(join(f.workspace, "removed"));
    await writeFile(join(f.workspace, "AGENTS.md"), "added before start\n");
    await mkdir(join(f.workspace, "src"));
    await symlink(outside, join(f.workspace, "linked"));
    await rm(join(f.workspace, "removed"), { recursive: true });
    await f.start(reviewTask(f.db));

    const spawned = filesystem(f.process.calls[0]!.args, "tidepool-review");
    const at = (name: string) => JSON.stringify(join(f.workspace, name));
    expect(spawned).toContain(`${at("AGENTS.md")}="read",${at("src")}="read",`);
    expect(spawned).not.toContain(join(f.workspace, "linked"));
    expect(spawned).not.toContain(join(f.workspace, "removed"));
    // 盤面は依存の dir を作らない
    expect(readdirSync(f.workspace).sort()).toEqual([".git", "AGENTS.md", "linked", "src"]);
    expect(f.appServer[1]!.spec.args.join("\n")).toContain(spawned);
  });

  it("シンボリックリンク経由で登録した workspace でも、work task の spawn は filesystem 表の workspace・.git・.git/hooks・.git/config の行と skills/list の cwds・-C・cwd を実体のパスで書く(issue #864)", async () => {
    const f = await fixture(undefined, undefined, undefined, undefined, { linkWorkspace: true });
    await f.start(task(f.db));

    const workspaceRows = (args: string[]) =>
      [...filesystem(args, "tidepool-work").matchAll(/"([^"]+)"="\w+"/g)]
        .filter(([, path]) => path!.startsWith(f.workspace) || path!.startsWith(f.registeredWorkspace))
        .map(([row]) => row);
    expect(workspaceRows(f.process.calls[0]!.args)).toEqual([
      `${JSON.stringify(f.workspace)}="write"`,
      `${JSON.stringify(join(f.workspace, ".git"))}="write"`,
      `${JSON.stringify(join(f.workspace, ".git", "hooks"))}="read"`,
      `${JSON.stringify(join(f.workspace, ".git", "config"))}="read"`,
    ]);
    const listed = { method: "skills/list", params: { cwds: [f.workspace], forceReload: true } };
    expect(f.appServer.flatMap(({ requests }) => requests)).toEqual([{ id: 2, ...listed }, { id: 2, ...listed }]);
    const args = f.process.calls[0]!.args;
    expect(args[args.indexOf("-C") + 1]).toBe(f.workspace);
    expect(f.process.calls[0]!.cwd).toBe(f.workspace);
  });

  // 旧: root は面接室を cwd にして面接室に書けた(ADR 0273 決定2)。ADR 0356 決定1 の後は面接室から開いた task の checkout で走り、面接室は盤面だけが書く
  // 旧(ADR 0361 決定1 の前): 開ける面接室は面接室の path が read で載った
  it("Interview の root は自分の task の checkout を cwd と -C にし、実環境と開ける面接室の読み専用の checkout を read で載せる(ADR 0273 決定2 / ADR 0356 決定1 / ADR 0361 決定1 / ADR 0426 決定2)", async () => {
    const f = await fixture();
    const evidence = interviewRoot(f.db);
    const root = registerTask(f.db, { type: "interview", assignee: "codex-agent", title: "interview", hypothesis: "h", tier: "standard", evidence_task_ids: [evidence.id], interview_targets: [SOL] }, new Date(0), ...HUMAN_WEBUI);
    openTestInterviewRoom(f.db, root);

    await f.start(root);
    const checkout = taskCheckoutPath(f.db, root.id)!;

    // spawn は実体の綴りで書く(issue #864)
    const roomOf = (id: string) => realpathSync(interviewRoomPath(f.db, id)!);
    const args = f.process.calls[0]!.args;
    expect(f.process.calls[0]!.cwd).toBe(checkout);
    expect(args[args.indexOf("-C") + 1]).toBe(checkout);
    expect(configEntry(args, "default_permissions=")).toBe('default_permissions="tidepool-work"');
    const rows = filesystem(args, "tidepool-work");
    for (const row of [
      `${JSON.stringify(checkout)}="write"`,
      `${JSON.stringify(join(checkout, ".git"))}="write"`,
      `${JSON.stringify(join(checkout, ".git", "hooks"))}="read"`,
      `${JSON.stringify(sessionRealEnvironmentCheckout(f.db, root.id)!.path)}="read"`,
      `${JSON.stringify(sessionReadCheckoutOf(f.db, root.id, evidence.id))}="read"`,
    ]) expect(rows).toContain(row);
    for (const id of [root.id, evidence.id]) expect(rows).not.toContain(JSON.stringify(roomOf(id)));
  });

  it("受験者は自分の checkout を cwd と -C にして走り、面接室の在り処(root の id)はそこに入らない(ADR 0276 決定1)", async () => {
    const f = await fixture();
    const child = pinnedChild(f.db);

    await f.start(child);

    const args = f.process.calls[0]!.args;
    expect(f.process.calls[0]!.cwd).toBe(taskCheckoutPath(f.db, child.id));
    expect(args[args.indexOf("-C") + 1]).toBe(taskCheckoutPath(f.db, child.id));
    expect(f.process.calls[0]!.cwd).not.toContain(examineeRootId(f.db, child.id));
  });

  it("Interview の監査 review は実環境を cwd に review の profile で走り、親の root の面接室の読み専用の checkout を read で載せる(ADR 0273 決定4 / ADR 0361 決定1)", async () => {
    const f = await fixture(undefined, undefined, undefined, undefined, { auditorName: "codex-agent" });
    const root = interviewRoot(f.db);
    const audit = poseProbe(f.db, root, { title: "probe", probe: "run the probe", completion_criteria: "the probe's deliverable", rubric: "it runs" }, "codex-agent", new Date(0), "worker", POSED_HEAD);

    await f.start(audit);

    const args = f.process.calls[0]!.args;
    expect(f.process.calls[0]!.cwd).toBe(f.workspace);
    expect(configEntry(args, "default_permissions=")).toBe('default_permissions="tidepool-review"');
    const rows = filesystem(args, "tidepool-review");
    // ADR 0464 決定1: 監査も task の checkout で走る review —— 根は write
    expect(rows).toContain(`${JSON.stringify(f.workspace)}="write"`);
    expect(rows).toContain(`${JSON.stringify(sessionReadCheckoutOf(f.db, audit.id, root.id))}="read"`);
    expect(rows).not.toContain(`${JSON.stringify(realpathSync(interviewRoomPath(f.db, root.id)!))}="read"`);
  });

  it("retry の新しい root は、retry が残した旧い root の面接室の読み専用の checkout を read で載せる(ADR 0273 決定9 / ADR 0361 決定1)", async () => {
    const f = await fixture();
    const previous = posedInterviewRoot(f.db);
    const root = retryInterviewRoot(f.db, previous, undefined, new Date(1), {}, "webui");
    openTestInterviewRoom(f.db, root);

    await f.start(root);

    const rows = filesystem(f.process.calls[0]!.args, "tidepool-work");
    expect(rows).toContain(`${JSON.stringify(sessionReadCheckoutOf(f.db, root.id, previous.id))}="read"`);
    expect(rows).not.toContain(`${JSON.stringify(realpathSync(interviewRoomPath(f.db, previous.id)!))}="read"`);
  });

  it("preflight の app-server が読む設定のキーは、work / review とも同じ種別の spawn のキーと一致する(ADR 0142 決定2・3)", async () => {
    const f = await fixture();
    await f.start(task(f.db));
    await f.start(registerTask(
      f.db,
      { type: "review", assignee: "codex-agent", workspace: "work", title: "codex-review", purpose: "read the diff", completion_criteria: "findings are filed" },
      new Date("2026-08-24T00:00:00.000Z"),
      ...HUMAN_WEBUI,
    ));

    // preflight を --version・prompt-input・features list・sandbox 2本・hooks/list と通し、review 呼び出しまで進める
    const { spawn: preflight, capability, index } = await driveCodexPreflight("reviewAppServer", { codexHome: f.codexHome });
    preflight.emitExitAt(index, 1, null);
    await capability;

    // verb ごとの応答の上限(ADR 0467 決定3)の鍵は面に出す verb で変わる —— placeholder は全 verb を出すので、verb の名前を畳んで比べる
    const keys = (args: string[]) =>
      new Set(args.filter((_, i) => args[i - 1] === "-c").map((entry) => entry.split("=", 1)[0]!.replace(/^(mcp_servers\.tidepool\.tools\.)[^.]+/, "$1*")));
    expect(keys(f.process.calls[0]!.args)).toContain("mcp_servers.tidepool.url");
    expect(keys(preflight.calls[index - 1]!.args)).toEqual(keys(f.process.calls[0]!.args));
    expect(keys(preflight.calls[index]!.args)).toEqual(keys(f.process.calls[1]!.args));
  });

  /** spawn の `-c` を封じ込めの観測が撃つ形に戻す。違うのは Hook の台帳の置き場と台帳の上限だけ —— 置き場は worker_spawned の id で、上限は
   *  transcript を開いた時に決まり、観測はその前に走る(ADR 0469 決定2 / ADR 0477 決定3)。 */
  const asObserved = (codexHome: string, configPairs: string[]) =>
    configPairs.map((arg) => arg.replace(/(\.jsonl') '\d+'/g, "$1").replace(/'[^']*\.hooks\.jsonl'/g, `'${join(codexHome, "tidepool-ledgers", "placeholder.hooks.jsonl")}'`));

  it("spawn の skills.config は、空の cwd の app-server の skills/list が task の workspace について返したすべての path を、scope を問わず enabled=false で閉じ、同じ設定を --strict-config で当てた skills/list で観測してから spawn する(ADR 0259 決定2・3)", async () => {
    const f = await fixture();
    await f.start(task(f.db));

    const [enumeration, observation] = f.appServer;
    expect(enumeration!.spec).toMatchObject({ kind: "Codex skill enumeration", harness: "codex", args: ["app-server"] });
    expect(observation!.spec.kind).toBe("Codex skill observation");
    expect(enumeration!.spec.cwd).not.toBe(f.workspace);
    expect(enumeration!.requests).toEqual([{ id: 2, method: "skills/list", params: { cwds: [f.workspace], forceReload: true } }]);
    const spawned = f.process.calls[0]!.args;
    expect(skills(spawned)).toBe(
      `skills.config=[${listedSkillPaths(codexSkillsListAt([f.workspace]), [f.workspace]).map((path) => `{path=${JSON.stringify(path)},enabled=false}`).join(",")}]`,
    );
    const configPairs = spawned.flatMap((arg, i) => (spawned[i - 1] === "-c" ? ["-c", arg] : []));
    // Skill observation uses exactly the worker config, including the empty developer override (ADR 0326).
    expect(configPairs).toContain('developer_instructions=""');
    expect(observation!.spec.args).toEqual([
      "app-server",
      "--strict-config",
      ...asObserved(f.codexHome, configPairs),
    ]);
    expect(observation!.requests).toEqual(enumeration!.requests);
  });

  it("allowlist を持つ agent の spawn は許した path を閉じず他を閉じ、観測は同じ設定で撃ち、worker_spawned.skills に3列と許した名前 → path の表を書く(ADR 0337 決定2・3)", async () => {
    const f = await allowlistFixture(["ws-skill", "@host"]);
    await f.start(task(f.db));

    const spawned = f.process.calls[0]!.args;
    expect([...closedPaths(spawned)]).toEqual([join(f.workspace, ".agents/skills/other/SKILL.md"), HOME_SKILL]);
    const configPairs = spawned.flatMap((arg, i) => (spawned[i - 1] === "-c" ? ["-c", arg] : []));
    expect(f.appServer[1]!.spec.args).toEqual(["app-server", "--strict-config", ...asObserved(f.codexHome, configPairs)]);
    expect(spawnedSkills(f)).toEqual({
      workspace: ["ws-skill", "other"],
      host: ["skill-creator"],
      permitted: ["ws-skill", "skill-creator"],
      paths: { "ws-skill": join(f.workspace, ".agents/skills/ws-skill/SKILL.md"), "skill-creator": SKILL_CREATOR },
      withheld: [],
    });
  });

  it("`skills: []` の agent の spawn でも worker_spawned.skills の workspace は列挙から埋まり、host・許可・表は空(ADR 0337 決定2 / ADR 0501 決定3)", async () => {
    const f = await allowlistFixture([]);
    await f.start(task(f.db));

    expect(closedPaths(f.process.calls[0]!.args).size).toBe(4);
    expect(spawnedSkills(f)).toEqual({ workspace: ["ws-skill", "other"], host: [], permitted: [], paths: {}, withheld: [] });
  });

  it("観測で無効と答えた許可候補は最終の spawn 設定でも閉じ、許可にも表にも載せない(ADR 0337 決定2)", async () => {
    const f = await allowlistFixture(["@workspace"], (path) => !path.endsWith("/ws-skill/SKILL.md"));
    await f.start(task(f.db));

    expect(closedPaths(f.process.calls[0]!.args)).toContain(join(f.workspace, ".agents/skills/ws-skill/SKILL.md"));
    expect(closedPaths(f.process.calls[0]!.args)).not.toContain(join(f.workspace, ".agents/skills/other/SKILL.md"));
    expect(spawnedSkills(f)).toMatchObject({ permitted: ["other"], paths: { other: join(f.workspace, ".agents/skills/other/SKILL.md") } });
  });

  it.each([
    ["work", "tidepool-work"],
    ["review", "tidepool-review"],
  ] as const)("同梱 skill を許した %s の spawn だけ、観測と spawn の filesystem 表に $CODEX_HOME/skills/.system の read 行が載り、CODEX_HOME の root は載らない(ADR 0337 決定5)", async (type, profile) => {
    const value = (db: ReturnType<typeof openDb>) =>
      registerTask(db, { type, assignee: "codex-agent", workspace: "work", title: type, purpose: "p", completion_criteria: "c" }, new Date("2026-08-24T00:00:00.000Z"), ...HUMAN_WEBUI);
    const withHost = await allowlistFixture(["@host"]);
    await withHost.start(value(withHost.db));
    const row = `${JSON.stringify(join(realpathSync(withHost.codexHome), "skills", ".system"))}="read"`;
    expect(filesystem(withHost.process.calls[0]!.args, profile)).toContain(row);
    expect(withHost.appServer[1]!.spec.args.join("\n")).toContain(row);
    expect(filesystem(withHost.process.calls[0]!.args, profile)).not.toContain(`${JSON.stringify(realpathSync(withHost.codexHome))}=`);

    const withoutHost = await allowlistFixture(["@workspace"]);
    await withoutHost.start(value(withoutHost.db));
    expect(filesystem(withoutHost.process.calls[0]!.args, profile)).not.toContain(".system");
  });

  it("解錠の列の写しは spawn ごとの HOME に置かれ、列挙・観測・spawn が同じ HOME と写しの読みの行で走り、記録と展開が写しの名前を使い、session が閉じれば消える(ADR 0510 決定2 / ADR 0497 決定2)", async () => {
    const f = await fixture(undefined, undefined, undefined, undefined, {
      appServer: answerSkillsWithHome,
      registryFiles: {
        "agents/codex-agent.md": "---\ndescription: Codex agent\nversion: 1.2.3\nauthority: standard\nprovider: openai\nskills: ['@workspace']\nunlock_skills: [filing]\n---\nUse {{skill:filing}}.",
      },
    });
    await mkdir(join(f.workspace, ".tidepool/skills/filing"), { recursive: true });
    await writeFile(join(f.workspace, ".tidepool/skills/filing/SKILL.md"), "---\ndescription: File it.\nallowed-tools: Write\n---\nbody\n");

    const value = task(f.db);
    await f.start(value);

    const { env, args } = f.process.calls[0]!;
    const home = env.HOME!;
    const copies = join(home, ".agents/skills");
    expect(basename(home).startsWith(`${value.id}-home-`)).toBe(true);
    // Linux の tmpdir() は `:slash_tmp` の deny の下で、そこの read の行は sandbox から見えない(#4597 の Lima の実測)—— 盤面の家の置き場に作る
    expect(dirname(home)).toBe(realpathSync(f.codexHomesDir));
    expect(f.appServer.map(({ spec }) => spec.env.HOME)).toEqual([home, home]);
    // 観測と spawn は同じ表(ADR 0259 決定3)。HOME そのものには行が無く、`:root` の deny の下に残る
    expect(filesystem(args, "tidepool-work")).toContain(`${JSON.stringify(copies)}="read"`);
    expect(f.appServer[1]!.spec.args.join("\n")).toContain(`${JSON.stringify(copies)}="read"`);
    expect(filesystem(args, "tidepool-work")).not.toContain(`${JSON.stringify(home)}=`);
    const spawned = listEventsOfKinds(f.db, ["worker_spawned"])[0]!;
    expect(spawned.payload).toMatchObject({ skills: { paths: { filing: join(copies, "filing/SKILL.md") } }, unlock_dropped_keys: [{ name: "filing", keys: ["allowed-tools"] }] });
    // `.tidepool/skills/` の名前は checkout が運ばないが、写しを届けたので無い参照に数えない
    const definition = new TranscriptStore(f.logDir).readPrompt(value.id, spawned.id)!.board[0]!;
    expect(definition).toMatchObject({ text: "Use filing." });
    expect(definition).not.toHaveProperty("missing_skill_references");

    f.process.emitExit(0, null);
    expect(existsSync(home)).toBe(false);
  });

  it("Codex が列挙しない写しの名前は、許可に入らず届けなかった名前として記録され、spawn は走る(ADR 0501 決定2 / ADR 0497 決定4)", async () => {
    const f = await fixture(undefined, undefined, undefined, undefined, {
      appServer: (args, cwds, env) => answerSkillsWithHome(args, cwds, { ...env, HOME: "/nonexistent" }),
      registryFiles: {
        "agents/codex-agent.md": "---\ndescription: Codex agent\nversion: 1.2.3\nauthority: standard\nprovider: openai\nskills: ['@workspace']\nunlock_skills: [guide]\n---\nCodex worker.",
      },
    });
    await mkdir(join(f.workspace, ".agents/skills/guide"), { recursive: true });
    await writeFile(join(f.workspace, ".agents/skills/guide/SKILL.md"), "---\nname: guide\ndescription: Guide.\n---\nbody\n");

    await f.start(task(f.db));

    expect(f.process.calls).toHaveLength(1);
    expect(spawnedSkills(f)).toMatchObject({ permitted: [] });
    expect(listEventsOfKinds(f.db, ["worker_spawned"])[0]!.payload).toMatchObject({ unlock_missing: ["guide"] });
  });

  it("worker_spawned は封じ込めの観測の後・本文の描画の前に書かれ、Roster はその id の時点の Executor —— 観測の最中に pickup された親の worker が載る(ADR 0295 決定4)", async () => {
    let duringObservation = () => {};
    const f = await fixture(undefined, undefined, undefined, undefined, {
      appServer: (args, cwds) => {
        if (args.includes("--strict-config")) duringObservation();
        return honestSkillsList(args, cwds);
      },
    });
    const at = new Date("2026-08-24T00:00:00.000Z");
    const parent = registerTask(f.db, { type: "work", workspace: "work", title: "w", purpose: "p", completion_criteria: "c" }, at, ...HUMAN_WEBUI);
    const review = registerTask(f.db, { type: "review", assignee: "codex-agent", title: "rca", purpose: "p", completion_criteria: "c", parent_id: parent.id }, at, BOARD_ACTOR_ID, "board");
    duringObservation = () => markPickedUp(f.db, parent.id, at, "codex-agent");

    await f.start(review);

    const pickedUp = listEvents(f.db, parent.id).find((event) => event.kind === "task_picked_up")!;
    const spawned = listEvents(f.db, review.id).find((event) => event.kind === "worker_spawned")!;
    expect(pickedUp.id).toBeLessThan(spawned.id);
    expect(boardText(f.process.calls[0]!.args)).toContain("## Roster\n\ncodex-agent — Codex agent");
  });

  it("task の checkout と保護ブランチの tip の両方で有効と報告される skill が残れば、その名前と path を理由に (codex, workspace) の組を quarantine し、spawn も spawn_failed もしない(ADR 0259 決定1・3 / ADR 0379 決定3)", async () => {
    const onSpawnFailed = vi.fn();
    const onPickupStopped = vi.fn();
    const f = await fixture(onSpawnFailed, undefined, undefined, undefined, {
      appServer: answerSkillsList("one-enabled"),
      onPickupStopped,
    });
    commitIn(f.workspace);
    const value = task(f.db);
    await f.start(value);

    expect(f.process.calls).toEqual([]);
    expect(openQuarantineValues(f.db, "workspace")).toEqual([]);
    expect(quarantineQuestion(f.db, "workspaceContainment", "codex/work")?.purpose).toContain(
      "Under the board's closed skills.config, Codex still reports these skills enabled: flat (/board/fixture/ws/B/.agents/skills/flat/SKILL.md).",
    );
    expect(listEvents(f.db, value.id).map((event) => event.kind)).not.toEqual(expect.arrayContaining(["worker_spawned", "spawn_failed"]));
    expect(onSpawnFailed).not.toHaveBeenCalled();
    // 組の停止として盤面の一撃に1回渡す —— 一撃が todo へ戻して枠を空ける(ADR 0274)
    expect(onPickupStopped.mock.calls).toEqual([
      [value.id, sessionId(f.db, value.id), { kind: "pickup_stopped", quarantine: "workspaceContainment", value: "codex/work", reason: expect.stringContaining("Codex still reports these skills enabled: flat") }],
    ]);
    expect(existsSync(f.appServer[0]!.spec.env.TMPDIR!)).toBe(false);
  });

  it("purely-local の workspace の組を止めると、起動の経路からも名前の場所の保護ブランチの作業台が開く —— task の checkout の branch からは開かない(ADR 0373 決定9)", async () => {
    const taskCheckout = await taskCheckoutWithSkill();
    const f = await fixture(vi.fn(), undefined, undefined, undefined, { appServer: answerSkillsList("one-enabled"), taskCheckout });
    commitIn(f.workspace);

    await f.start(task(f.db));

    expect(quarantineQuestion(f.db, "workspaceContainment", "codex/work")).toBeDefined();
    const workbench = workbenchPath(f.workspacesDir, { workspace: "work" });
    expect(git(workbench, "rev-parse", "HEAD")).toBe(git(f.workspace, "rev-parse", "main"));
    expect(git(workbench, "rev-parse", "HEAD")).not.toBe(git(taskCheckout, "rev-parse", "main"));
  });

  describe("spawn の検査の2段(ADR 0379 決定3〜5)", () => {
    const G2_PATHS = "/board/fixture/ws/B/.agents/skills/flat/SKILL.md";
    const thrownAway = (cwd: string) => cwd.includes("@containment-check");

    /** 盤面の本物の一撃を繋いだ pickup。`failures` は一撃が受けた失敗。 */
    async function onBoard(options: NonNullable<Parameters<typeof fixture>[4]>, pick: (db: ReturnType<typeof openDb>) => Task = task) {
      const slot = new Slot();
      const failures: unknown[] = [];
      let handler: CodexSessionOptions["onSpawnFailed"] = () => {};
      let returned: CodexSessionOptions["onPickupStopped"] = () => {};
      const f = await fixture(undefined, undefined, undefined, undefined, {
        onPickupStopped: (...args) => returned(...args),
        ...options,
        board: (taskId, id, failure, record) => {
          failures.push(failure);
          handler(taskId, id, failure, record);
        },
      });
      const teardown = { db: f.db, clock: f.clock, slot, resolve: undefined, pollNow: () => {} };
      handler = spawnFailureHandler(teardown, f.containers);
      returned = queueReturnHandler(teardown, f.containers, { defaultWorkspaceName: "work" });
      commitIn(f.workspace);
      const value = pickupTask(f.db, pick(f.db), "codex-agent", f.clock.now())!;
      slot.occupy(value.id, sessionId(f.db, value.id));
      f.containers.open(String(sessionId(f.db, value.id)), "worker_session"); // scheduler が adapter の start より先に作る
      return { ...f, value, failures };
    }

    const failureQuestion = (db: ReturnType<typeof openDb>, id: string) => listBoard(db).find((row) => row.type === "question" && row.parent_id === id)!;

    /** 人間の回答の口で failure question に答える。 */
    const answerFailure = (f: { db: ReturnType<typeof openDb>; clock: FakeClock }, question: ReturnType<typeof failureQuestion>, answer: string) =>
      submitAnswer({ db: f.db, pollNow() {}, landing: unusedLanding, quarantineChecks: quarantineChecks({ quarantineResolvers: {}, db: f.db, clock: f.clock }) }, getTask(f.db, question.id)!, [answer], undefined, () => f.clock.now(), "webui");

    it("task の checkout が落ちて保護ブランチの tip が通れば task の失敗で、組は止めず、kind は一撃にだけ運び event には載せず、質問は abandon を推奨する(pin G3)", async () => {
      const seen: Array<{ cwd: string; repository: boolean }> = [];
      const taskCheckout = await taskCheckoutWithSkill();
      const f = await onBoard({
        taskCheckout,
        appServer: (args, cwds) => {
          seen.push(...cwds.map((cwd) => ({ cwd, repository: existsSync(join(cwd, ".git")) })));
          return answerSkillsFromDisk(args, cwds);
        },
      });

      await f.start(f.value);

      const message =
        `task/${f.value.id} carries skills the board cannot hide from Codex (${join(taskCheckout, CODEX_DISK_SKILL)}), while main does not. ` +
        "The branch forked before the workspace was repaired, was cut from one that did, or the task added them. Recommended: abandon.";
      expect(f.failures).toEqual([{ error_code: null, message, kind: "unhideable-task-skills" }]);
      expect(listEvents(f.db, f.value.id).find((event) => event.kind === "spawn_failed")?.payload).toEqual({ kind: "spawn_failed", error_code: null, message });
      expect(openQuarantineValues(f.db, "workspaceContainment")).toEqual([]);
      expect(f.process.calls).toEqual([]);
      const question = failureQuestion(f.db, f.value.id);
      // retry は同じ tree を読み直すだけなので選択肢に無い(issue #3289)
      expect(question.question_items![0]).toMatchObject({ options: ["abandon"], recommendation: "abandon" });
      // ADR 0485 決定3: failure question は task の checkout の在り処を伏せる
      expect(question.purpose).toContain(message.replace(taskCheckout, "<task checkout>"));
      expect(question.purpose).not.toContain(taskCheckout);
      expect(question.purpose).not.toContain('"retry"');
      await expect(answerFailure(f, question, "retry")).rejects.toThrow(`answer "retry" is not one of item 0's options: abandon`);
      await answerFailure(f, question, "abandon");
      expect(getTask(f.db, question.id)?.status).toBe("done");
      expect(getTask(f.db, f.value.id)?.status).toBe("cancelled");
      // 2段目は git repo の使い捨ての checkout に撃ち、どの出口でも残さない
      expect(seen.map(({ cwd }) => thrownAway(cwd))).toEqual([false, false, true, true]);
      expect(seen.slice(2).every(({ repository }) => repository)).toBe(true);
      expect(existsSync(seen[2]!.cwd)).toBe(false);
    });

    it("review の2段目の使い捨ての checkout の観測は、その checkout の根の entry を read に束縛し、task の checkout の行を持ち込まない(ADR 0464 決定1)", async () => {
      const seen: Array<{ args: readonly string[]; cwd: string }> = [];
      const taskCheckout = await taskCheckoutWithSkill();
      const f = await onBoard({
        taskCheckout,
        appServer: (args, cwds) => {
          seen.push(...cwds.map((cwd) => ({ args, cwd })));
          return answerSkillsFromDisk(args, cwds);
        },
      }, reviewTask);

      await f.start(f.value);

      // 2段目の閉じた設定の下での観測(列挙の呼び出しは設定を持たない)
      const throwaway = seen.filter(({ cwd }) => thrownAway(cwd)).at(-1)!;
      const rows = filesystem([...throwaway.args], "tidepool-review");
      expect(rows).toContain(`${JSON.stringify(throwaway.cwd)}="write",${JSON.stringify(join(throwaway.cwd, ".git"))}="read"`);
      expect(rows).not.toContain(taskCheckout);
    });

    it("task の checkout の検査が通れば追加の Board call は撃たない(ADR 0379 決定3)", async () => {
      const f = await onBoard({ appServer: answerSkillsFromDisk });

      await f.start(f.value);

      expect(f.appServer).toHaveLength(2);
      expect(f.process.calls).toHaveLength(1);
    });

    it("2段目は agent の allowlist の閉じる集合を、使い捨ての checkout の path で当てる(ADR 0337 決定3 / ADR 0379 決定3)", async () => {
      const f = await fixture(vi.fn(), undefined, undefined, undefined, {
        taskCheckout: await taskCheckoutWithSkill(),
        // 1段目の観測だけ、閉じたはずの other を有効と答える
        appServer: (args, cwds) => {
          const listed = allowlistSkillsList()(args, cwds);
          if (args.includes("--strict-config") && !cwds.some(thrownAway)) listed.data[0]!.skills.find((skill) => skill.name === "other")!.enabled = true;
          return listed;
        },
        registryFiles: {
          "agents/codex-agent.md": "---\ndescription: Codex agent\nversion: 1.2.3\nauthority: standard\nprovider: openai\nskills: [\"ws-skill\"]\n---\nYou are the Codex worker.",
        },
      });
      await mkdir(join(f.workspace, ".agents/skills/ws-skill"), { recursive: true });
      await writeFile(join(f.workspace, ".agents/skills/ws-skill/SKILL.md"), "---\nname: ws-skill\n---\n");
      git(f.workspace, "add", "-A");
      commitIn(f.workspace);

      await f.start(task(f.db));

      const observation = f.appServer[3]!;
      const cwd = observation.requests[0]!.params.cwds[0] as string;
      expect(thrownAway(cwd)).toBe(true);
      expect([...closedPaths(observation.spec.args)]).toEqual([join(cwd, ".agents/skills/other/SKILL.md"), SKILL_CREATOR, HOME_SKILL]);
      expect(filesystem([...observation.spec.args], "tidepool-work")).toContain(`${JSON.stringify(cwd)}="write"`);
    });

    it("2段目の列挙の失敗は素の spawn_failed で、組の停止でも kind でもない(ADR 0259 決定6 / pin G3)", async () => {
      const f = await onBoard({
        taskCheckout: await taskCheckoutWithSkill(),
        appServer: (args, cwds) => (cwds.some(thrownAway) ? null : answerSkillsFromDisk(args, cwds)),
      });

      await f.start(f.value);

      expect(f.failures).toEqual([{ error_code: null, message: expect.stringContaining("the worker was not spawned (no fail-open)") }]);
      expect(openQuarantineValues(f.db, "workspaceContainment")).toEqual([]);
      expect(failureQuestion(f.db, f.value.id).question_items![0]!.recommendation).toBe("retry");
      expect(existsSync(join(f.containers.areaPath, "@containment-check"))).toBe(false);
    });

    it("2段目の checkout が作れなければ素の spawn_failed で、作りかけを残さない(fail-closed)", async () => {
      const f = await onBoard({ taskCheckout: await taskCheckoutWithSkill(), appServer: answerSkillsFromDisk });
      git(f.workspace, "update-ref", "-d", "refs/heads/main");

      await f.start(f.value);

      expect(f.failures).toEqual([{ error_code: null, message: expect.stringMatching(/^the board could not prepare the throwaway checkout of main for the Codex skill check; the worker was not spawned \(no fail-open\): /) }]);
      expect(openQuarantineValues(f.db, "workspaceContainment")).toEqual([]);
      expect(f.appServer).toHaveLength(2);
      expect(existsSync(join(f.containers.areaPath, "@containment-check"))).toBe(false);
    });

    it("2段目の checkout の strict な fetch が名前の場所の保護ブランチの履歴で落ちれば、task を責めず名前の場所の Quarantine で止め、作りかけを残さない(ADR 0411 追記・決定3・7)", async () => {
      const onPickupStopped = vi.fn();
      const f = await onBoard({ taskCheckout: await taskCheckoutWithSkill(), appServer: answerSkillsFromDisk, onPickupStopped });
      seedZeroPaddedTree({ name: "named", path: f.workspace }, "refs/heads/main");

      await f.start(f.value);

      expect(f.failures).toEqual([]);
      expect(onPickupStopped).toHaveBeenCalledWith(f.value.id, expect.anything(), expect.objectContaining({ kind: "pickup_stopped" }));
      expect(openQuarantineValues(f.db, "workspace")).toHaveLength(1);
      expect(openQuarantineValues(f.db, "workspaceContainment")).toEqual([]);
      expect(existsSync(join(f.containers.areaPath, "@containment-check"))).toBe(false);
    });

    it("2段目の checkout を作る前に名前の場所の git が落ちれば、task を責めず名前の場所の Quarantine で止める(ADR 0433 決定3)", async () => {
      const onPickupStopped = vi.fn();
      const f = await onBoard({ taskCheckout: await taskCheckoutWithSkill(), appServer: answerSkillsFromDisk, onPickupStopped });
      writeFileSync(join(f.workspace, ".git", "config"), "[broken");

      await f.start(f.value);

      expect(f.failures).toEqual([]);
      expect(onPickupStopped).toHaveBeenCalledWith(f.value.id, expect.anything(), expect.objectContaining({ kind: "pickup_stopped", reason: expect.stringContaining("bad config line") }));
      expect(openQuarantineValues(f.db, "workspace")).toEqual(["work"]);
      expect(openQuarantineValues(f.db, "workspaceContainment")).toEqual([]);
      expect(existsSync(join(f.containers.areaPath, "@containment-check"))).toBe(false);
    });

    it("2段目の使い捨ての checkout に撃つ git が落ちれば、名前の場所を止めず素の spawn_failed になる(ADR 0433 決定3)", async () => {
      const f = await onBoard({ taskCheckout: await taskCheckoutWithSkill(), appServer: answerSkillsFromDisk });
      await shimGit({ fails: ["read-tree", "fatal: the index cannot be written"] });

      await f.start(f.value);

      expect(f.failures).toEqual([{ error_code: null, message: expect.stringContaining("the index cannot be written") }]);
      expect(openQuarantineValues(f.db, "workspace")).toEqual([]);
      expect(existsSync(join(f.containers.areaPath, "@containment-check"))).toBe(false);
    });

    it("2段目の checkout を作る間に区画が尽きれば、名前の場所の Quarantine でも task の失敗でもなく取り分の停止になり、作りかけを残さない(ADR 0433 決定5 / ADR 0477 決定6)", async () => {
      const f = await onBoard({ taskCheckout: await taskCheckoutWithSkill(), appServer: answerSkillsFromDisk });
      // task の checkout は作り済み —— この後で `--update-head-ok` を持つ fetch は使い捨ての checkout を作るものだけ
      await shimGit({ fails: ["--update-head-ok", "error: unable to write file: No space left on device"] });

      await f.start(f.value);

      expect(openQuarantineValues(f.db, "workerAllotment")).toHaveLength(1);
      expect(listEvents(f.db, f.value.id).map((event) => event.kind)).not.toContain("spawn_failed");
      expect(openQuarantineValues(f.db, "workspace")).toEqual([]);
      expect(existsSync(join(f.containers.areaPath, "@containment-check"))).toBe(false);
    });

    // #5099 decides where the first three go
    it.each<[string, (f: Awaited<ReturnType<typeof fixture>>, declare: (yaml: string) => void) => void, string[], string]>([
      ["drift", (_f, declare) => declare("other:\n  path: /elsewhere\n"), [], "unknown workspace: work"],
      ["宣言が覚えた repo と違う失敗", (f, declare) => {
        f.db.prepare("INSERT INTO workspace_state (name, ref_snapshot, remembered_repo) VALUES ('work', 'stand-in', 'null')").run();
        declare(`work:\n  path: ${f.workspace}\n  repo: https://github.com/acme/widget.git\n`);
      }, ["work"], "was registered as purely-local"],
      ["宣言と実態のずれ", (_f, declare) => declare("work:\n  path: /elsewhere\n"), [], "the registered checkout path changed"],
      ["型の無い失敗", (f) => whenPrepared(f.db, "remembered_repo", () => { throw new TypeError("a board bug"); }), [], "TypeError: a board bug"],
      ["区画の外の host の失敗", (f) => writeFileSync(join(f.containers.areaPath, "@containment-check"), "not a directory"), [], "the throwaway checkout of main cannot be created"],
    ])("2段目の checkout を開く前の%sは、task の素の spawn_failed になる", async (_family, breakPlace, stopped, reason) => {
      let breakOnce = () => {};
      const f = await onBoard({
        taskCheckout: await taskCheckoutWithSkill(),
        appServer: (args, cwds) => {
          if (args.includes("--strict-config")) breakOnce();
          return answerSkillsFromDisk(args, cwds);
        },
      });
      breakOnce = () => {
        breakOnce = () => {};
        breakPlace(f, (yaml) => {
          writeFileSync(join(f.registry, "workspaces.yaml"), yaml);
          git(f.registry, "add", "-A");
          commitIn(f.registry);
        });
      };

      await f.start(f.value);

      expect(f.failures).toEqual([{ error_code: null, message: expect.stringMatching(/^the board could not prepare the throwaway checkout of main for the Codex skill check; the worker was not spawned \(no fail-open\): /) }]);
      expect(f.failures).toEqual([expect.objectContaining({ message: expect.stringContaining(reason) })]);
      expect(openQuarantineValues(f.db, "workspace")).toEqual(stopped);
      expect(openQuarantineValues(f.db, "workerAllotment")).toEqual([]);
      expect(openQuarantineValues(f.db, "workspaceContainment")).toEqual([]);
      expect(failureQuestion(f.db, f.value.id).question_items![0]).toMatchObject({ options: ["retry", "abandon"] });
      expect(existsSync(f.appServer[0]!.spec.env.TMPDIR!)).toBe(false);
    });

    it("使い捨ての checkout を検査の後に消せなければ、検査の失敗と同じ素の spawn_failed になる", async () => {
      const f = await onBoard({
        taskCheckout: await taskCheckoutWithSkill(),
        appServer: (args, cwds) => {
          const at = cwds.find(thrownAway);
          if (at && args.includes("--strict-config")) {
            chmodSync(dirname(at), 0o555);
            onTestFinished(() => chmodSync(dirname(at), 0o755));
          }
          return answerSkillsFromDisk(args, cwds);
        },
      });

      await f.start(f.value);

      expect(f.failures).toEqual([{ error_code: null, message: expect.stringMatching(/^Codex skills\/list failed .*; the worker was not spawned \(no fail-open\): Error: EACCES/) }]);
      expect(openQuarantineValues(f.db, "workspaceContainment")).toEqual([]);
      expect(openQuarantineValues(f.db, "workspace")).toEqual([]);
    });

    it("2段目の間に session が終われば何も書かず、使い捨ての checkout も task temp も残さない(#1973)", async () => {
      const onSpawnFailed = vi.fn();
      const onPickupStopped = vi.fn();
      let during = () => {};
      const f = await fixture(onSpawnFailed, undefined, undefined, undefined, {
        taskCheckout: await taskCheckoutWithSkill(),
        onPickupStopped,
        appServer: (args, cwds) => {
          if (cwds.some(thrownAway)) during();
          return answerSkillsFromDisk(args, cwds);
        },
      });
      commitIn(f.workspace);
      const value = task(f.db);
      during = () => cancelTaskDirectly(f.db, getTask(f.db, value.id)!, null, new Date(0), {}, "webui");

      await f.start(value);

      expect(f.appServer).toHaveLength(3);
      expect(onSpawnFailed).not.toHaveBeenCalled();
      expect(onPickupStopped).not.toHaveBeenCalled();
      expect(openQuarantineValues(f.db, "workspaceContainment")).toEqual([]);
      expect(existsSync(join(f.containers.areaPath, "@containment-check"))).toBe(false);
      expect(existsSync(f.appServer[0]!.spec.env.TMPDIR!)).toBe(false);
    });

    it("組を止める理由は、使い捨ての checkout の番地でなく repository の root からの path で skill を名指す(ADR 0379 決定3)", async () => {
      const f = await fixture(vi.fn(), undefined, undefined, undefined, { appServer: answerSkillsFromDisk });
      await commitSkill(f.workspace);

      await f.start(task(f.db));

      const { purpose } = quarantineQuestion(f.db, "workspaceContainment", "codex/work")!;
      expect(purpose).toContain(`Codex still reports these skills enabled: flat (${CODEX_DISK_SKILL}).`);
      expect(purpose).not.toContain("@containment-check");
    });

    it("1段目の間に workspace が公開されても、偽の workspace の Quarantine を立てず、組の理由は origin の道を言う(ADR 0378 決定7)", async () => {
      let publish = () => {};
      const f = await fixture(vi.fn(), undefined, undefined, undefined, {
        appServer: (args, cwds) => {
          if (args.includes("--strict-config") && !cwds.some(thrownAway)) publish();
          return answerSkillsFromDisk(args, cwds);
        },
      });
      await commitSkill(f.workspace);
      f.db.prepare("INSERT INTO workspace_state (name, ref_snapshot, remembered_repo) VALUES ('work', 'stand-in', 'null')").run();
      const origin = await tempDir("tidepool-codex-published-origin-");
      git(origin, "init", "--quiet", "--bare", "--initial-branch=main");
      publish = () => {
        publish = () => {};
        git(f.workspace, "remote", "add", "origin", origin);
        git(f.workspace, "push", "--quiet", "origin", "main");
        writeFileSync(join(f.registry, "workspaces.yaml"), `work:\n  path: ${f.workspace}\n  repo: ${origin}\n`);
        git(f.registry, "add", "-A");
        commitIn(f.registry);
        // 本番の publish と同じく予告して畳む —— 予告のままの行は宣言の無い旧い値も通し、ADR 0378 決定7 の確かめを釘にしない
        announcePublishedRepo(f.db, { name: "work", path: f.workspace, repo: origin });
        assertRememberedRepo(f.db, { name: "work", path: f.workspace, repo: origin }, new Date());
      };

      await f.start(task(f.db));

      expect(openQuarantineValues(f.db, "workspace")).toEqual([]);
      expect(quarantineQuestion(f.db, "workspaceContainment", "codex/work")?.purpose).toContain("If the skill is tracked in the repository: Push the fix to origin's main from your own clone, then answer.");
    });

    it.each([
      ["1段目", () => true],
      ["2段目(使い捨ての checkout)", (cwds: readonly string[]) => cwds.some(thrownAway)],
    ])("skill 検査の%sの途中で registry が読めなくなると、開くのは registry の止まり1枚だけで、task は spawn の失敗にならず todo の元の位置へ戻る(ADR 0444 決定3)", async (_stage, during) => {
      let breakOnce = () => {};
      const f = await onBoard({
        appServer: (args, cwds) => {
          if (args.includes("--strict-config") && during(cwds)) breakOnce();
          return answerSkillsFromDisk(args, cwds);
        },
      });
      await commitSkill(f.workspace);
      breakOnce = () => {
        breakOnce = () => {};
        breakRegistry(f.registry);
      };

      await f.start(f.value);

      expect(f.process.calls).toEqual([]);
      expect(listBoard(f.db).filter((row) => row.type === "question").map((row) => row.title)).toEqual(["registry is unavailable — pickup and landing are stopped"]);
      const events = listEvents(f.db, f.value.id);
      expect(events.filter((event) => event.kind === "pickup_stopped").map((event) => event.payload)).toEqual([
        { kind: "pickup_stopped", quarantine: "registryUnreadable", value: null, reason: expect.stringContaining("tidepool: [unclosed") },
      ]);
      expect(events.map((event) => event.kind)).not.toContain("spawn_failed");
      expect(getTask(f.db, f.value.id)).toMatchObject({ status: "todo", sort_key: f.value.sort_key });
      expect(existsSync(f.appServer[0]!.spec.env.TMPDIR!)).toBe(false);
    });

    it("spawn の経路が登録した組は、作業台の直しを commit して答えると受理され、保護ブランチへ取り込まれる(ADR 0379 決定6、pin G5)", async () => {
      const f = await fixture(vi.fn(), undefined, undefined, undefined, { appServer: answerSkillsFromDisk });
      await commitSkill(f.workspace);
      const named = { name: "work", path: f.workspace };
      await leaveBaseline(f.db, named);
      await f.start(task(f.db));
      const question = quarantineQuestion(f.db, "workspaceContainment", "codex/work")!;
      const workbench = realpathSync(workbenchPath(f.workspacesDir, { workspace: "work" }));
      git(workbench, "rm", "--quiet", "-r", ".agents");
      commitIn(workbench);
      const tip = git(workbench, "rev-parse", "HEAD");

      await submitAnswer(
        {
          db: f.db,
          pollNow() {},
          landing: unusedLanding,
          quarantineChecks: quarantineChecks({ quarantineResolvers: {},
            db: f.db,
            clock: f.clock,
            resolveWorkspace: () => withRememberedRepoCheck(f.db, named, () => f.clock.now(), () => named),
            workspacesDir: f.workspacesDir,
            codexWorkspaceContainment: createCodexWorkspaceCheck({ executable: "/opt/tidepool/bin/codex", codexHome: f.codexHome, call: f.boardCall }),
            containers: f.containers,
          }),
        },
        question,
        ["repaired by hand"],
        undefined,
        () => f.clock.now(),
        "webui",
      );

      expect(getTask(f.db, question.id)?.status).toBe("done");
      expect(git(f.workspace, "rev-parse", "main^2")).toBe(tip);
    }, GIT_FIXTURE_TEST_TIMEOUT);

    it("修理の後に修理前の branch から切った子も task の失敗になり、直した組を止め直さない(ADR 0379 決定4、pin G4)", async () => {
      const f = await onBoard({ taskCheckout: await taskCheckoutWithSkill(), appServer: answerSkillsFromDisk }, (db) => {
        const [child] = humanDecomposeTaskViaWebui(db, task(db), {
          reason: "split the work",
          children: [{ title: "cut after the repair", purpose: "p", completion_criteria: "c" }],
        }, new Date(0));
        return child!;
      });

      await f.start(f.value);

      expect(f.failures).toEqual([expect.objectContaining({ kind: "unhideable-task-skills" })]);
      expect(openQuarantineValues(f.db, "workspaceContainment")).toEqual([]);
    });

    it.each([
      ["Interview の root", interviewRoot],
      ["受験者", pinnedChild],
    ])("%s は保護ブランチに当て直さず、組を登録せず、host の skill が原因でも同じ kind の task の失敗になる(ADR 0379 決定5・帰結、pin G4)", async (_who, pick) => {
      const f = await onBoard({ appServer: answerSkillsList("one-enabled") }, pick);

      await f.start(f.value);

      const message = `the checkout of this Interview task carries skills the board cannot hide from Codex (${G2_PATHS}). An Interview never stops the pair. Recommended: abandon.`;
      expect(f.failures).toEqual([{ error_code: null, message, kind: "unhideable-task-skills" }]);
      expect(f.appServer).toHaveLength(2);
      expect(openQuarantineValues(f.db, "workspaceContainment")).toEqual([]);
      // host の skill が原因でありうるので、Interview だけ retry が残る(ADR 0379 帰結)
      const question = failureQuestion(f.db, f.value.id);
      expect(question.question_items![0]).toMatchObject({ options: ["retry", "abandon"], recommendation: "abandon" });
      expect(question.purpose).toContain(`If the skill is configured on the host, remove it there and answer "retry"; a skill carried by this checkout fails the same way again. `);
      await answerFailure(f, question, "abandon");
      expect(getTask(f.db, question.id)?.status).toBe("done");
      expect(getTask(f.db, f.value.id)?.status).toBe("cancelled");
    });
  });

  it.each([
    ["registry に無い workspace 名(registry drift)", { workspace: "ghost" }, false, { quarantine: "workspace", value: "ghost", reason: "unknown workspace: ghost" }],
    ["registry に無い agent 名(registry drift)", { assignee: "ghost" }, false, { quarantine: "agent", value: "ghost", reason: expect.stringContaining("ghost") }],
    ["盤面の状態パスと重なる workspace", {}, true, { quarantine: "workspace", value: "work", reason: expect.stringContaining("board home (TIDEPOOL_HOME)") }],
  ])("%s は spawn も skill の列挙もせずに quarantine し、spawn_failed ではなく盤面の一撃で todo へ戻す(ADR 0274)", async (_case, fields, overlap, stop) => {
    const onSpawnFailed = vi.fn();
    const onPickupStopped = vi.fn();
    const f = await fixture(onSpawnFailed, undefined, undefined, undefined, {
      onPickupStopped,
      boardState: overlap ? (workspace) => [{ label: "board home (TIDEPOOL_HOME)", path: join(workspace, "board-home") }] : undefined,
    });
    const value = registerTask(f.db, { type: "work", assignee: "codex-agent", workspace: "work", title: "stopped", purpose: "p", completion_criteria: "c", ...fields }, new Date("2026-08-24T00:00:00.000Z"), ...HUMAN_WEBUI);
    expect(f.start(value)).toBeUndefined();

    expect(f.process.calls).toEqual([]);
    expect(f.appServer).toEqual([]);
    expect(onSpawnFailed).not.toHaveBeenCalled();
    expect(onPickupStopped.mock.calls).toEqual([[value.id, sessionId(f.db, value.id), { kind: "pickup_stopped", ...stop }]]);
  });

  it.each([
    ["口が答えを返さない(上限到達)", () => null],
    ["列挙の応答が読めない", (args: readonly string[], cwds: readonly string[]) => (args.includes("--strict-config") ? codexSkillsListAt(cwds, "closed") : { data: [{}] })],
    ["列挙の応答に workspace の entry が無い", (args: readonly string[], cwds: readonly string[]) => (args.includes("--strict-config") ? codexSkillsListAt(cwds, "closed") : { data: [] })],
    ["観測の応答が読めない", (args: readonly string[], cwds: readonly string[]) => (args.includes("--strict-config") ? {} : codexSkillsListAt(cwds))],
    ["観測の応答に workspace の entry が無い", (args: readonly string[], cwds: readonly string[]) => (args.includes("--strict-config") ? { data: [] } : codexSkillsListAt(cwds))],
  ])("skill の列挙・観測の失敗(%s)は spawn_failed を書いて盤面側の一撃を呼び、組の quarantine は立てず spawn しない(ADR 0259 決定6 / ADR 0118)", async (_, appServer) => {
    const calls: Array<[string, { error_code: string | null; message: string }]> = [];
    const f = await fixture((taskId, _sessionId, failure) => calls.push([taskId, failure]), undefined, undefined, undefined, { appServer });
    const value = task(f.db);
    await f.start(value);

    expect(f.process.calls).toEqual([]);
    expect(openQuarantineValues(f.db, "workspaceContainment")).toEqual([]);
    const message = expect.stringMatching(
      /^Codex skills\/list failed while the board enumerated or observed this workspace's skills, so it could not decide or confirm which skills are closed; the worker was not spawned \(no fail-open\): /,
    );
    expect(calls).toEqual([[value.id, { error_code: null, message }]]);
    expect(listEvents(f.db, value.id).find((event) => event.kind === "spawn_failed")?.payload).toEqual({ kind: "spawn_failed", error_code: null, message });
    expect(existsSync(f.appServer[0]!.spec.env.TMPDIR!)).toBe(false);
  });

  /** skill の検査が落ちる pickup に、盤面の本物の一撃(`spawnFailureHandler`)を繋ぐ。`wrap` は一撃の前に盤面を壊す lever。
   *  `calls` は一撃が呼ばれた task。 */
  async function skillCheckFailsOnBoard(wrap: (db: ReturnType<typeof openDb>) => void = () => {}) {
    const slot = new Slot();
    const calls: string[] = [];
    let handler: CodexSessionOptions["onSpawnFailed"] = () => {};
    const f = await fixture(undefined, undefined, undefined, undefined, {
      appServer: () => null,
      board: (taskId, _sessionId, failure, record) => {
        calls.push(taskId);
        wrap(f.db);
        handler(taskId, sessionId(f.db, taskId), failure, record);
      },
    });
    handler = spawnFailureHandler({ db: f.db, clock: f.clock, slot, resolve: undefined, pollNow: () => {} }, f.containers);
    const value = pickupTask(f.db, task(f.db), "codex-agent", f.clock.now())!;
    slot.occupy(value.id, sessionId(f.db, value.id));
    const accept = () => acceptTeardownQuarantine({ db: f.db, clock: f.clock, slot, resolve: undefined, pollNow: () => {} }, value.id);
    const startAndSettle = () =>
      unhandledRejectionsDuring(async () => {
        void f.start(value);
        await vi.waitFor(() => expect(existsSync(f.appServer[0]!.spec.env.TMPDIR!)).toBe(false));
      });
    return { ...f, slot, value, calls, accept, startAndSettle };
  }

  it("skill の検査の失敗の spawn_failed の書き込みが投げたら、その throw を spawn_failed の原因として書き直さず落ちた後始末にする(ADR 0342 決定5・6)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const f = await skillCheckFailsOnBoard();
    // 落とすのは検査の失敗の文面の行だけ —— DB の失敗を原因にした2度目の書き込みは通り、行として見える
    f.db.exec(
      "CREATE TRIGGER fail_spawn_failed BEFORE INSERT ON events " +
        "WHEN NEW.kind = 'spawn_failed' AND json_extract(NEW.payload, '$.message') LIKE 'Codex skills/list failed%' " +
        "BEGIN SELECT RAISE(ABORT, 'spawn_failed write failed'); END",
    );

    const rejections = await f.startAndSettle();

    expect(rejections).toEqual([]);
    expect(listBoard(f.db).filter((t) => t.type === "question").map((q) => q.title)).toEqual([FAILED_TEARDOWN_QUESTION_TITLE]);
    expect(listEvents(f.db, f.value.id).filter((event) => event.kind === "spawn_failed")).toEqual([]);
    expect(f.calls).toEqual([f.value.id]);
  });

  it("観測点の spawn_failed の書き込みが盤面のバグで投げても落ちた後始末になり、受理が1行だけ書く(ADR 0342 決定6 / #2036)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const f = await skillCheckFailsOnBoard();
    f.db.exec("CREATE TRIGGER fail_spawn_failed BEFORE INSERT ON events WHEN NEW.kind = 'spawn_failed' BEGIN SELECT RAISE(ABORT, 'spawn_failed write failed'); END");

    expect(await f.startAndSettle()).toEqual([]);
    expect(listBoard(f.db).filter((t) => t.type === "question").map((q) => q.title)).toEqual([FAILED_TEARDOWN_QUESTION_TITLE]);
    f.db.exec("DROP TRIGGER fail_spawn_failed");
    await f.accept();

    expect(listEvents(f.db, f.value.id).filter((event) => event.kind === "spawn_failed")).toHaveLength(1);
    expect(listBoard(f.db).filter((t) => t.type === "question").map((q) => q.title)).toContain(`worker never started for task: ${f.value.title}`);
  });

  it("skill の検査の失敗で盤面側の一撃の記録が盤面のバグで投げると、落ちた後始末が立ち未処理の reject は出ない(ADR 0342 決定6 / #2036)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const f = await skillCheckFailsOnBoard();
    failTeardownMark(f.db);

    const rejections = await f.startAndSettle();

    expect(rejections).toEqual([]);
    expect(listBoard(f.db).filter((t) => t.type === "question").map((q) => q.title)).toEqual([FAILED_TEARDOWN_QUESTION_TITLE]);
    expect(f.slot.currentTaskId).toBe(f.value.id);
  });

  it("主題 memory の meta-review の spawn では enabled_tools が worker の memory verb を専用 verb で置き換え、complete_task を complete_memory_review に替え、分解の verb を伏せ、普通の task は変わらない(ADR 0122 決定2 / ADR 0278 決定1 / ADR 0301 決定3)", async () => {
    const f = await fixture();
    await f.start(task(f.db));
    await f.start(metaReviewTask(f.db));

    const base = ["get_current_task", "list_agents", "complete_task", "log_decision", "decompose", "escalate", "declare_premise_breach", "continue_decomposition", "redecompose"];
    expect(enabledTools(f.process.calls[0]!.args)).toEqual([...base, "record_knowledge", "define_memory_branch", "browse_memory", "search_memory", "read_memory"]);
    expect(enabledTools(f.process.calls[1]!.args)).toEqual([
      // meta-review は帰り先の無い系譜で、分解の verb も伏せる(ADR 0301 決定3)
      ...base.filter((verb) => !["complete_task", "decompose", "redecompose"].includes(verb)),
      "list_memory_candidates",
      "list_precedents",
      "list_memory_entries",
      "read_memory_entries",
      "list_memory_branches",
      "list_memory_proposals",
      "search_memory_entries",
      "define_memory",
      "fold_memory",
      "move_memory",
      "move_memory_branch",
      "invalidate_memory",
      "propose_memory_change",
      "complete_memory_review",
    ]);
  });

  it("盤面の文面は user turn の先頭に、task 固有の指示は区切りの後に置く —— work / review とも同じ配置(ADR 0124 決定1・2)", async () => {
    const f = await fixture();
    const work = task(f.db, "codex-layer-work");
    const review = registerTask(
      f.db,
      { type: "review", assignee: "codex-agent", workspace: "work", title: "codex-layer-review", purpose: "read the diff", completion_criteria: "findings are filed" },
      new Date("2026-08-24T00:00:00.000Z"),
      ...HUMAN_WEBUI,
    );
    for (const value of [work, review]) await f.start(value);

    for (const [i, value] of [work, review].entries()) {
      const args = f.process.calls[i]!.args;
      const developer = boardText(args);
      // 親の無い review は Authority 節を持たない(ADR 0461 決定1)—— 盤面の文の目印は work の Authority と review の段階の指示(ADR 0468 決定7)
      const boardMarker = value === work ? "## Authority" : "This review is at its first stage";
      expect(developer).toContain("You are the Codex worker.");
      expect(developer).toContain(boardMarker);
      expect(developer).toContain("Board verbs (the tidepool MCP tools) are main-thread only");
      expect(developer).toContain('Spawn subagents with fork_turns: "none"; this session keeps no rollout, so forking the parent thread\'s history always fails.');
      expect(developer).toContain("declare a premise breach");
      expect(developer).not.toContain(value.title);
      expect(developer).not.toContain(value.purpose);
      expect(developer).not.toContain(value.completion_criteria);
      // Board context is user text; the developer override carries no variable prompt.
      expect(developerInstructions(args)).toBe("");

      const prompt = f.process.processes[i]!.stdin.read()!.toString();
      expect(prompt).toContain(`First call get_current_task for task ${value.id}, then complete this task: ${value.title}`);
      expect(prompt).toContain(`Purpose: ${value.purpose}`);
      expect(prompt).toContain(`Completion criteria: ${value.completion_criteria}`);
      expect(prompt.startsWith(developer + "\n\n--- Task ---\n\n")).toBe(true);
      expect(prompt).toContain(boardMarker);
    }
  });

  it("200KiB以上の盤面の文とtaskは記録した順序と区切りで1つのstdinに送り、developer指示は空にする", async () => {
    const large = `開始\n${"魚🐟\n".repeat(40000)}末尾\n\n`;
    const f = await fixture(undefined, undefined, undefined, undefined, { registryFiles: { "agents/codex-agent.md": `---\ndescription: Codex agent\nversion: 1.2.3\nauthority: standard\nprovider: openai\nskills: []\n---\n${large}` } });
    const value = task(f.db, "codex-prompt-record");
    value.purpose = large;
    await f.start(value);
    const spawned = listEvents(f.db, value.id).find((event) => event.kind === "worker_spawned")!;
    const call = f.process.calls[0]!;
    const recorded = new TranscriptStore(f.logDir).readPrompt(value.id, spawned.id)!;
    expect(call.stdin).toBe("pipe");
    expect(recorded.harness).toBe("codex");
    expect(recorded.placement).toEqual({ board: "user", separator: "\n\n--- Task ---\n\n" });
    expect(recorded.board[0]!.text).toBe(large.trimEnd());
    const board = recorded.board.map((part) => part.text).join("");
    expect(f.process.processes[0]!.stdin.read()?.toString()).toBe(`${board}\n\n--- Task ---\n\n${recorded.task}`);
    expect(f.process.processes[0]!.stdin.writableEnded).toBe(true);
    expect(recorded.task).toBe(`First call get_current_task for task ${value.id}, then complete this task: ${value.title}\n\nPurpose: ${large}\nCompletion criteria: ${value.completion_criteria}`);
    expect(developerInstructions(call.args)).toBe("");
    expect(call.args).not.toContain(recorded.task);
    expect(call.args).not.toContain(board);
    const { registry_commit, definition_version } = spawned.payload as Extract<EventPayload, { kind: "worker_spawned" }>;
    expect(recorded.board[0]).toMatchObject({ part: "definition", registry_commit, definition_version });
  });

  it.each([
    ["work", task],
    ["主題 memory の meta-review", metaReviewTask],
    ["主題 routing の meta-review", (db: ReturnType<typeof openDb>) => metaReviewTask(db, "routing")],
    ["Interview の root", interviewRoot],
    ["Interview の pin の子", pinnedChild],
    ["出題済みの Interview の root", posedInterviewRoot],
    ["書き込みの行への異議の修理", writeRepairTask],
    ["memory meta-review の書き込みの行だけへの異議の修理(主題の修理子、ADR 0283 決定3)", (db: ReturnType<typeof openDb>) => judgmentRepairTask(db, new Date("2026-08-24T00:00:00.000Z"), { rows: "write", executor: "codex-agent" })],
    ["memory meta-review の判断の行への異議の修理", (db: ReturnType<typeof openDb>) => judgmentRepairTask(db, new Date("2026-08-24T00:00:00.000Z"), { executor: "codex-agent" })],
    ["memory meta-review の書き込みの行と判断の行への異議の修理", (db: ReturnType<typeof openDb>) => judgmentRepairTask(db, new Date("2026-08-24T00:00:00.000Z"), { rows: "both", executor: "codex-agent" })],
    ["型つきの行を運ばない routing の修理", routingRepairTask],
    ["routing meta-review の判断の行への異議の修理", (db: ReturnType<typeof openDb>) => routingJudgmentRepairTask(db, new Date("2026-08-24T00:00:00.000Z"), { executor: "codex-agent" })],
    ["self RCA", rca("self")],
    ["auditor RCA", rca("auditor")],
    ["meta-review の下の RCA(行の主題を持つ RCA、ADR 0283 追記1)", rca("self", metaReviewTask)],
    ["祖先の cancel の下の RCA", discardedRca],
    ["統合レビュー", integrationReview],
  ] as const)("%s task では、spawn が Codex に宣言する enabled_tools と盤面の server が出す verb が集合として一致する(ADR 0125 決定2)", async (_, register) => {
    // auditor RCA は Auditor の pointer で走る
    const f = await fixture(undefined, undefined, undefined, undefined, { auditorName: "codex-agent" });
    await f.start(register(f.db));
    t = await bootTidepool();
    const client = await mcpClient(t.mcpBaseUrl, register(t.db).id);
    try {
      // 片方は BOARD_VERBS の並び、片方は registerTool の順。どちらの順序も意味を持たない
      const surface = (await client.listTools()).tools.map((tool) => tool.name).sort();
      expect(enabledTools(f.process.calls[0]!.args).sort()).toEqual(surface);
      // ADR 0467 決定3: 直接呼びの応答の上限も同じ集合にだけ —— この task で伏せた verb には付かない
      expect(cappedTools(f.process.calls[0]!.args).sort()).toEqual(surface);
    } finally {
      await client.close();
    }
  });

  // ADR 0450 決定2: GitHub の verb は MCP の面と同じ材料で引き、面に出る verb は enabled_tools に、伏せた事実は spawn の記録に載る
  const GITHUB_AGENT = { "agents/codex-agent.md": "---\ndescription: Codex agent\nversion: 1.2.3\nauthority: standard\nprovider: openai\nskills: []\ngithub_operations:\n  - issue_list\n  - issue_view\n---\nYou are the Codex worker." };
  const GITHUB_REPO = "https://github.com/acme/widget.git";
  const GITHUB_OPERATIONS = ["issue_list", "issue_view"];

  it("GitHub の読みと書き込みの操作を要求する agent の work task でも、spawn が Codex に宣言する enabled_tools と盤面の server が出す verb が集合として一致する(ADR 0125 決定2)", async () => {
    const allOperations = [...GITHUB_OPERATIONS, "issue_create", "issue_comment"];
    const registryFiles = {
      "agents/codex-agent.md": GITHUB_AGENT["agents/codex-agent.md"].replace("  - issue_view\n", "  - issue_view\n  - issue_create\n  - issue_comment\n"),
      "authority/standard.yaml": `guidance: ""\nassignable_to:\n  - "*"\nmerge: external\noutward_ceiling: external_write\n`,
    };
    const f = await fixture(undefined, undefined, undefined, undefined, { registryFiles, repo: GITHUB_REPO, githubIdentity: true });
    await f.start(task(f.db));
    const profile = loadRegistry(f.registry, "purely-local").authority.standard!;
    t = await bootTidepool({
      resolveAuthority: () => profile,
      agentAdmin: { list: () => [{ name: "codex-agent", githubOperations: allOperations } as AgentView] },
      resolveWorkspace: () => ({ name: "work", path: f.workspace, repo: GITHUB_REPO }),
    });
    const client = await mcpClient(t.mcpBaseUrl, task(t.db).id);
    try {
      expect(enabledTools(f.process.calls[0]!.args)).toEqual(expect.arrayContaining(["gh_issue_list", "gh_issue_view", "gh_issue_create", "gh_issue_comment"]));
      expect(enabledTools(f.process.calls[0]!.args).sort()).toEqual((await client.listTools()).tools.map((tool) => tool.name).sort());
    } finally {
      await client.close();
    }
  });

  it.each([
    ["盤面に GitHub 身元が無い", { repo: GITHUB_REPO }, "no_github_identity"],
    ["workspace に宣言の repo が無い", { githubIdentity: true }, "no_declared_repo"],
  ] as const)("%s とき、GitHub の verb を enabled_tools に載せず、伏せた操作と理由を worker_spawned に残し、盤面の文は GitHub の verb を名指さない", async (_, options, reason) => {
    const f = await fixture(undefined, undefined, undefined, undefined, { registryFiles: GITHUB_AGENT, ...options });
    const value = task(f.db);
    await f.start(value);
    const spawned = listEvents(f.db, value.id).find((event) => event.kind === "worker_spawned")!;
    expect(spawned.payload).toMatchObject({ github_operations_hidden: { operations: GITHUB_OPERATIONS, reason } });
    expect(enabledTools(f.process.calls[0]!.args).filter((verb) => verb.startsWith("gh_"))).toEqual([]);
    expect(boardText(f.process.calls[0]!.args)).not.toContain("gh_issue");
    // ADR 0455 決定7: 面に出ない session の文は gh_* を指さない —— 文面は board-prose.test.ts が釘にする(issue #4255)
    expect(boardText(f.process.calls[0]!.args)).not.toContain("gh_*");
  });

  it("GitHub の verb が面に出る agent の盤面の文は、gh_* を名指す(ADR 0455 決定7 / issue #4255)", async () => {
    const f = await fixture(undefined, undefined, undefined, undefined, { registryFiles: GITHUB_AGENT, repo: GITHUB_REPO, githubIdentity: true });
    await f.start(task(f.db));
    expect(boardText(f.process.calls[0]!.args)).toContain("gh_*");
  });

  // 面の交わりは proxied-mcp-domain.test.ts、代理の扉は proxied-mcp.test.ts、文は board-prose.test.ts —— ここは spawn の宣言だけ
  it("代理サーバを付与された agent の spawn は、mcp_servers に代理の URL・付与した tool・承認済みの設定を書き、上流の URL と資格情報をどこにも渡さない(ADR 0327)", async () => {
    const f = await fixture(undefined, undefined, undefined, undefined, {
      registryFiles: {
        "proxied-servers/blender.yaml": "operator: self\ntools:\n  render: read\n  save_file:\n",
        "agents/codex-agent.md": "---\ndescription: Codex agent\nversion: 1.2.3\nauthority: standard\nprovider: openai\nskills: []\nmcp:\n  blender:\n    - render\n    - save_file\n---\nYou are the Codex worker.",
      },
      proxiedEndpoints: () => ({ blender: { url: "http://127.0.0.1:1/upstream-blender", token: "upstream-secret" } }),
    });
    const value = task(f.db);
    await f.start(value);
    const { args, env } = f.process.calls[0]!;
    expect(args.filter((arg) => arg.startsWith("mcp_servers.blender."))).toEqual([
      `mcp_servers.blender.url="http://127.0.0.1:4590/mcp/blender?task=${value.id}"`,
      // authority は read まで —— save_file は面に出ない
      'mcp_servers.blender.enabled_tools=["render","tidepool_read_next"]',
      "mcp_servers.blender.tools.render.output_token_limit=10000",
      "mcp_servers.blender.tools.tidepool_read_next.output_token_limit=10000",
      'mcp_servers.blender.default_tools_approval_mode="approve"',
    ]);
    expect(boardText(args)).toContain("`blender` (`render`)");
    const handed = JSON.stringify([args, env]);
    expect(handed).not.toContain("upstream-secret");
    expect(handed).not.toContain("upstream-blender");
  });

  it("要求の無い agent の spawn は伏せた記録を持たない —— 伏せたのは要求 ∩ 上限が開く操作があるときだけ", async () => {
    const f = await fixture();
    const value = task(f.db);
    await f.start(value);
    expect(listEvents(f.db, value.id).find((event) => event.kind === "worker_spawned")!.payload).not.toHaveProperty("github_operations_hidden");
  });

  it("見える approved の記憶があれば work / review task とも注入節を user turn の盤面部分の末尾に置き(Claude と同じ位置 —— ADR 0157 決定1)、worker_spawned の直後に memory_injected を書く。無ければ節を置かず entries 空で残す(spec #586 C / issue #592)", async () => {
    const f = await fixture(undefined, undefined, undefined, undefined, { repo: declared("work").repo });
    const bare = task(f.db, "codex-no-memory");
    await f.start(bare);
    expect(boardText(f.process.calls[0]!.args)).not.toContain("## Memory");

    recordKnowledge(
      f.db,
      fixtureMemoryWrites(declared),
      { scope: "work", path: "board", title: "Board correctness", text: "Tests guard the board.", author: { activity: "human", name: "human" } },
      "webui",
      new Date("2026-08-24T00:00:00.000Z"),
    );
    const work = task(f.db, "codex-memory");
    const review = registerTask(
      f.db,
      { type: "review", assignee: "codex-agent", workspace: "work", title: "codex-review", purpose: "keep the board correct", completion_criteria: "reviewed" },
      new Date("2026-08-24T00:00:00.000Z"),
      ...HUMAN_WEBUI,
    );
    for (const [i, value] of [work, review].entries()) {
      await f.start(value);
      const { section } = buildMemoryInjection(f.db, value, declared("work"), "codex-agent");
      expect(boardText(f.process.calls[i + 1]!.args).endsWith(`\n\n${section}`)).toBe(true);
    }

    for (const value of [bare, work, review]) {
      const events = listEvents(f.db, value.id);
      const spawned = events.findIndex((e) => e.kind === "worker_spawned");
      expect(events[spawned + 1]?.payload).toMatchObject({ kind: "memory_injected", worker_spawned_event_id: events[spawned]!.id });
    }
    expect(listEvents(f.db, bare.id).find((e) => e.kind === "memory_injected")?.payload).toMatchObject({ entries: [] });
  });

  /** 起動前の skill の検査が app-server に訊いた時に、1度だけ `during` を撃つ fixture。 */
  async function duringTheCheck(during: (db: ReturnType<typeof openDb>) => void) {
    let fire: (() => void) | undefined;
    const f = await fixture(undefined, undefined, undefined, undefined, {
      repo: declared("work").repo,
      appServer: (args, cwds) => {
        fire?.();
        fire = undefined;
        return honestSkillsList(args, cwds);
      },
    });
    fire = () => during(f.db);
    return f;
  }
  const boardKnowledge = (db: ReturnType<typeof openDb>) =>
    recordKnowledge(
      db,
      fixtureMemoryWrites(declared),
      { scope: "work", path: "board", title: "Board correctness", text: "Tests guard the board.", author: { activity: "human", name: "human" } },
      "webui",
      new Date("2026-08-24T00:00:00.000Z"),
    );

  it("起動前の検査の間に無効にした記憶は、worker の user turn にも memory_injected にも載らない(ADR 0544 決定3)", async () => {
    let entry!: number;
    const f = await duringTheCheck((db) => invalidateMemoryEntry(db, { entry_id: entry, reason: "environment" }, HUMAN_ACTOR_ID, "webui", new Date("2026-08-24T00:00:00.000Z")));
    entry = boardKnowledge(f.db).entry_id;
    const value = task(f.db, "codex-invalidated-during-check");

    await f.start(value);

    expect(boardText(f.process.calls[0]!.args)).not.toContain("Board correctness");
    expect(listEvents(f.db, value.id).find((e) => e.kind === "memory_injected")!.payload).toMatchObject({ entries: [] });
  });

  it("meta-review の材料は起動前の検査の後に読む —— 検査の間に変わった記憶が材料の節に載る(ADR 0544 決定3)", async () => {
    const f = await duringTheCheck((db) => void boardKnowledge(db));
    // setup のみ: 窓の上限は登録 event が運ぶので盤面名義で登録し、codex-agent に割り当てる
    registerMetaReview(f.db, "memory", new Date("2026-08-24T00:00:00.000Z"));
    f.db.prepare("UPDATE tasks SET assignee = 'codex-agent' WHERE meta_review_subject IS NOT NULL").run();
    const review = listBoard(f.db).find((value) => value.meta_review_subject === "memory")!;
    expect(buildMetaReviewMaterial(f.db, review.id, declared)!.section).not.toContain('"board"');

    await f.start(getTask(f.db, review.id)!);

    const { section } = buildMetaReviewMaterial(f.db, review.id, declared)!;
    expect(section).toContain('"board"');
    expect(boardText(f.process.calls[0]!.args).endsWith(`\n\n${section}`)).toBe(true);
  });

  // ADR 0405 決定2: 注入の記録は worker_spawned の id を指す —— 書けなければ worker_spawned も残らず、spawn の前の失敗と同じ経路
  it("memory_injected が書けなければ worker_spawned も残らず、process は起きずに spawn_failed へ落ちる", async () => {
    const spawnFailedTaskIds: string[] = [];
    const f = await fixture((taskId) => spawnFailedTaskIds.push(taskId));
    const value = task(f.db);
    failEventInsert(f.db, "memory_injected");

    await f.start(value);

    expect(spawnFailedTaskIds).toEqual([value.id]);
    expect(f.process.calls).toEqual([]);
    expect(listEvents(f.db, value.id).filter((e) => e.kind === "worker_spawned" || e.kind === "spawn_failed").map((e) => e.payload)).toMatchObject([
      { kind: "spawn_failed", message: "memory_injected write failed" },
    ]);
  });

  it("meta_review_material_injected が書けなければ worker_spawned も memory_injected も残らず、process は起きずに spawn_failed へ落ちる(ADR 0405 決定2)", async () => {
    const f = await fixture();
    // setup のみ: 窓の上限は登録 event が運ぶので盤面名義で登録し、codex-agent に割り当てる
    registerMetaReview(f.db, "memory", new Date("2026-08-24T00:00:00.000Z"));
    f.db.prepare("UPDATE tasks SET assignee = 'codex-agent' WHERE meta_review_subject IS NOT NULL").run();
    const review = getTask(f.db, listBoard(f.db).find((value) => value.meta_review_subject === "memory")!.id)!;
    failEventInsert(f.db, "meta_review_material_injected");

    await f.start(review);

    expect(f.process.calls).toEqual([]);
    expect(listEvents(f.db, review.id).at(-1)?.payload).toMatchObject({ kind: "spawn_failed", message: "meta_review_material_injected write failed" });
    expect(listEvents(f.db, review.id).filter((e) => e.kind === "worker_spawned" || e.kind === "memory_injected")).toEqual([]);
  });

  it("worker_spawned は、この spawn に当てはまる欄だけを、走る agent の名義と盤面の時刻で持つ", async () => {
    const f = await fixture();
    const value = task(f.db, "codex-spawned-record");
    await f.start(value);

    const { commit, agents } = loadRegistry(f.registry, "purely-local");
    const spawned = listEvents(f.db, value.id).find((e) => e.kind === "worker_spawned")!;
    expect(spawned).toMatchObject({ actor_id: "codex-agent", origin: "board", created_at: f.clock.now().toISOString() });
    expect(spawned.payload).toEqual({
      kind: "worker_spawned",
      registry_commit: commit,
      definition_version: agents["codex-agent"]!.version,
      provider: "openai",
      model: "gpt-6.1-terra",
      effort: "medium",
      tier_id: 1,
      source: { tier: "board", provider: "only" },
      harness: "codex",
      cli_version: CLI_VERSION,
      skills: { workspace: [], host: [], permitted: [], paths: {}, withheld: [] },
      proxied_tools: null,
    });
  });

  it("Transcript が開けなければ盤面全体の停止へ渡し、process も spawn_failed も無く、記録の器に何も書いていない(ADR 0266 決定4)", async () => {
    const halted = vi.fn();
    const f = await fixture(undefined, undefined, undefined, undefined, { onRecordContainerFailed: halted });
    const value = task(f.db, "codex-no-transcript");
    const unwritable = new RecordContainerError(value.id, join(f.logDir, "x"), "ENOSPC");
    vi.spyOn(f.transcripts, "open").mockImplementation(() => { throw unwritable; });

    await f.start(value);

    expect(halted.mock.calls).toEqual([[value.id, sessionId(f.db, value.id), unwritable]]);
    expect(f.process.calls).toEqual([]);
    expect(readdirSync(f.logDir)).toEqual([]);
    expect(readdirSync(f.containers.areaPath)).toEqual([]);
    expect(readdirSync(f.codexHomesDir)).toEqual([]);
    expect(listEvents(f.db, value.id).map((e) => e.kind).filter((kind) => kind === "worker_spawned" || kind === "spawn_failed")).toEqual(["worker_spawned"]);
  });

  it("meta-review の spawn は主題の材料の節を記憶の節の枠(user turn の盤面部分の末尾)に置き、memory_injected の直後に meta_review_material_injected を書く —— 主題 memory には routing の節が入らず、普通の task には節も記録も無い(Claude と同じ —— ADR 0180 決定2・追記 #1239)", async () => {
    const f = await fixture();
    // setup のみ: 窓の上限は登録 event が運ぶので盤面名義で登録し、codex-agent に割り当てる
    for (const subject of ["memory", "routing"] as const) registerMetaReview(f.db, subject, new Date("2026-08-24T00:00:00.000Z"));
    f.db.prepare("UPDATE tasks SET assignee = 'codex-agent' WHERE meta_review_subject IS NOT NULL").run();
    const reviews = (["memory", "routing"] as const).map((subject) => getTask(f.db, listBoard(f.db).find((value) => value.meta_review_subject === subject)!.id)!);
    const work = task(f.db);
    for (const value of [...reviews, work]) await f.start(value);

    for (const [i, review] of reviews.entries()) {
      const { section } = buildMetaReviewMaterial(f.db, review.id, declared)!;
      expect(boardText(f.process.calls[i]!.args).endsWith(`\n\n${section}`)).toBe(true);
      const events = listEvents(f.db, review.id);
      const spawned = events.findIndex((e) => e.kind === "worker_spawned");
      expect(events.slice(spawned + 1, spawned + 3).map((e) => e.payload)).toMatchObject([
        { kind: "memory_injected" },
        { kind: "meta_review_material_injected", subject: review.meta_review_subject, worker_spawned_event_id: events[spawned]!.id },
      ]);
    }
    expect(boardText(f.process.calls[0]!.args)).not.toContain("## Routing meta-review material");
    expect(boardText(f.process.calls[2]!.args)).not.toContain("meta-review material");
    expect(listEvents(f.db, work.id).map((e) => e.kind)).not.toContain("meta_review_material_injected");
  });

  it("主題つきの meta-review の spawn は指針の節を材料の節と別に、その直前に置き、memory_injected は指針の節の id と token 量を持つ(Claude と同じ —— ADR 0279 決定2)", async () => {
    const f = await fixture();
    const at = new Date("2026-08-24T00:00:00.000Z");
    const { entry_id } = recordBehavior(f.db, declared, humanEntryInput(f.db, { workspace: null, path: "review", title: "Fold duplicates first", text: "x", addressee: "codex-agent" }), "webui", at);
    // setup のみ: 盤面名義で登録し、codex-agent に割り当てる
    registerMetaReview(f.db, "memory", at);
    f.db.prepare("UPDATE tasks SET assignee = 'codex-agent' WHERE meta_review_subject = 'memory'").run();
    const review = getTask(f.db, listBoard(f.db).find((value) => value.meta_review_subject === "memory")!.id)!;
    await f.start(review);

    const guidance = buildMemoryInjection(f.db, review, declared("work"), "codex-agent");
    const { section } = buildMetaReviewMaterial(f.db, review.id, declared)!;
    expect(boardText(f.process.calls[0]!.args).endsWith(`\n\n${guidance.section}\n\n${section}`)).toBe(true);
    expect(listEvents(f.db, review.id).find((e) => e.kind === "memory_injected")?.payload).toMatchObject({
      entries: [{ id: entry_id, version: entry_id }],
      tokens: guidance.tokens,
    });
  });

  it("start の入力が英語の view を持てば memory_injected はその文面を持ち、持たなければ query の欄は無い(Claude と同じ —— ADR 0175)", async () => {
    const f = await fixture();
    const viewed = task(f.db, "codex-view");
    const bare = task(f.db, "codex-bare");
    await f.start(viewed, { view: "Find the attic ladder" });
    await f.start(bare);

    const injected = (id: string) => listEvents(f.db, id).find((e) => e.kind === "memory_injected")!.payload;
    expect(injected(viewed.id)).toMatchObject({ query: { view: "Find the attic ladder" } });
    expect(injected(bare.id)).not.toHaveProperty("query");
  });

  it("Board doctrine は Claude と同じ正本から、委譲先を subagent と訳して届き、Workflow 段落を持たず fork_turns の1文で終わる(ADR 0157 決定2・3)", async () => {
    const f = await fixture();
    await f.start(task(f.db, "codex-doctrine"));
    const developer = boardText(f.process.calls[0]!.args);
    const doctrine = developer.slice(developer.indexOf("## Board doctrine"), developer.indexOf("## Rules of the road"));
    // 文面そのものは tests/board-prose.test.ts が固定する。ここは Codex の語の配線と末尾の1文だけ
    expect(doctrine).toContain(boardDoctrine({ delegate: "a subagent", workflow: false }, { withheld: [], added: [] }));
    expect(developer).not.toContain("Workflow");
    expect(developer).toContain('Spawn subagents with fork_turns: "none"; this session keeps no rollout, so forking the parent thread\'s history always fails.');
  });

  it("Interview の pin の子の user turn の盤面部分には、Claude と同じ分けない doctrine が載る(ADR 0245 決定2)", async () => {
    const f = await fixture();
    await f.start(pinnedChild(f.db));
    const developer = boardText(f.process.calls[0]!.args);
    // 文面そのものは tests/board-prose.test.ts が固定する。ここは task ごとの verb の差し替えの配線だけ
    expect(developer).toContain(boardDoctrine({ delegate: "a subagent", workflow: false }, { withheld: ["decompose", "redecompose", "record_knowledge", "define_memory_branch"], added: [] }));
  });

  it("出題前の Interview の root の user turn の盤面部分には、pose_probe を足した verb の差し替えの doctrine が載る(ADR 0253 決定5)", async () => {
    const f = await fixture();
    await f.start(interviewRoot(f.db));
    expect(boardText(f.process.calls[0]!.args)).toContain(boardDoctrine({ delegate: "a subagent", workflow: false }, { withheld: ["decompose", "redecompose", "complete_task"], added: ["pose_probe"] }));
  });

  it("出題済みの Interview の root の user turn の盤面部分には、分けない doctrine が載り decompose を指す文は載らない(ADR 0247 決定3)", async () => {
    const f = await fixture();
    await f.start(posedInterviewRoot(f.db));
    expect(boardText(f.process.calls[0]!.args)).toContain(boardDoctrine({ delegate: "a subagent", workflow: false }, { withheld: ["decompose", "redecompose", "complete_task"], added: ["complete_interview", "report_broken_probe"] }));
  });

  it("Codex の review には、workspace に前置があってもコマンドの許可リストを並べない —— Codex にはコマンドの層が無い(ADR 0490 決定7)", async () => {
    const f = await fixture(undefined, "\n  review_allowed_commands:\n    - npm test");
    await f.start(reviewTask(f.db));

    expect(boardText(f.process.calls[0]!.args)).not.toContain("Commands that are not read-only are deny-by-default.");
  });

  it("Rules of the road と network egress の行が届き、行は workspace の allowed_domains に従う(ADR 0157 決定1 / ADR 0072 決定4)", async () => {
    const open = await fixture();
    await open.start(task(open.db, "codex-network-open"));
    const opened = boardText(open.process.calls[0]!.args);
    expect(opened).toContain("## Rules of the road");
    expect(opened).toContain("Before any call that ends this session, commit your work");
    expect(opened).toContain("This session may reach only: api.github.com. Do not retry downloads from any other domain.");

    const closed = await fixture(undefined, "");
    await closed.start(task(closed.db, "codex-network-closed"));
    expect(boardText(closed.process.calls[0]!.args)).toContain(
      "This session cannot fetch from any external domain. Do not retry external downloads.",
    );
  });

  it("authority guidance が空文字なら `## Authority` 見出しごと省き、空でなければ置く(issue #488 / ADR 0157 決定1)", async () => {
    const empty = await fixture(undefined, undefined, undefined, undefined, {
      registryFiles: {
        "authority/standard.yaml": `guidance: ""\nassignable_to:\n  - "*"\nmerge: external\noutward_ceiling: read\n`,
      },
    });
    await empty.start(task(empty.db, "codex-empty-guidance"));
    expect(boardText(empty.process.calls[0]!.args)).not.toContain("## Authority");

    const filled = await fixture();
    await filled.start(task(filled.db, "codex-guidance"));
    expect(boardText(filled.process.calls[0]!.args)).toContain("## Authority\n\nPrefer reversible actions.");
  });

  it("work task の Roster は profile の assignable_to から、review task は reviewer の authority と被レビュー task の executor 1名の Roster になる(ADR 0056 / ADR 0157 決定1)", async () => {
    const f = await fixture();
    const at = new Date("2026-08-24T00:00:00.000Z");
    const reviewed = registerTask(
      f.db,
      { type: "work", assignee: "deckhand", workspace: "work", title: "deckhand-work", purpose: "do it", completion_criteria: "done" },
      at,
      ...HUMAN_WEBUI,
    );
    markPickedUp(f.db, reviewed.id, at);
    await f.start(task(f.db, "codex-roster-work"));
    await f.start(registerTask(
      f.db,
      { type: "review", assignee: "codex-agent", parent_id: reviewed.id, title: "codex-roster-review", purpose: "read it", completion_criteria: "reviewed" },
      at,
      ...HUMAN_WEBUI,
    ));

    const work = boardText(f.process.calls[0]!.args);
    expect(work).toContain("## Roster\n\n");
    expect(work).toContain("codex-agent — Codex agent");
    expect(work).toContain("deckhand — General work agent for the tidepool board");

    const review = boardText(f.process.calls[1]!.args);
    expect(review).toContain(
      `## Authority\n\nAssign a repair to the worker in your roster: they executed the task you are reviewing. ${BOARD_TERMS.roster.definition}.\n\n${BOARD_TERMS.authority.definition}.\n\n## Roster\n\ndeckhand — General work agent for the tidepool board\n\n## Board doctrine`,
    );
    expect(review).not.toContain("Prefer reversible actions.");
  });

  it("当事者レビューは当時版の定義を証拠として持ち、節は 定義本文 → authority → roster → doctrine → protocol → 当時版 → Memory の順に並ぶ(ADR 0020 part 4 / ADR 0157 決定1)", async () => {
    const f = await fixture(undefined, undefined, undefined, undefined, { repo: declared("work").repo });
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@e", ...args], { cwd: f.registry }).toString().trim();
    const objectedCommit = git("rev-parse", "main");
    // objected の後に定義が改訂される —— review は現行版で走り、当時版は証拠として読む(ADR 0019)
    await writeFile(
      join(f.registry, "agents", "codex-agent.md"),
      "---\ndescription: Codex agent\nversion: 1.2.4\nauthority: standard\nprovider: openai\nskills: []\n---\nYou are the Codex worker, REFINED after the objected call.",
    );
    git("commit", "-am", "refine codex-agent");

    const at = new Date("2026-08-24T00:00:00.000Z");
    const objected = task(f.db, "codex-objected");
    markPickedUp(f.db, objected.id, at, "codex-agent");
    const spawned = appendEvent(f.db, {
      taskId: objected.id,
      actorId: "codex-agent",
      origin: "board",
      payload: { ...WORKER_SPAWNED, registry_commit: objectedCommit },
      at,
    });
    recordPrompt(f.logDir, objected.id, spawned, [definitionPart("You are the Codex worker.")]);
    const decision = appendEvent(f.db, {
      taskId: objected.id,
      actorId: "codex-agent",
      origin: "board",
      payload: { kind: "decision_logged", line: "chose approach X" },
      at,
    });
    const objection = appendEvent(f.db, {
      taskId: objected.id,
      actorId: "human",
      origin: "webui",
      payload: { kind: "objection_raised", entry_id: decision, comment: "reconsider X", session_id: 1 },
      at,
    });
    recordKnowledge(
      f.db,
      fixtureMemoryWrites(declared),
      { scope: "work", path: "board", title: "Board correctness", text: "Tests guard the board.", author: { activity: "human", name: "human" } },
      "webui",
      at,
    );
    const rca = registerTask(
      f.db,
      { type: "review", assignee: "codex-agent", parent_id: objected.id, title: "codex-rca", purpose: "why X", completion_criteria: "explained", opened_on_event_ids: [objection] },
      at,
      ...HUMAN_WEBUI,
    );
    await f.start(rca);

    const developer = boardText(f.process.calls[0]!.args);
    const { section } = buildMemoryInjection(f.db, rca, declared("work"), "codex-agent");
    const order = [
      "You are the Codex worker, REFINED after the objected call.",
      "## Authority",
      "## Roster\n\ncodex-agent — Codex agent",
      "## Board doctrine",
      "## Rules of the road",
      "## Definition under review",
      section!,
    ].map((heading) => developer.indexOf(heading));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(developer).toContain(`---\n\n${fenced("You are the Codex worker.")}\n\n`);
    expect(developer.endsWith(`\n\n${section}`)).toBe(true);
  });

  it("当事者レビューの当時版には記録した Authority と Roster が入る —— 文面は Claude と共有の boardProse(issue #1741 / ADR 0157 / ADR 0314 決定1)", async () => {
    const f = await fixture();
    const objectedCommit = execFileSync("git", ["rev-parse", "main"], { cwd: f.registry }).toString().trim();
    const at = new Date("2026-08-24T00:00:00.000Z");
    const objected = task(f.db, "codex-objected-1741");
    markPickedUp(f.db, objected.id, at, "codex-agent");
    const spawned = appendEvent(f.db, {
      taskId: objected.id,
      actorId: "codex-agent",
      origin: "board",
      payload: { ...WORKER_SPAWNED, registry_commit: objectedCommit },
      at,
    });
    recordPrompt(f.logDir, objected.id, spawned, [
      definitionPart("You are the Codex worker."),
      { part: "authority", text: "\n\n## Authority\n\nPrefer reversible actions.", source: "profile", profile: "standard" },
      { part: "roster", text: "\n\n## Roster\n\ncodex-agent — Codex agent" },
    ]);
    const decision = appendEvent(f.db, {
      taskId: objected.id,
      actorId: "codex-agent",
      origin: "board",
      payload: { kind: "decision_logged", line: "chose approach X" },
      at,
    });
    const objection = appendEvent(f.db, {
      taskId: objected.id,
      actorId: "human",
      origin: "webui",
      payload: { kind: "objection_raised", entry_id: decision, comment: "reconsider X", session_id: 1 },
      at,
    });
    await f.start(registerTask(
      f.db,
      { type: "review", assignee: "codex-agent", parent_id: objected.id, title: "codex-rca-1741", purpose: "why X", completion_criteria: "explained", opened_on_event_ids: [objection] },
      at,
      ...HUMAN_WEBUI,
    ));

    // 文面そのものは claude-worker.test.ts が釘付けする(ADR 0107 決定3)。ここは記録した盤面部分に届くことだけ
    const developer = boardText(f.process.calls[0]!.args);
    expect(developer).toContain("The Authority below came from the registry's authority profile standard.");
    expect(developer).toContain(fenced("## Roster\n\ncodex-agent — Codex agent"));
  });

  it("work / review task の worker_spawned は、盤面が選んだ候補の段の id を持つ(ADR 0210 決定1)", async () => {
    const f = await fixture();
    for (const value of [task(f.db, "codex-tier-work"), metaReviewTask(f.db)]) {
      recordCheckoutAtWorkspace(f.db, value, { dir: f.registry, mode: "purely-local" }, "work", tmpdir());
      await f.worker.start(value, sessionId(f.db, value.id), { provider: "openai", model: "gpt-6-astra", effort: "high", tier_id: 3, source: { tier: "task", provider: "rank" } });
      expect(listEvents(f.db, value.id).find((event) => event.kind === "worker_spawned")?.payload).toMatchObject({ tier_id: 3 });
    }
  });

  it("盤面が順位で選んだ openai の設定を渡されれば、anthropic を先頭に持つ agent でも codex で走る(#544 の demo —— spawn 側の再解決は順位1位の anthropic を返して拒否になる)", async () => {
    const f = await fixture();
    const value = task(f.db, "codex-carried-setting");
    recordCheckoutAtWorkspace(f.db, value, { dir: f.registry, mode: "purely-local" }, "work", tmpdir());
    await f.worker.start(value, sessionId(f.db, value.id), {
      provider: "openai",
      model: "gpt-6-astra",
      effort: "high",
      tier_id: 1, source: { tier: "task", provider: "rank" },
    });
    expect(f.process.calls[0]!.args).toEqual(
      expect.arrayContaining(["-m", "gpt-6-astra"]),
    );
    expect(
      listEvents(f.db, value.id).find((event) => event.kind === "worker_spawned")?.payload,
    ).toMatchObject({
      provider: "openai",
      model: "gpt-6-astra",
      source: { tier: "task", provider: "rank" },
      harness: "codex",
    });
  });

  it("the spawned Board-owned hook denies a Tidepool MCP call carrying an agent_id and fails closed", async () => {
    const f = await fixture();
    await f.start(task(f.db, "codex-hook"));
    const env = f.process.calls[0]!.env;
    const hook = join(f.codexHome, "tidepool-hooks", "main-thread-mcp.mjs");
    const invoke = (input: unknown) =>
      execFileSync(process.execPath, [hook], {
        env,
        input: typeof input === "string" ? input : JSON.stringify(input),
        encoding: "utf8",
      });
    const denied = { hookSpecificOutput: { permissionDecision: "deny" } };

    // subagent の呼び出しには必ず agent_id が載る。main thread では key ごと出ない(ADR 0130 決定1)
    expect(JSON.parse(invoke({
      hook_event_name: "PreToolUse",
      agent_id: "agent-1",
      tool_name: "mcp__tidepool__complete_task",
    }))).toMatchObject(denied);
    expect(invoke({
      hook_event_name: "PreToolUse",
      tool_name: "mcp__tidepool__complete_task",
    })).toBe("");
    // 門が選ぶのは盤面 verb だけ —— subagent の他の tool は素通しする
    expect(invoke({
      hook_event_name: "PreToolUse",
      agent_id: "agent-1",
      tool_name: "shell",
    })).toBe("");
    // 空の agent_id も subagent の識別子 —— 真偽ではなく key の有無で見る
    expect(JSON.parse(invoke({
      hook_event_name: "PreToolUse",
      agent_id: "",
      tool_name: "mcp__tidepool__complete_task",
    }))).toMatchObject(denied);
    // 執行されない門は fail-open にしない: 解釈できない入力はすべて deny
    expect(JSON.parse(invoke("not-json"))).toMatchObject(denied);
    expect(JSON.parse(invoke({ hook_event_name: "SessionStart" }))).toMatchObject(denied);
  });

  it("the spawned ledger hook appends the hook input as one line, and denies a PreToolUse it cannot record (ADR 0452 決定3 / ADR 0469 決定1)", async () => {
    const f = await fixture();
    await f.start(task(f.db, "codex-ledger-hook"));
    const env = f.process.calls[0]!.env;
    const hook = join(f.codexHome, "tidepool-hooks", "ledger.mjs");
    const invoke = (ledger: string, input: unknown) =>
      execFileSync(process.execPath, [hook, ledger], { env, input: JSON.stringify(input, null, 2), encoding: "utf8" });
    const pre = { hook_event_name: "PreToolUse", tool_name: "collaborationspawn_agent", tool_input: { task_name: "a" } };
    const stop = { hook_event_name: "SubagentStop", agent_id: "agent-1" };

    const ledger = join(f.codexHome, "tidepool-ledgers", "1.jsonl");
    expect(invoke(ledger, pre)).toBe("");
    expect(invoke(ledger, stop)).toBe("");
    expect(readFileSync(ledger, "utf8")).toBe(`${JSON.stringify(pre)}\n${JSON.stringify(stop)}\n`);

    // 書けない台帳(親が通常のファイル): 子の操作の PreToolUse は拒む。止められない event は何も返さない
    const unwritable = join(ledger, "under-a-file.jsonl");
    expect(JSON.parse(invoke(unwritable, pre))).toMatchObject({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny" } });
    expect(invoke(unwritable, stop)).toBe("");
    // PostToolUse も止めない —— Hook の台帳に書けなかった呼び出しは stdout の側が拾う(ADR 0469 決定1)
    expect(invoke(unwritable, { hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "ls" }, tool_response: "a\n" })).toBe("");
  });

  it("the spawned ledger hook records a subagent's PreModelRequest and not the parent's (ADR 0547 決定3)", async () => {
    const f = await fixture();
    await f.start(task(f.db, "codex-model-request-hook"));
    const ledger = join(f.codexHome, "tidepool-ledgers", "1.jsonl");
    const invoke = (path: string, input: unknown) =>
      execFileSync(process.execPath, [join(f.codexHome, "tidepool-hooks", "ledger.mjs"), path], { env: f.process.calls[0]!.env, input: JSON.stringify(input), encoding: "utf8" });
    const parent = { hook_event_name: "PreModelRequest", turn_id: "t" };
    const child = { ...parent, agent_id: "agent-1" };

    expect(invoke(ledger, parent)).toBe("");
    expect(existsSync(ledger)).toBe(false);
    expect(invoke(ledger, child)).toBe("");
    expect(readFileSync(ledger, "utf8")).toBe(`${JSON.stringify(child)}\n`);
    expect(invoke(join(ledger, "under-a-file.jsonl"), child)).toBe("");
  });

  it("every ledger hook of a spawned session carries the session's limit, and at that size the hook writes no more and denies a PreToolUse (ADR 0477 決定3)", async () => {
    const f = await fixture();
    const open = vi.spyOn(f.transcripts, "open");
    await f.start(task(f.db, "codex-ledger-limit"));
    const { args, env } = f.process.calls[0]!;
    const commands = args.join("\n").match(/'[^'"]*ledger\.mjs' '[^']+\.jsonl'[^"]*/g)!;
    expect(commands.length).toBeGreaterThan(0);
    expect(commands.filter((command) => !/ '\d+'$/.test(command))).toEqual([]);
    const { limit } = open.mock.results[0]!.value;
    expect(commands.filter((command) => !command.endsWith(` '${limit}'`))).toEqual([]);

    const ledger = join(f.codexHome, "tidepool-ledgers", "limited.jsonl");
    const invoke = (event: string) => execFileSync(process.execPath, [join(f.codexHome, "tidepool-hooks", "ledger.mjs"), ledger, "30"], { env, input: JSON.stringify({ hook_event_name: event }), encoding: "utf8" });
    expect(invoke("PreToolUse")).toBe(""); // 届く前の1行は、上限を越えても書かれる
    const atLimit = readFileSync(ledger, "utf8");
    expect(atLimit.length).toBeGreaterThanOrEqual(30);

    const { hookSpecificOutput } = JSON.parse(invoke("PreToolUse"));
    expect(hookSpecificOutput.permissionDecision).toBe("deny");
    // worker に上限を言わない(spec #4472 の user story 35)
    expect(hookSpecificOutput.permissionDecisionReason).not.toMatch(/limit|30/);
    expect(invoke("PostToolUse")).toBe("");
    expect(readFileSync(ledger, "utf8")).toBe(atLimit);
  });

  it.each(["subagent", "hook"] as const)("the %s ledger sits under no root the worker's permission profile can write (ADR 0452 決定5 / ADR 0469 決定2)", async (kind) => {
    const f = await fixture();
    const value = task(f.db, "codex-ledger-place");
    await f.start(value);
    const spawnedId = listEvents(f.db, value.id).find((event) => event.kind === "worker_spawned")!.id;
    const ledger = kind === "subagent"
      ? join(f.codexHome, "tidepool-ledgers", `${value.id}.${sessionId(f.db, value.id)}.jsonl`)
      : join(f.logDir, `${value.id}.${spawnedId}.hooks.jsonl`);
    const writable = writableRoots(f.process.calls[0]!.args, "tidepool-work");

    expect(writable).toContain(f.workspace);
    expect(writable.filter((root) => root.startsWith("/") && (ledger === root || ledger.startsWith(`${root}/`)))).toEqual([]);
  });

  it("normalizes a successful Codex JSONL fixture into the durable session event", async () => {
    const f = await fixture();
    const value = task(f.db, "codex-success");
    await f.start(value);

    const jsonl = readFileSync(new URL("fixtures/codex-success.jsonl", import.meta.url), "utf8");
    f.process.processes[0]!.stdout.write(jsonl);
    f.process.emitExit(0, null);

    const exited = listEvents(f.db, value.id).find((event) => event.kind === "worker_exited");
    expect(exited?.payload).toMatchObject({
      kind: "worker_exited",
      exit_code: 0,
      signal: null,
      output_closed: true,
      turn_ran: true,
      usage: {
        input_tokens: 93,
        output_tokens: 30,
        cache_read_tokens: 20,
        cache_creation_tokens: 7,
        estimated_cost_usd: null,
      },
    });
    // 観測していない印と読めなかった印は起動時の復旧だけが書く(ADR 0315 決定2 / ADR 0432 決定1)
    expect(exited?.payload).not.toHaveProperty("exit_observed");
    expect(exited?.payload).not.toHaveProperty("stream_read");
    const spawned = listEvents(f.db, value.id).find((event) => event.kind === "worker_spawned")!;
    // transcript は盤面側の器への pipe なので、ファイルに届くのは非同期(ADR 0149)
    await vi.waitFor(() =>
      expect(readFileSync(join(f.logDir, `${value.id}.${spawned.id}.stream.jsonl`), "utf8")).toBe(jsonl),
    );
  });

  it("Codex 経路の session の終わりに transcript を Precedent に投影する —— worker_exited が記録され書き込みが閉じたあと(ADR 0083 追記10)", async () => {
    const f = await fixture();
    const value = task(f.db, "codex-precedent");
    await f.start(value);
    f.process.processes[0]!.stdout.write(
      readFileSync(new URL("fixtures/worker-session-codex-0.147.0.stream.jsonl", import.meta.url), "utf8"),
    );
    f.process.processes[0]!.stdout.end();
    f.process.emitExit(0, null);

    const episode = await vi.waitFor(() => {
      const [found] = listEpisodes(f.db, { workspace: "work", agent: "codex-agent" });
      expect(found).toBeDefined();
      return found!;
    });
    const events = listEvents(f.db, value.id);
    expect(episode.workerSpawnedEventId).toBe(events.find((e) => e.kind === "worker_spawned")!.id);
    expect(episode.extractorVersion).toBe(EXTRACTOR_VERSION);
    // exit の事実は投影の入力 —— worker_exited を書いたあとに投影している証拠
    expect(episode.workerExitedEventId).toBe(events.find((e) => e.kind === "worker_exited")!.id);
  });

  it("Codex 経路の session の終わりの投影は、transcript の隣の Hook の台帳も読み、stdout に無い呼び出しを台帳の行を指す行動行にする(ADR 0469 決定2・3)", async () => {
    const f = await fixture();
    const value = task(f.db, "codex-hook-ledger-projection");
    await f.start(value);
    const spawnedId = listEvents(f.db, value.id).find((e) => e.kind === "worker_spawned")!.id;
    const dropped = { cwd: f.workspace, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "mkdir sub/x" }, tool_use_id: "exec-1" };
    writeFileSync(join(f.logDir, `${value.id}.${spawnedId}.hooks.jsonl`), `${JSON.stringify(dropped)}\n`);
    f.process.processes[0]!.stdout.end();
    f.process.emitExit(0, null);

    const episode = await vi.waitFor(() => {
      const [found] = listEpisodes(f.db, { workspace: "work", agent: "codex-agent" });
      expect(found).toBeDefined();
      return found!;
    });
    expect(episode.actions.map((a) => [a.tool, a.args, a.failed, a.transcriptRef])).toEqual([["command_execution", "mkdir sub/x", true, "hooks:1"]]);
  });

  it("Codex 経路の session の Episode の投影待ちは transcript を開いた時点から立ち、投影の決着で外れる(issue #2570)", async () => {
    const f = await fixture();
    const value = task(f.db, "codex-projection-pending");
    await f.start(value);
    const spawnedId = listEvents(f.db, value.id).find((e) => e.kind === "worker_spawned")!.id;
    expect(projectionPending(f.db, spawnedId)).toBe(true);

    f.process.processes[0]!.stdout.end();
    f.process.emitExit(0, null);
    // worker_exited を書いた後も、transcript の書き込みストリームが閉じて投影が決着するまでは立ったまま
    expect(listEvents(f.db, value.id).some((e) => e.kind === "worker_exited")).toBe(true);
    expect(projectionPending(f.db, spawnedId)).toBe(true);
    await vi.waitFor(() => expect(listEpisodes(f.db, { workspace: "work", agent: "codex-agent" })).toHaveLength(1));

    expect(projectionPending(f.db, spawnedId)).toBe(false);
  });

  // ADR 0344 決定1: 投影は transcript の close の後に走る —— fixture の後片付けは記録の dir を消す前にその決着を待つ(#3414)
  it("fixture の後片付けは子の exit を撃ってから投影の決着を待ち、その後で記録の dir を消す", async () => {
    // 先に積んだ hook は後に走る —— fixture の後片付けが全部済んでから、待ちが撃たれたことを確かめる
    let waited = false;
    onTestFinished(() => expect(waited).toBe(true));
    const f = await fixture();
    const value = task(f.db, "codex-settle-order");
    await f.start(value);
    const spawnedId = listEvents(f.db, value.id).find((e) => e.kind === "worker_spawned")!.id;
    const untilSettled = f.transcripts.untilSettled.bind(f.transcripts);
    vi.spyOn(f.transcripts, "untilSettled").mockImplementation(async (db) => {
      expect(f.process.processes[0]!.stdout.writableEnded).toBe(true);
      await untilSettled(db);
      expect(projectionPending(f.db, spawnedId)).toBe(false);
      expect(existsSync(f.logDir)).toBe(true);
      waited = true;
    });
  });

  it("stderr を <taskId>.<worker_spawned の event id>.stderr.log として stream.jsonl の隣に全量保存する(ADR 0149)", async () => {
    const f = await fixture();
    const value = task(f.db, "codex-stderr");
    await f.start(value);
    f.process.processes[0]!.stderr.write("Error: not logged in\n");
    f.process.processes[0]!.stderr.end();

    const spawned = listEvents(f.db, value.id).find((event) => event.kind === "worker_spawned")!;
    await vi.waitFor(() =>
      expect(readFileSync(join(f.logDir, `${value.id}.${spawned.id}.stderr.log`), "utf8")).toBe(
        "Error: not logged in\n",
      ),
    );
  });

  it("does not infer OpenAI auth quarantine from Codex JSONL prose", async () => {
    const f = await fixture();
    const value = task(f.db, "codex-auth");
    await f.start(value);
    f.process.processes[0]!.stdout.write(
      readFileSync(new URL("fixtures/codex-auth-failure.jsonl", import.meta.url), "utf8"),
    );
    f.process.emitExit(1, null);

    expect(openQuarantineValues(f.db, "providerAuth")).toEqual([]);
    expect(listEvents(f.db, value.id).find((event) => event.kind === "worker_exited")?.payload).toMatchObject({
      kind: "worker_exited",
      exit_code: 1,
      usage: null,
    });
  });

  it("records an ordinary nonzero exit and a successful exit with missing usage without inventing usage", async () => {
    for (const [id, code, stderr] of [
      ["codex-failed", 2, "model unavailable\n"],
      ["codex-missing-usage", 0, ""],
    ] as const) {
      const f = await fixture();
      const value = task(f.db, id);
      await f.start(value);
      f.process.processes[0]!.stderr.write(stderr);
      f.process.emitExit(code, null);

      expect(listEvents(f.db, value.id).find((event) => event.kind === "worker_exited")?.payload).toMatchObject({
        kind: "worker_exited",
        exit_code: code,
        signal: null,
        stderr_tail: stderr.trim() || null,
        usage: null,
      });
    }
  });

  /** stdout に event を流して exit し、worker_exited の payload を読む(ADR 0188 / 0189)。 */
  async function exitedAfter(id: string, events: object[]): Promise<Record<string, unknown>> {
    const f = await fixture();
    const value = task(f.db, id);
    await f.start(value);
    f.process.processes[0]!.stdout.write(events.map((event) => `${JSON.stringify(event)}\n`).join(""));
    f.process.emitExit(1, null);
    return listEvents(f.db, value.id).find((event) => event.kind === "worker_exited")!.payload as Record<string, unknown>;
  }
  const reportedErrorAfter = async (id: string, events: object[]) => (await exitedAfter(id, events)).reported_error;
  const lastMessageAfter = async (id: string, events: object[]) => (await exitedAfter(id, events)).last_message;
  const said = (text: string) => ({ type: "item.completed", item: { id: "item_0", type: "agent_message", text } });

  // issue #2410: Codex の usage は input_tokens をキャッシュ外の入力に写す。欠けた欄と負の引き算は欠測(null)
  it("0.147.0 の実物の turn.completed から、cache 読み・cache 書きを引いたキャッシュ外の input_tokens を書く", async () => {
    const line = readFileSync(new URL("fixtures/worker-session-codex-0.147.0.stream.jsonl", import.meta.url), "utf8")
      .split("\n")
      .find((text) => text.includes('"turn.completed"'))!;
    expect((await exitedAfter("codex-usage-0147", [JSON.parse(line)])).usage).toMatchObject({
      input_tokens: 17_375,
      output_tokens: 584,
      cache_read_tokens: 79_616,
      cache_creation_tokens: 0,
      estimated_cost_usd: null,
    });
  });

  it("cache_write_input_tokens が無い turn.completed の usage は 0 で埋めず欠測(null)", async () => {
    const completed = { type: "turn.completed", usage: { input_tokens: 120, cached_input_tokens: 20, output_tokens: 30 } };
    expect((await exitedAfter("codex-usage-no-cache-write", [completed])).usage).toBeNull();
  });

  it("cached + cache_write が input を超える turn.completed の usage は負にも 0 にも丸めず欠測(null)", async () => {
    const completed = { type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 8, cache_write_input_tokens: 3, output_tokens: 1 } };
    expect((await exitedAfter("codex-usage-negative", [completed])).usage).toBeNull();
  });

  // issue #2426: usage の報告を受け取らなかった codex は Usage::default()(全欄 0)を書く
  it("全欄 0 の turn.completed の usage は消費 0 の計測値にせず欠測(null)", async () => {
    const completed = { type: "turn.completed", usage: { input_tokens: 0, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 0 } };
    expect((await exitedAfter("codex-usage-zero", [completed])).usage).toBeNull();
  });

  it("turn.failed の error.message を入れ子の JSON も解かず逐語で reported_error に載せる(ADR 0188 / #1256)", async () => {
    const message =
      '{"type":"error","status":400,"error":{"type":"invalid_request_error","message":"The \'gpt-4\' model is not supported when using Codex with a ChatGPT account."}}';
    expect(await reportedErrorAfter("codex-turn-failed", [{ type: "turn.failed", error: { message } }])).toBe(message);
  });

  it("error event だけで turn.failed の無い exit は reported_error null —— 再試行の文で代用しない(ADR 0188 決定3)", async () => {
    expect(
      await reportedErrorAfter("codex-error-only", [{ type: "error", message: "Reconnecting... 1/5", will_retry: true }]),
    ).toBeNull();
  });

  it("turn.failed が2つあれば最後の message を載せる(ADR 0188)", async () => {
    expect(
      await reportedErrorAfter("codex-turn-failed-twice", [
        { type: "turn.failed", error: { message: "first" } },
        { type: "turn.failed", error: { message: "second" } },
      ]),
    ).toBe("second");
  });

  it("agent_message が2つあれば最後の text を last_message に載せ、空の text は前の発話を残す(ADR 0189)", async () => {
    expect(
      await lastMessageAfter("codex-two-messages", [
        said("first"),
        { type: "item.completed", item: { id: "item_1", type: "command_execution", command: "ls" } },
        said("second"),
        said(""),
      ]),
    ).toBe("second");
  });

  it("マルチバイト文字の途中で割れた stdout からも last_message が化けずに載る(#1298)", async () => {
    const f = await fixture();
    const value = task(f.db, "codex-stdout-mb");
    await f.start(value);
    const bytes = Buffer.from(`${JSON.stringify(said("認証エラー"))}\n`);
    const cut = bytes.indexOf(Buffer.from("証")) + 1;
    f.process.processes[0]!.stdout.write(bytes.subarray(0, cut));
    f.process.processes[0]!.stdout.write(bytes.subarray(cut));
    f.process.emitExit(1, null);
    expect(listEvents(f.db, value.id).find((event) => event.kind === "worker_exited")?.payload).toMatchObject({
      last_message: "認証エラー",
    });
  });

  it("agent_message の無い exit は last_message null(ADR 0189)", async () => {
    expect(await lastMessageAfter("codex-no-message", [{ type: "turn.completed", usage: {} }])).toBeNull();
  });

  it("spawn 自体の失敗(syscall が \"spawn\" で始まる)は盤面側の一撃を呼び、spawn 族でない error は呼ばず spawn_failed も書かない(ADR 0118)", async () => {
    const calls: Array<[string, { error_code: string | null; message: string }]> = [];
    const f = await fixture((taskId, _sessionId, failure) => calls.push([taskId, failure]));
    const value = task(f.db, "codex-spawn-enoent");
    await f.start(value);

    f.process.emitError(Object.assign(new Error("kill EPERM"), { code: "EPERM", syscall: "kill" }));
    expect(calls).toEqual([]);
    expect(listEvents(f.db, value.id).some((e) => e.kind === "spawn_failed")).toBe(false);
    f.process.emitError(Object.assign(new Error("spawn codex ENOENT"), { code: "ENOENT", syscall: "spawn codex" }));
    expect(calls).toEqual([[value.id, { error_code: "ENOENT", message: "spawn codex ENOENT" }]]);
  });

  it("spawn_failed の書き込みが rollback したら記録済みと読まず、同じ経路がもう1度来れば書き直す(ADR 0342 決定5)", async () => {
    const calls: string[] = [];
    const f = await fixture((taskId) => calls.push(taskId));
    const value = task(f.db, "codex-spawn-failed-rollback");
    await f.start(value);
    f.db.exec(
      "CREATE TRIGGER fail_spawn_failed BEFORE INSERT ON events WHEN NEW.kind = 'spawn_failed' " +
        "BEGIN SELECT RAISE(ABORT, 'spawn_failed write failed'); END",
    );
    const enoent = () => Object.assign(new Error("spawn codex ENOENT"), { code: "ENOENT", syscall: "spawn codex" });

    expect(() => f.process.emitError(enoent())).toThrow("spawn_failed write failed");
    expect(calls).toEqual([]);
    f.db.exec("DROP TRIGGER fail_spawn_failed");
    f.process.emitError(enoent());

    expect(listEvents(f.db, value.id).filter((e) => e.kind === "spawn_failed")).toHaveLength(1);
    expect(calls).toEqual([value.id]);
  });

  it("root の exit は強制回収を撃ったあとで、盤面側の一撃に exit code / signal / stderr 末尾を渡す —— この fixture は書く step を撃ってから観測する(ADR 0145 / ADR 0342 決定6)", async () => {
    const calls: Array<[string, WorkerExit, { exitedRecorded: boolean; forced: boolean }]> = [];
    const f = await fixture(undefined, undefined, (taskId, exit) =>
      calls.push([taskId, exit, {
        exitedRecorded: listEvents(f.db, taskId).some((e) => e.kind === "worker_exited"),
        forced: f.process.killed.includes("SIGKILL"),
      }]),
    );
    const value = task(f.db, "codex-exit-without-report");
    await f.start(value);
    f.process.processes[0]!.stderr.write("boom\n");
    f.process.emitExit(null, "SIGSEGV");

    expect(calls).toEqual([
      [value.id, { exit_code: null, signal: "SIGSEGV", stderr_tail: "boom", reported_error: null, last_message: null }, { exitedRecorded: true, forced: true }],
    ]);
  });

  it("非ゼロ終了は Codex でもコマンドの名前を入れた1行を log に残す", async () => {
    const f = await fixture();
    await f.start(task(f.db));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    onTestFinished(() => errorSpy.mockRestore());

    f.process.emitExit(1, null);

    expect(errorSpy).toHaveBeenCalledWith("[worker] codex exited with 1");
  });

  it("delivers graceful stop to the retained Codex root and records the signaled exit", async () => {
    const f = await fixture();
    const value = task(f.db, "codex-killed");
    await f.start(value);

    f.worker.gracefulStop(value.id);
    f.process.emitExit(null, "SIGINT");

    // 畳み込み停止の SIGINT のあと、root の exit を観測した盤面が容器を強制回収する
    // (ADR 0109 決定4)。passthrough の器ではそれが既に終わった子への SIGKILL に
    // なるが、実機構では「容器に残るものを畳む」操作であり、adapter は signal を
    // 選んでいない(ADR 0099 決定2)。
    expect(f.process.killed).toEqual(["SIGINT", "SIGKILL"]);
    expect(listEvents(f.db, value.id).find((event) => event.kind === "worker_exited")?.payload).toMatchObject({
      kind: "worker_exited",
      exit_code: null,
      signal: "SIGINT",
      usage: null,
    });
  });

  it("stdinの早期切断はexit0でも既存の報告なき終了の失敗と回収を通し、CLIの逐語を保つ", async () => {
    const onExit = vi.fn();
    const f = await fixture(undefined, undefined, undefined, undefined, { exitBoard: onExit });
    const value = pickupTask(f.db, task(f.db), "codex-agent", f.clock.now())!;
    const slot = new Slot();
    slot.occupy(value.id, sessionId(f.db, value.id));
    const watchdog = startWatchdog({ db: f.db, clock: f.clock, slot, worker: f.worker, containers: f.containers, pollNow: () => {}, config: { timeLimits: {}, grace: 0 } });
    onTestFinished(watchdog.stop);
    onExit.mockImplementation(watchdog.onWorkerExited);
    await f.start(value);
    expect(() => f.process.processes[0]!.stdin.emit("error", new Error("broken pipe"))).not.toThrow();
    expect(f.process.killed).toContain("SIGKILL");
    f.process.emitExit(0, null);
    expect(listEvents(f.db, value.id).find((e) => e.kind === "worker_exited")!.payload).toMatchObject({ exit_code: 0, reported_error: null });
    expect(listBoard(f.db).find((task) => task.type === "question")?.title).toBe(`worker exited without reporting: ${value.title}`);
    expect(getTask(f.db, value.id)?.status).not.toBe("done");
    expect(existsSync(f.process.calls[0]!.env.TMPDIR!)).toBe(false);
  });

  it("worker の exit(0 / 非0 / signal)の後、TMPDIR が指した task の一時ディレクトリと身元の global config の dir は残らない(issue #705 / ADR 0515 決定1)", async () => {
    const f = await fixture();
    const exits = [[0, null], [2, null], [null, "SIGKILL"]] as const;
    for (const [i] of exits.entries()) await f.start(task(f.db, `codex-exit-${i}`));
    const sessionDirs = f.process.calls.flatMap((call) => [call.env.TMPDIR!, dirname(call.env.GIT_CONFIG_GLOBAL!)]);
    expect(sessionDirs.every((dir) => existsSync(dir))).toBe(true);

    exits.forEach(([code, signal], i) => f.process.emitExitAt(i, code, signal));
    expect(sessionDirs.filter((dir) => existsSync(dir))).toEqual([]);
  });

  it("worker が task の一時ディレクトリに 0555 の親と中身のあるディレクトリを残しても、exit の後それは残らない(ADR 0486 決定2)", async () => {
    const f = await fixture();
    await f.start(task(f.db));
    const taskTemp = f.process.calls[0]!.env.TMPDIR!;
    leaveReadOnlyFixture(taskTemp);

    f.process.emitExit(0, null);
    expect(existsSync(taskTemp)).toBe(false);
  });

  it("spawn の失敗(exit が来ないことがある)の後も、task の一時ディレクトリは残らない(issue #705)", async () => {
    const f = await fixture();
    await f.start(task(f.db));
    const taskTemp = f.process.calls[0]!.env.TMPDIR!;

    f.process.emitError(Object.assign(new Error("spawn codex ENOENT"), { code: "ENOENT", syscall: "spawn codex" }));
    expect(existsSync(taskTemp)).toBe(false);
  });

  it("skill を閉じたあと spawn が同期で投げたら、spawn_failed を書いて盤面側の一撃を呼び、task の一時ディレクトリは残らない(ADR 0149 決定6 / issue #705)", async () => {
    const calls: Array<[string, { error_code: string | null; message: string }]> = [];
    const f = await fixture((taskId, _sessionId, failure) => calls.push([taskId, failure]), undefined, undefined, () => {
      throw new Error("spawn blew up");
    });
    const value = task(f.db);

    await f.start(value);
    expect(calls).toEqual([[value.id, { error_code: null, message: "spawn blew up" }]]);
    expect(listEvents(f.db, value.id).find((event) => event.kind === "spawn_failed")?.payload).toMatchObject({ message: "spawn blew up" });
    expect(readdirSync(f.containers.areaPath)).toEqual([]);
  });

  it("spawn までの同期の失敗が区画の尽きたことによるなら、盤面側の一撃が呼ばれる前に取り分の当たりとして観測される(ADR 0477 決定6)", async () => {
    const containers = areaFullAtSpawn();
    const hits: unknown[] = [];
    const f = await fixture(undefined, undefined, undefined, undefined, {
      containers,
      board: (_taskId, session, failure) => hits.push([failure, containers.observeAllotmentHit(String(session))]),
    });

    await f.start(task(f.db));

    expect(hits).toEqual([[{ error_code: "ENOSPC", message: "ENOSPC: no space left on device" }, expect.objectContaining({ resource: expect.any(String) })]]);
  });

  it("spawn のあとの配線で投げても未処理の reject にせず、spawn_failed を1度だけ書いて盤面側の一撃を呼ぶ(ADR 0118)", async () => {
    const calls: Array<[string, { error_code: string | null; message: string }]> = [];
    const f = await fixture((taskId, _sessionId, failure) => calls.push([taskId, failure]), undefined, undefined, () => ({ on() {}, kill() {} }) as never);
    const value = task(f.db);

    await f.start(value);
    expect(calls).toEqual([[value.id, { error_code: null, message: expect.stringContaining("pipe") }]]);
    expect(listEvents(f.db, value.id).filter((event) => event.kind === "spawn_failed")).toHaveLength(1);
  });
});

describe("root の出力の読み切り(issue #1336 / ADR 0201)", () => {
  const exitedOf = (f: Awaited<ReturnType<typeof fixture>>, taskId: string) =>
    listEvents(f.db, taskId).find((event) => event.kind === "worker_exited")?.payload;
  const tick = () => new Promise((resolve) => setImmediate(resolve));

  it("exit のあと読み切りの前に届いた usage / turn.failed / stderr の末尾が worker_exited に載る", async () => {
    const f = await fixture();
    const value = task(f.db, "codex-late-output");
    await f.start(value);

    f.process.emitExitOnlyAt(0, 1, null);
    // exit の時点で確定させる実装が、遅れて届く出力を読む前に確定し終えるように間を挟む
    await tick();
    f.process.processes[0]!.stdout.write(
      `${JSON.stringify({ type: "turn.failed", error: { message: "boom" } })}\n` +
        `${JSON.stringify({ type: "turn.completed", usage: { input_tokens: 9, cached_input_tokens: 1, cache_write_input_tokens: 0, output_tokens: 4 } })}\n`,
    );
    f.process.processes[0]!.stderr.write("LAST-STDERR\n");
    await tick();
    f.process.emitCloseAt(0, 1, null);

    expect(exitedOf(f, value.id)).toMatchObject({
      reported_error: "boom",
      stderr_tail: "LAST-STDERR",
      usage: { input_tokens: 8, output_tokens: 4, cache_read_tokens: 1 },
      output_closed: true,
    });
  });

  it("強制回収は root の exit の時点で撃たれ、worker_exited は読み切りまで書かれない", async () => {
    const f = await fixture();
    const value = task(f.db, "codex-force-at-exit");
    await f.start(value);

    f.process.emitExitOnlyAt(0, 0, null);

    expect(f.process.killed).toEqual(["SIGKILL"]);
    expect(exitedOf(f, value.id)).toBeUndefined();
    f.process.emitCloseAt(0, 0, null);
    expect(exitedOf(f, value.id)).toMatchObject({ exit_code: 0, output_closed: true, turn_ran: false });
  });

  it("読み切りが回収 timeout までに来なければ、それまでに読めた分で書く step と盤面側の一撃を渡す", async () => {
    const exits: WorkerExit[] = [];
    const f = await fixture(undefined, undefined, (_taskId, exit) => exits.push(exit));
    const value = task(f.db, "codex-never-closed");
    await f.start(value);
    f.process.processes[0]!.stderr.write("stuck\n");
    await tick();

    f.process.emitExitOnlyAt(0, 0, null);
    await f.clock.advance(RECLAIM_TIMEOUT);

    expect(exitedOf(f, value.id)).toMatchObject({ exit_code: 0, stderr_tail: "stuck", output_closed: false, turn_ran: false });
    expect(exits).toEqual([{ exit_code: 0, signal: null, stderr_tail: "stuck", reported_error: null, last_message: null }]);
  });
});

describe("上限到達による中断は exit の直後に読み直した使用量で認める(issue #1979 / ADR 0261)", () => {
  const RESETS_AT = "2026-10-15T12:00:00.000Z";
  /** `FakeClock` の始まり —— reset ちょうどの窓は、もう過ぎた窓である(ADR 0530 決定2)。 */
  const PASSED = "1970-01-01T00:00:00.000Z";
  const windowAt = (name: string, usedPercent: number, resetsAt = RESETS_AT) =>
    ({ name, model: null, usedPercent, durationMs: 5 * 3_600_000, resetsAt });
  const observed = (...windows: ReturnType<typeof windowAt>[]): CodexAppServerProbe => async () =>
    ({ status: "observed", provider: "openai", cliVersion: CLI_VERSION, plan: "plus", models: new Map(), windows });
  // 文を持たない `turn.failed` —— 読み直しの条件が行の有無であって文ではないことを、ここで釘付けにする(ADR 0188 決定1)
  const turnFailed = { type: "turn.failed" };

  /** 最後の行を流して exit させ、盤面側の一撃の順と worker_exited の payload を返す。 */
  async function exitAfter(id: string, usageProbe: CodexAppServerProbe, last: object = turnFailed, code = 1) {
    const calls: Array<WorkerExitClassification["classification"]> = [];
    const f = await fixture(undefined, undefined, (_taskId, _exit, facts) => calls.push(facts.classification), undefined, { usageProbe });
    const value = task(f.db, id);
    await f.start(value);
    f.process.processes[0]!.stdout.write(`${JSON.stringify(last)}\n`);
    f.process.emitExit(code, null);
    expect(calls).toHaveLength(1);
    const cap = (await calls[0])!.capInterrupted;
    const exited = listEvents(f.db, value.id).find((event) => event.kind === "worker_exited")!.payload as Record<string, unknown>;
    return { f, calls: (await Promise.all(calls)).map((fact) => fact.capInterrupted), cap, exited };
  }

  it("exit の unauthorized は解決した Provider 認証の停止を運び、writes を撃って初めて probe の理由で登録する(ADR 0348)", async () => {
    const reason = "Codex rejected the rate-limit read with HTTP 401";
    const bundles: WorkerExitClassification[] = [];
    const probe = vi.fn(async () => ({ status: "unauthorized" as const, provider: "openai" as const, cliVersion: CLI_VERSION, reason }));
    const f = await fixture(undefined, undefined, undefined, undefined, {
      exitBoard: (_taskId, _exit, facts) => bundles.push(facts), usageProbe: probe,
    });
    const value = task(f.db, "codex-auth-stop");
    await f.start(value);
    f.process.processes[0]!.stdout.write(`${JSON.stringify(turnFailed)}\n`);
    f.process.emitExit(1, null);

    const facts = bundles[0]!;
    expect(facts.turnRan).toBe(false);
    expect(await facts.classification).toEqual({ capInterrupted: false, stop: { registered: {
      kind: "session_stopped_by_resource", quarantine: "providerAuth", value: "openai", reason,
      worker_spawned_event_id: facts.workerSpawnedEventId,
    } } });
    expect(openQuarantineValues(f.db, "providerAuth")).toEqual([]);
    for (const write of facts.writes) write();
    expect(openQuarantineValues(f.db, "providerAuth")).toEqual(["openai"]);
    expect(listBoard(f.db).find((candidate) => candidate.question_quarantine_kind === "providerAuth")?.purpose).toContain(reason);
    expect(listEvents(f.db, value.id).find((event) => event.kind === "worker_exited")?.payload).toMatchObject({ usage_recheck: { result: "unreadable", reason } });
    expect(probe).toHaveBeenCalledOnce();
    expect(getProviderUsage(f.db, new Date())).toEqual([]);
  });

  it.each([
    ["unobservable", async () => ({ status: "unobservable", provider: "openai", cliVersion: CLI_VERSION, reason: "probe timed out" })],
    ["throw", async () => { throw new Error("probe failed"); }],
    ["not_full", observed(windowAt("primary", 99))],
  ] satisfies Array<[string, CodexAppServerProbe]>)("exit の %s は資源の停止を載せず登録もしない", async (_, usageProbe) => {
    const bundles: WorkerExitClassification[] = [];
    const f = await fixture(undefined, undefined, undefined, undefined, {
      exitBoard: (_taskId, _exit, facts) => bundles.push(facts), usageProbe,
    });
    const value = task(f.db);
    await f.start(value);
    f.process.processes[0]!.stdout.write(`${JSON.stringify(turnFailed)}\n`);
    f.process.emitExit(1, null);

    expect(bundles[0]!.stop).toBeUndefined();
    expect(await bundles[0]!.classification).toEqual({ capInterrupted: false });
    for (const write of bundles[0]!.writes) write();
    expect(openQuarantineValues(f.db, "providerAuth")).toEqual([]);
    expect(openQuarantineValues(f.db, "tableRow")).toEqual([]);
  });

  it("required MCP の停止と unauthorized が重なると MCP の停止だけを残す(ADR 0348 決定4)", async () => {
    const bundles: WorkerExitClassification[] = [];
    const f = await fixture(undefined, undefined, undefined, undefined, {
      exitBoard: (_taskId, _exit, facts) => bundles.push(facts),
      usageProbe: async () => ({ status: "unauthorized", provider: "openai", cliVersion: CLI_VERSION, reason: "HTTP 401" }),
    });
    const value = task(f.db);
    await f.start(value);
    f.process.processes[0]!.stdout.write(`${JSON.stringify(turnFailed)}\n`);
    f.process.processes[0]!.stderr.write("Failed to initialize session: required MCP servers failed to initialize: tidepool: failed");
    f.process.emitExit(1, null);

    expect(bundles[0]!.stop).toMatchObject({ registered: { quarantine: "workerMcpReachability", value: "codex" } });
    expect(await bundles[0]!.classification).toEqual({ capInterrupted: false });
    for (const write of bundles[0]!.writes) write();
    expect(openQuarantineValues(f.db, "workerMcpReachability")).toEqual(["codex"]);
    expect(openQuarantineValues(f.db, "providerAuth")).toEqual([]);
  });

  it("worker_exited の INSERT が落ちても分類の Promise は値で解決し、書く step は束に乗って撃ったときだけ投げる —— step が読む exit には読み直しの結果が入っている(#2822 / ADR 0342 決定6)", async () => {
    const bundles: WorkerExitClassification[] = [];
    const f = await fixture(undefined, undefined, undefined, undefined, { exitBoard: (_taskId, _exit, facts) => bundles.push(facts), usageProbe: observed(windowAt("primary", 40)) });
    const value = task(f.db, "codex-exit-write-fails");
    await f.start(value);
    const repair = failWorkerExited(f.db);
    f.process.processes[0]!.stdout.write(`${JSON.stringify(turnFailed)}\n`);

    expect(() => f.process.emitExit(1, null)).not.toThrow();

    expect(bundles).toHaveLength(1);
    await expect(bundles[0]!.classification).resolves.toEqual({ capInterrupted: false });
    const exited = () => listEvents(f.db, value.id).filter((event) => event.kind === "worker_exited");
    expect(exited()).toEqual([]);
    // 先頭は probe の停止の登録(ADR 0544 決定3)
    expect(() => bundles[0]!.writes[1]!()).toThrow("worker_exited write failed");

    repair();
    for (const write of bundles[0]!.writes) write();
    expect(exited()).toHaveLength(1);
    expect(exited()[0]!.payload).toMatchObject({ usage_recheck: { result: "not_full" } });
  });

  it("probe の無い同期の経路でも exit の listener は投げず、step は撃ったときだけ投げる(ADR 0342 決定6)", async () => {
    const bundles: WorkerExitClassification[] = [];
    const f = await fixture(undefined, undefined, undefined, undefined, { exitBoard: (_taskId, _exit, facts) => bundles.push(facts) });
    const value = task(f.db, "codex-exit-write-fails-sync");
    await f.start(value);
    const repair = failWorkerExited(f.db);

    expect(() => f.process.emitExit(1, null)).not.toThrow();

    expect(bundles[0]!.classification).toEqual({ capInterrupted: false });
    expect(() => bundles[0]!.writes[0]!()).toThrow("worker_exited write failed");
    repair();
    for (const write of bundles[0]!.writes) write();
  });

  it("書く step の順は worker_exited → 一時領域の削除 → 投影で、worker_exited の時刻は撃った時でなく exit の観測の時刻(ADR 0315 決定1・2 / ADR 0338 決定4)", async () => {
    const bundles: WorkerExitClassification[] = [];
    const f = await fixture(undefined, undefined, undefined, undefined, { exitBoard: (_taskId, _exit, facts) => bundles.push(facts) });
    const value = task(f.db, "codex-exit-write-order");
    await f.start(value);
    const temp = f.process.calls[0]!.env.TMPDIR!;
    const seen = () => ({ exited: listEvents(f.db, value.id).filter((event) => event.kind === "worker_exited").length, temp: existsSync(temp), episodes: listEpisodes(f.db, {}).length });
    f.process.processes[0]!.stdout.end();
    f.process.emitExit(0, null);
    const observedAt = f.clock.now().toISOString();
    await f.clock.advance(60_000);
    expect(seen()).toEqual({ exited: 0, temp: true, episodes: 0 });

    const [exit, removeTemp, project] = bundles[0]!.writes;
    exit!();
    expect(seen()).toEqual({ exited: 1, temp: true, episodes: 0 });
    removeTemp!();
    expect(seen()).toEqual({ exited: 1, temp: false, episodes: 0 });
    project!();
    await vi.waitFor(() => expect(seen()).toEqual({ exited: 1, temp: false, episodes: 1 }));
    expect(listEvents(f.db, value.id).find((event) => event.kind === "worker_exited")!.created_at).toBe(observedAt);
  });

  it("probe 保留中に exit を即時通知し、分類は probe の解決で値に解決する(ADR 0309)", async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const calls: Array<WorkerExitClassification["classification"]> = [];
    const f = await fixture(undefined, undefined, (_taskId, _exit, facts) => calls.push(facts.classification), undefined, {
      usageProbe: async () => { await pending; return observed(windowAt("primary", 100))(); },
    });
    const value = task(f.db, "codex-pending-classification");
    await f.start(value);
    f.process.processes[0]!.stdout.write(`${JSON.stringify(turnFailed)}\n`);
    f.process.emitExit(1, null);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toBeInstanceOf(Promise);
    let resolved = false;
    const classification = Promise.resolve(calls[0]).then((cap) => {
      resolved = true;
      return cap;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(resolved).toBe(false);
    release();
    expect(await classification).toEqual({ capInterrupted: true });
    expect(calls).toHaveLength(1);
  });

  /** `turn.failed` の行・畳み込み停止・exit を `order` の順に起こし、probe が満杯を返したときの分類と読み直しの記録を返す。 */
  async function fullWindowAfter(id: string, ...order: Array<"turn.failed" | "stop" | "exit">) {
    const calls: Array<WorkerExitClassification["classification"]> = [];
    const f = await fixture(undefined, undefined, (_taskId, _exit, facts) => calls.push(facts.classification), undefined, { usageProbe: observed(windowAt("primary", 100)) });
    const value = task(f.db, id);
    await f.start(value);
    for (const step of order) {
      if (step === "turn.failed") f.process.processes[0]!.stdout.write(`${JSON.stringify(turnFailed)}\n`);
      if (step === "stop") f.worker.gracefulStop(value.id);
      if (step === "exit") f.process.emitExitOnlyAt(0, 1, null);
    }
    f.process.emitCloseAt(0, 1, null);
    const classification = await calls[0];
    const exited = listEvents(f.db, value.id).find((event) => event.kind === "worker_exited")!.payload;
    return { classification, exited, signals: f.process.killedByProcess[0] };
  }

  it("畳み込み停止を届けた後に読んだ turn.failed は、窓が満杯でも上限到達の根拠にせず、満杯の窓は exit の記録に残す(issue #2005)", async () => {
    const { classification, exited, signals } = await fullWindowAfter("codex-failed-after-stop", "stop", "turn.failed", "exit");
    expect(signals).toContain("SIGINT");
    expect(classification).toEqual({ capInterrupted: false });
    expect(exited).toMatchObject({ usage_recheck: { result: "full", windows: [{ name: "primary", used_percent: 100, resets_at: RESETS_AT }] } });
  });

  it.each([
    ["畳み込み停止の前に turn.failed を読んでいた", "codex-failed-before-stop", ["turn.failed", "stop", "exit"]],
    ["process の exit の後で畳み込み停止が届かなかった", "codex-stop-after-exit", ["exit", "stop", "turn.failed"]],
  ] as const)("%s session は、窓が満杯なら上限到達と認める(issue #2005)", async (_, id, order) => {
    const { classification, signals } = await fullWindowAfter(id, ...order);
    expect(signals).toContain("SIGINT");
    expect(classification).toEqual({ capInterrupted: true });
  });

  it("畳み込み停止が2度届いても、上限到達の根拠にするのは1度目より前に読んだ turn.failed だけ", async () => {
    const { classification } = await fullWindowAfter("codex-failed-between-stops", "stop", "turn.failed", "stop", "exit");
    expect(classification).toEqual({ capInterrupted: false });
  });

  it("probe を待つ exit の worker_exited の時刻は分類が決まった時刻で、読み直しの結果は渡した exit にも載る", async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const notified: Array<[WorkerExit, WorkerExitClassification]> = [];
    const f = await fixture(undefined, undefined, undefined, undefined, {
      exitBoard: (_taskId, exit, facts) => notified.push([exit, facts]),
      usageProbe: async () => { await pending; return observed(windowAt("primary", 40))(); },
    });
    const value = task(f.db, "codex-exit-time-of-classification");
    await f.start(value);
    f.process.processes[0]!.stdout.write(`${JSON.stringify(turnFailed)}\n`);
    f.process.emitExit(1, null);
    await f.clock.advance(60_000);
    const [exit, facts] = notified[0]!;
    release();
    await facts.classification;
    const decidedAt = f.clock.now().toISOString();
    await f.clock.advance(60_000);
    fireWrites({ ...facts, classification: { capInterrupted: false } });

    expect(listEvents(f.db, value.id).find((event) => event.kind === "worker_exited")).toMatchObject({ created_at: decidedAt, payload: { usage_recheck: { result: "not_full" } } });
    expect(exit.usage_recheck).toEqual({ result: "not_full" });
  });

  it("probe 未配線の turn.failed は即時に中断でない分類を渡す", async () => {
    const calls: unknown[] = [];
    const f = await fixture(undefined, undefined, (_taskId, _exit, facts) => calls.push(facts.classification));
    const value = task(f.db, "codex-no-probe");
    await f.start(value);
    f.process.processes[0]!.stdout.write(`${JSON.stringify(turnFailed)}\n`);
    f.process.emitExit(1, null);
    expect(calls).toEqual([{ capInterrupted: false }]);
  });

  it("turn.failed で終わり、読み直した窓のどれかが 100% なら、exit と分類を同じ通知で渡し、worker_exited に満杯の窓だけを残す", async () => {
    const { cap, exited } = await exitAfter("codex-capped", observed(windowAt("primary", 100), windowAt("secondary", 40)));

    expect(cap).toBe(true);
    expect(exited.usage_recheck).toEqual({
      result: "full",
      windows: [{ name: "primary", used_percent: 100, resets_at: RESETS_AT }],
    });
  });

  it("turn.failed で終わっても、どの窓も 100% 未満なら中断ではなく、usage_recheck は not_full", async () => {
    const { cap, exited } = await exitAfter("codex-not-full", observed(windowAt("primary", 99), windowAt("secondary", 40)));

    expect(cap).toBe(false);
    expect(exited.usage_recheck).toEqual({ result: "not_full" });
  });

  it("満杯の窓の reset がすべて過ぎていれば、中断でも not_full でもなく、usage_recheck は unreadable で理由を持つ", async () => {
    const { cap, exited } = await exitAfter("codex-full-but-reset", observed(windowAt("primary", 100, PASSED), windowAt("secondary", 40)));

    expect(cap).toBe(false);
    expect(exited.usage_recheck).toEqual({
      result: "unreadable",
      reason: "every full usage window was already past its reset when read: primary (reset at 1970-01-01T00:00:00.000Z)",
    });
  });

  it("満杯の窓の片方だけ reset が過ぎていれば中断と認め、まだ来ていない窓だけを残す", async () => {
    const { cap, exited } = await exitAfter("codex-full-one-reset", observed(windowAt("primary", 100, PASSED), windowAt("secondary", 100)));

    expect(cap).toBe(true);
    expect(exited.usage_recheck).toEqual({ result: "full", windows: [{ name: "secondary", used_percent: 100, resets_at: RESETS_AT }] });
  });

  it("満杯の窓の reset が過ぎたかは、probe が答えた後の時刻で決まる", async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const calls: Array<WorkerExitClassification["classification"]> = [];
    const f = await fixture(undefined, undefined, (_taskId, _exit, facts) => calls.push(facts.classification), undefined, {
      usageProbe: async () => { await pending; return observed(windowAt("primary", 100, "1970-01-01T00:00:10.000Z"))(); },
    });
    const value = task(f.db, "codex-reset-during-read");
    await f.start(value);
    f.process.processes[0]!.stdout.write(`${JSON.stringify(turnFailed)}\n`);
    f.process.emitExit(1, null);
    await f.clock.advance(10_000);
    release();

    expect(await calls[0]).toEqual({ capInterrupted: false });
  });

  it("turn.failed で終わって使用量が読めなければ(unobservable / unauthorized / probe が投げる)、中断ではなく、usage_recheck は unreadable で理由を持つ", async () => {
    const cases: Array<[string, CodexAppServerProbe, string]> = [
      ["unobservable", async () => ({ status: "unobservable", provider: "openai", cliVersion: CLI_VERSION, reason: "App Server probe failed: timeout" }), "App Server probe failed: timeout"],
      ["unauthorized", async () => ({ status: "unauthorized", provider: "openai", cliVersion: CLI_VERSION, reason: "Codex rejected the rate-limit read with HTTP 401" }), "Codex rejected the rate-limit read with HTTP 401"],
      ["thrown", async () => { throw new Error("probe blew up"); }, "Error: probe blew up"],
    ];
    for (const [id, probe, reason] of cases) {
      const { cap, exited } = await exitAfter(`codex-unreadable-${id}`, probe);

      expect(cap).toBe(false);
      expect(exited.usage_recheck).toEqual({ result: "unreadable", reason });
    }
  });

  it("使用量の読み直しが同期で投げても、reject と同じく usage_recheck は unreadable で理由を持つ", async () => {
    const { cap, exited } = await exitAfter("codex-unreadable-sync", () => { throw new Error("probe blew up"); });

    expect(cap).toBe(false);
    expect(exited.usage_recheck).toEqual({ result: "unreadable", reason: "Error: probe blew up" });
  });

  it("turn.completed で exit 0 した session は、窓が 100% でも使用量を読み直さず、usage_recheck の欄を持たない", async () => {
    const probe = vi.fn(observed(windowAt("primary", 100)));
    const { cap, calls, exited } = await exitAfter(
      "codex-completed",
      probe,
      { type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 1 } },
      0,
    );

    expect(probe).not.toHaveBeenCalled();
    expect(calls).toEqual([false]);
    expect(cap).toBe(false);
    expect(exited).not.toHaveProperty("usage_recheck");
  });

  it("満杯と認めた読み直しは Throttle の状態に書かない(ADR 0261 決定4 / ADR 0104 決定3)", async () => {
    const { f } = await exitAfter("codex-capped-no-throttle", observed(windowAt("primary", 100)));

    expect(getProviderUsage(f.db, new Date())).toEqual([]);
  });
});

describe("Codex の分類待ちを停止の梯子が追い越さない(ADR 0309)", () => {
  it.each(["reclaimed", "timeout"] as const)("%s の question は probe 解決後に逐語を持ち、worker_exited より後に記録される", async (bottom) => {
    const process = recordingSpawn();
    const runtime = new FakeContainerRuntime(process.spawn);
    const containers = new ProcessContainers(runtime, new FakeWorkerArea());
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    let notify!: CodexSessionOptions["onWorkerExited"];
    const f = await fixture(undefined, undefined, undefined, process.spawn, {
      exitBoard: (...args) => notify(...args),
      containers,
      usageProbe: async () => {
        await pending;
        return { status: "observed", provider: "openai", cliVersion: CLI_VERSION, plan: "plus", models: new Map(), windows: [] };
      },
    });
    const value = task(f.db, `codex-ladder-${bottom}`);
    pickupTask(f.db, value, "codex-agent", f.clock.now());
    const slot = new Slot();
    slot.occupy(value.id, sessionId(f.db, value.id));
    containers.open(String(sessionId(f.db, value.id)), "worker_session");
    runtime.hold(String(sessionId(f.db, value.id)));
    const watchdog = startWatchdog({ db: f.db, clock: f.clock, slot, worker: f.worker, containers, pollNow: () => {}, config: { timeLimits: { work: 60_000 }, grace: 60_000, reclaimTimeout: 60_000 } });
    onTestFinished(watchdog.stop);
    notify = watchdog.onWorkerExited;
    await f.start(getTask(f.db, value.id)!);
    await f.clock.advance(60_000); // 畳み込み停止
    process.processes[0]!.stdout.write(`${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "LAST" } })}\n${JSON.stringify({ type: "turn.failed", error: { message: "ERROR" } })}\n`);
    process.processes[0]!.stderr.write("STDERR\n");
    process.emitExit(1, null);
    await f.clock.advance(60_000); // 梯子が回収の観測を待つ
    if (bottom === "reclaimed") runtime.fireEmpty(String(sessionId(f.db, value.id)));
    else await f.clock.advance(120_000); // timeout 後も分類が揃うまで決めない
    await new Promise((resolve) => setImmediate(resolve));
    expect(listBoard(f.db).filter((task) => task.type === "question")).toEqual([]);
    expect(slot.currentTaskId).toBe(value.id);
    expect(listEvents(f.db, value.id).some((event) => event.kind === "worker_exited")).toBe(false);

    release();
    await vi.waitFor(() => expect(listBoard(f.db).filter((task) => task.parent_id === value.id)).toHaveLength(1));
    const question = listBoard(f.db).find((task) => task.parent_id === value.id)!;
    expect(question.title).toBe(`watchdog killed task: ${value.title}`);
    expect(question.purpose).toContain("last message from the worker:\nLAST\n\nerror reported by the CLI:\nERROR\n\nstderr tail:\nSTDERR");
    const events = listEvents(f.db, value.id);
    expect(events.find((event) => event.kind === "task_escalated")!.id).toBeGreaterThan(events.find((event) => event.kind === "worker_exited")!.id);
  });
});

describe("Codex の書く step を本物の watchdog の runner が撃つ(ADR 0342 決定6 / #2822)", () => {
  /** 本物の adapter + 本物の watchdog で走る session。`turn.failed` の exit は probe(満杯でない)を待つ。各 step の直後の様子を `after` に残す。 */
  async function joined(
    id: string,
    usageProbe: CodexAppServerProbe = async () => ({ status: "observed", provider: "openai", cliVersion: CLI_VERSION, plan: "plus", models: new Map(), windows: [] }),
  ) {
    const process = recordingSpawn();
    const containers = new ProcessContainers(new FakeContainerRuntime(process.spawn), new FakeWorkerArea());
    const after: Array<{ exited: number; temp: boolean; episodes: number }> = [];
    let notify!: CodexSessionOptions["onWorkerExited"];
    const f = await fixture(undefined, undefined, undefined, process.spawn, {
      containers,
      exitBoard: (taskId, exit, facts) =>
        notify(taskId, exit, {
          ...facts,
          writes: facts.writes.map((write) => () => {
            write();
            after.push(snapshot());
          }),
        }),
      usageProbe,
    });
    const value = task(f.db, id);
    pickupTask(f.db, value, "codex-agent", f.clock.now());
    const slot = new Slot();
    slot.occupy(value.id, sessionId(f.db, value.id));
    containers.open(String(sessionId(f.db, value.id)), "worker_session");
    const watchdog = startWatchdog({ db: f.db, clock: f.clock, slot, worker: f.worker, containers, pollNow: () => {}, config: { timeLimits: {}, grace: 0 } });
    onTestFinished(watchdog.stop);
    notify = watchdog.onWorkerExited;
    await f.start(getTask(f.db, value.id)!);
    const temp = process.calls[0]!.env.TMPDIR!;
    const exitedEvents = () => listEvents(f.db, value.id).filter((event) => event.kind === "worker_exited");
    const snapshot = () => ({ exited: exitedEvents().length, temp: existsSync(temp), episodes: listEpisodes(f.db, {}).length });
    const questions = () => listBoard(f.db).filter((t) => t.type === "question").map((t) => t.title);
    const accept = () => acceptUnclosedSession({ db: f.db, clock: f.clock, slot, resolve: undefined, pollNow: () => {} }, Number(openQuarantineValues(f.db, "unclosedSession")[0]), () => {});
    const failedExit = (stderr = "") => {
      process.processes[0]!.stdout.write(`${JSON.stringify({ type: "turn.failed" })}\n`);
      process.processes[0]!.stderr.write(stderr);
      process.processes[0]!.stdout.end();
      process.emitExit(1, null);
    };
    return { f, value, slot, after, questions, accept, failedExit, exitedEvents, snapshot };
  }

  it("worker_exited の INSERT が投げると閉じ切らなかった session で止まり、trigger を外して受理すると worker_exited → 一時領域の削除 → 投影の順に書いて枠が空く", async () => {
    const j = await joined("codex-joined-exit");
    const repair = failWorkerExited(j.f.db);
    const observedAt = j.f.clock.now().toISOString();

    j.failedExit();
    await vi.waitFor(() => expect(j.questions()).toEqual([UNCLOSED_SESSION_QUESTION_TITLE]));
    expect(j.slot.currentTaskId).toBe(j.value.id);
    expect(j.snapshot()).toMatchObject({ exited: 0, temp: true, episodes: 0 });

    repair();
    await j.f.clock.advance(60_000);
    await j.accept();

    // 先頭は probe の停止の登録(ADR 0544 決定3)で、ここでは何も書かない
    expect(j.after.slice(0, 3)).toEqual([
      { exited: 0, temp: true, episodes: 0 },
      { exited: 1, temp: true, episodes: 0 },
      { exited: 1, temp: false, episodes: 0 },
    ]);
    await vi.waitFor(() => expect(j.snapshot()).toEqual({ exited: 1, temp: false, episodes: 1 }));
    expect(j.exitedEvents()[0]!.payload).toMatchObject({ usage_recheck: { result: "not_full" } });
    // ADR 0315 決定2: 所要時間はこの時刻から導く(`src/learner.ts`)—— 受理の時刻を書かない
    expect(j.exitedEvents()[0]!.created_at).toBe(observedAt);
    // 盤面の順 —— failure question は自分の task についていく(ADR 0524 決定2)
    expect(j.questions()).toEqual([`worker exited without reporting: ${j.value.title}`, UNCLOSED_SESSION_QUESTION_TITLE]);
    await vi.waitFor(() => expect(j.slot.currentTaskId).toBeNull());
  });

  it.each([
    ["MCP の起動時の停止", "workerMcpReachability", "codex", "Failed to initialize session: required MCP servers failed to initialize: tidepool: failed", undefined],
    ["probe から分かる Provider 認証の停止", "providerAuth", "openai", "", async () => ({ status: "unauthorized", provider: "openai", cliVersion: CLI_VERSION, reason: "HTTP 401" })],
  ] satisfies Array<[string, QuarantineKind, string, string, CodexAppServerProbe | undefined]>)("%sは worker_exited より先に登録する —— 登録が投げても受理が両方を1つずつ書き、位置を変えず todo へ戻す(ADR 0544 決定3)", async (_, kind, stopped, stderr, usageProbe) => {
    const j = await joined(`codex-joined-stop-${kind}`, usageProbe);
    j.f.db.exec(
      `CREATE TRIGGER fail_stop BEFORE INSERT ON tasks WHEN NEW.question_quarantine_kind = '${kind}' ` +
        "BEGIN SELECT RAISE(ABORT, 'stop write failed'); END",
    );

    j.failedExit(stderr);
    await vi.waitFor(() => expect(j.questions()).toEqual([UNCLOSED_SESSION_QUESTION_TITLE]));
    expect(j.exitedEvents()).toHaveLength(0);
    expect(getTask(j.f.db, j.value.id)?.status).toBe("in_progress");

    j.f.db.exec("DROP TRIGGER fail_stop");
    await j.accept();

    expect(j.exitedEvents()).toHaveLength(1);
    expect(listBoard(j.f.db).filter((t) => t.question_quarantine_kind === kind).map((t) => t.question_quarantine_value)).toEqual([stopped]);
    expect(openQuarantineValues(j.f.db, kind)).toEqual([stopped]);
    await vi.waitFor(() => expect(j.slot.currentTaskId).toBeNull());
    expect(getTask(j.f.db, j.value.id)?.status).toBe("todo");
  });
});

describe("resolveCodexExecutable", () => {
  it("PATH に載っているのが symlink でも実体のパスを返す(issue #646)", async () => {
    const base = await tempDir("tidepool-codex-which-");
    const linkDir = join(base, "link");
    await mkdir(linkDir);
    const realExecutable = join(base, "codex");
    await writeFile(realExecutable, "#!/bin/sh\n", { mode: 0o755 });
    await symlink(realExecutable, join(linkDir, "codex"));

    expect(resolveCodexExecutable(linkDir).executable).toBe(await realpath(realExecutable));
  });
});

describe("盤面の verb の直接の公開(ADR 0467 決定3)", () => {
  it("閉じの導出は code_mode を table で閉じたまま、盤面の名前空間を direct-only に置く", () => {
    const config = closedSurfaceConfig();
    expect(config).toContain('features.code_mode={enabled=false,direct_only_tool_namespaces=["mcp__tidepool"]}');
    expect(config).not.toContain("features.code_mode=false");
  });

  it("面に出す verb と同じ集合にだけ、直接呼びの応答の上限を 10,000 token で渡す —— 伏せた verb には付けない(ADR 0195 決定2)", () => {
    expect(exposedToolsConfig("tidepool", ["get_current_task", "log_decision"])).toEqual([
      'mcp_servers.tidepool.enabled_tools=["get_current_task","log_decision"]',
      "mcp_servers.tidepool.tools.get_current_task.output_token_limit=10000",
      "mcp_servers.tidepool.tools.log_decision.output_token_limit=10000",
    ]);
  });
});


it("Codex's stale settle retains its spawn identity and leaves graceful stop connected to the replacement", async () => {
  const exits = vi.fn();
  const f = await fixture(undefined, undefined, exits);
  const value = task(f.db, "same-task-delayed-exit");
  await f.start(value);
  const original = listEvents(f.db, value.id).find((event) => event.kind === "worker_spawned")!.id;
  f.process.emitExitOnlyAt(0, 1, null);
  await f.containers.reclaimed(String(sessionId(f.db, value.id)));
  await f.start(value);
  expect(f.process.processes).toHaveLength(2);

  f.process.emitCloseAt(0, 1, null);
  expect(exits.mock.calls[0]?.[2]).toMatchObject({ workerSpawnedEventId: original });
  f.worker.gracefulStop(value.id);
  expect(f.process.killedByProcess[1]).toEqual(["SIGINT"]);
});
