import { afterEach, expect, it, vi } from "vitest";
import {
  api,
  bootTidepool,
  GIT_FIXTURE_TEST_TIMEOUT,
  git,
  HOUR,
  makeRemoteBackedWorkspace,
  registerWork,
  servedQuarantineQuestion,
  shimGit,
  type Tidepool,
} from "./harness.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(async () => {
  await t?.stop();
});

/** 最初の pickup から10分、fetch が落ち続けた後の、repo ごとの question の本文(ADR 0553 決定9)。workspace は止まらない。 */
async function reasonAfterTenMinutes(repo: string): Promise<string> {
  await registerWork(t, "needs the remote");
  await vi.waitFor(async () => expect((await api(t.baseUrl, "GET", "/api/queue")).json.tasks[0].waiting_on).toMatchObject([{ kind: "remote", question_id: null }]));
  expect(t.github.repoAccessCalls).toBe(0);
  await t.clock.advance(11 * 60_000);
  await vi.waitFor(async () => expect(await servedQuarantineQuestion(t, "remoteFailure", repo)).toBeDefined());
  expect(t.worker.started).toEqual([]);
  expect(await servedQuarantineQuestion(t, "workspace", "sandbox")).toBeUndefined();
  return (await servedQuarantineQuestion(t, "remoteFailure", repo)).purpose;
}

/** ADR 0378 決定1: the checkout and declaration agree, and the transport can fail independently. */
const DECLARED = "https://github.com/sinano1107/tidepool.git";
const UNREACHABLE = "/nonexistent/sandbox-remote";

it("仲介が token を出せなければ、10分後の question は、元の原因に install の案内と再ログインのコマンドを連ねる(ADR 0093 決定7・8 / ADR 0553 決定9)", async () => {
  const { workspace } = await makeRemoteBackedWorkspace("sandbox");
  git(workspace.path, "remote", "set-url", "origin", DECLARED);
  await shimGit({ route: [DECLARED, UNREACHABLE] });

  t = await bootTidepool({ workspace: { ...workspace, repo: DECLARED } });
  t.github.scriptUnreachable("sinano1107/tidepool");

  // 元の原因(生の git のエラー)は案内に置き換えられていない
  expect(await reasonAfterTenMinutes("sinano1107/tidepool")).toContain("/nonexistent/sandbox-remote");
  await vi.waitFor(async () => {
    const reason = (await servedQuarantineQuestion(t, "remoteFailure", "sinano1107/tidepool")).purpose;
    for (const said of ["/installations/new", "HTTP 404: repo_unreachable", "npm run github-login"]) expect(reason).toContain(said);
  });
});

it("非 GitHub の remote では、question の値はその宛先で、repo アクセスの probe は発火しない", async () => {
  const { workspace } = await makeRemoteBackedWorkspace("sandbox");
  git(workspace.path, "remote", "set-url", "origin", UNREACHABLE);

  t = await bootTidepool({ workspace: { ...workspace, repo: UNREACHABLE } });

  expect(await reasonAfterTenMinutes(UNREACHABLE)).toContain("/nonexistent/sandbox-remote");
  expect(t.github.repoAccessCalls).toBe(0);
});

// この issue の不変条件そのもの: 正常時のネットワーク呼び出しは1つも増えない。
// 数でしか確かめられないので、fake の呼び出し回数で受ける。
it("正常に通る pickup では repo アクセスの probe が1つも撃たれない", async () => {
  const { workspace } = await makeRemoteBackedWorkspace("sandbox");
  git(workspace.path, "remote", "set-url", "origin", DECLARED);
  await shimGit({ route: [DECLARED, workspace.repo!] });

  t = await bootTidepool({ workspace: { ...workspace, repo: DECLARED } });
  await registerWork(t, "reachable");
  await t.clock.advance(HOUR);

  expect(t.worker.started).toHaveLength(1);
  expect(t.github.repoAccessCalls).toBe(0);
});
