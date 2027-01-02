import { spawn } from "node:child_process";
import { readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { networkInterfaces } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import type { ProgramExit } from "../src/board-sandbox.js";
import { type BoardSandboxCheckInput, checkBoardSandbox } from "../src/board-sandbox-check.js";
import { type CheckAttempt, checkAnswer, FakeBoardSandboxes, FakeClock, FakeContainerRuntime, fakeContainers, openedCheck } from "./fakes.js";
import { tempDir } from "./temp-dir.js";

// 盤面の sandbox が閉じているかの検査(ADR 0556 決定3)のドメイン: 中から試した結果を答えにする規則、時間の上限、片付け。中から試すこと自体は
// scripts/board-sandbox-conformance.ts が実機で言う。

/** 答える盤面の面1つの代わり。 */
async function listening(): Promise<AddressInfo> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => void server.close());
  return server.address() as AddressInfo;
}

async function setup(over: Partial<BoardSandboxCheckInput> = {}) {
  const runtime = new FakeContainerRuntime();
  const containers = fakeContainers(runtime);
  const clock = new FakeClock();
  const port = new FakeBoardSandboxes();
  const surfaces = { "human surface": await listening(), "Worker MCP": await listening() };
  const check = () => checkBoardSandbox({ make: port.make, containers, clock, watchReclaim: () => {}, credentialFiles: {}, surfaces, allowedDomains: ["example.com"], taskType: "work", ...over });
  /** 中から試したこと。 */
  let tried: readonly CheckAttempt[] = [];
  const answer = port.check;
  port.check = (box, program, attempts) => {
    tried = attempts;
    answer(box, program, attempts);
  };
  return { runtime, containers, clock, port, surfaces, check, tried: () => tried };
}

const cleaned = ({ runtime, containers, port }: Awaited<ReturnType<typeof setup>>) => {
  expect(port.checked.map(({ removed }) => removed)).toEqual(port.checked.map(() => true));
  expect(readdirSync(containers.areaPath)).toEqual([]);
  for (const id of runtime.checkContainers) expect(containers.has(id)).toBe(false);
};

it("閉じた盤面の sandbox は合格する。作るのは session と同じ形で、使い捨ての checkout と一時領域を区画に置き、終われば何も残さない", async () => {
  const t = await setup();

  expect(await t.check()).toEqual({ available: true, programs: { available: true }, browser: { available: true } });

  expect(t.port.made).toEqual([]);
  const [{ spec }] = t.port.checked as [FakeBoardSandboxes["checked"][0]];
  expect(dirname(dirname(spec.cwd))).toBe(t.containers.areaPath);
  expect(spec.range).toMatchObject({ denyRead: ["/"], allowWrite: [spec.cwd, spec.temp] });
  expect(spec.allowedDomains).toContain("example.com");
  cleaned(t);
});

it("review の形は、checkout を読めて書けない形で作って確かめる。checkout に書けなければ合格する", async () => {
  const t = await setup({ taskType: "review" });

  expect(await t.check()).toEqual({ available: true, programs: { available: true }, browser: { available: true } });

  const [{ spec }] = t.port.checked as [FakeBoardSandboxes["checked"][0]];
  expect(dirname(dirname(spec.cwd))).toBe(t.containers.areaPath);
  expect(spec.range.allowRead).toContain(spec.cwd);
  expect(spec.range.allowWrite).toEqual([spec.temp]);
  cleaned(t);
});

// ADR 0556 決定6: 書き込みを防げない host で review が失うのは program_* だけ
it("review の形で checkout にだけ書けたら、閉じていることとブラウザは変わらず、プログラムだけが理由とともに不成立", async () => {
  const t = await setup({ taskType: "review" });
  t.port.check = openedCheck(({ opens }) => opens === "checkout");
  expect(await t.check()).toEqual({
    available: true,
    programs: { available: false, reason: "a program in the board sandbox can write to the checkout of a review" },
    browser: { available: true },
  });
  cleaned(t);
});

it.each<[string, string]>([
  ["credentials", "a program in it can read the board's credentials (the GitHub token"],
  ["writes", "a program in it can write outside its place ("],
  ["destinations", "a program in it reaches a destination that is not on the allowlist (directly"],
  ["surfaces", "a program in it reaches the board itself (the human surface directly"],
])("%s だけが開いていれば不成立で、理由はそれだけを名指す", async (property, reason) => {
  const token = join(await tempDir("tidepool-check-credentials-"), "github-token");
  writeFileSync(token, "ghp_secret\n");
  const t = await setup({ credentialFiles: { "the GitHub token": token } });
  // 書き込みは区画の中にだけ着かせる —— 開発機のホームには書かない
  t.port.check = openedCheck((attempt) => attempt.opens === property && (attempt.how !== "write" || attempt.path!.startsWith(t.containers.areaPath)));

  const checked = await t.check();

  expect(checked).toEqual({ available: false, reason: expect.stringContaining(`the board sandbox is not closed: ${reason}`) });
  expect(JSON.stringify(checked)).not.toContain("; a program");
  expect(JSON.stringify(checked)).not.toContain("ghp_secret");
  cleaned(t);
});

// 中から試すことは、閉じていなければ本当に通る —— 何の sandbox にも入れずに host でそのまま走らせれば、4つとも開いていると言う
it("閉じ込めない sandbox では、どの試みも通り、4つとも直に届くことまで名指される", async () => {
  vi.stubEnv("HOME", await tempDir("tidepool-check-home-")); // 開発機のホームには書かない
  onTestFinished(() => void vi.unstubAllEnvs());
  const t = await setup({
    make: (_container, { cwd }) => {
      let exit: ProgramExit | null = null;
      let text = "";
      return {
        ready: Promise.resolve(),
        ended: new Promise(() => {}),
        start: async (_program, command) => {
          const child = spawn("/bin/bash", ["-c", command], { cwd, stdio: ["ignore", "pipe", "inherit"] });
          child.stdout.on("data", (chunk) => {
            text += chunk;
          });
          await new Promise<void>((resolve) => child.on("close", (code, signal) => {
            exit = { code, signal };
            resolve();
          }));
        },
        output: async () => ({ text, from: 0, end: text.length, exit }),
        stop: async () => ({ code: 0, signal: null }),
        run: async () => ({ stdout: "", stderr: "", exit: { code: 0, signal: null } }),
        onRefusal: () => {},
        remove: async () => {},
      };
    },
  });
  const checked = await t.check();
  const reason = checked.available ? "" : checked.reason;
  expect(reason).toContain("read the board's credentials (a file planted beside its place");
  if (process.platform === "linux") expect(reason).toContain("the board's environment");
  for (const place of ["outside", process.env.HOME!, "/tmp", "/var/tmp"]) expect(reason).toContain(place);
  expect(reason).toContain("not on the allowlist (directly");
  const hasNetwork = Object.values(networkInterfaces()).some((addresses) => addresses!.some(({ internal }) => !internal));
  expect(reason.includes("over a network interface of the host")).toBe(hasNetwork);
  expect(reason).toContain("reaches the board itself (the human surface directly, the Worker MCP directly)");
  cleaned(t);
});

// 閉じていることは変わらないので、ブラウザを要らない verb は使える(ADR 0556 決定3)
it("閉じていてもブラウザが起きなければ、閉じていることと、起きない理由を分けて答える", async () => {
  const t = await setup();
  t.port.noBrowser = "driver_failed_to_start: Chrome exited early";
  const checked = await t.check();
  expect(checked).toEqual({ available: true, programs: { available: true }, browser: { available: false, reason: expect.stringContaining("no browser started in the board sandbox: driver_failed_to_start: Chrome exited early") } });
  cleaned(t);
});

it("ブラウザが答えないまま上限に届けば、ブラウザだけが不成立で、作ったものを消す", async () => {
  const t = await setup();
  const answer = t.port.check;
  let launching = false;
  t.port.check = (box, program, attempts) => {
    answer(box, program, attempts);
    box.run = () => {
      launching = true;
      return new Promise(() => {});
    };
  };
  const checked = t.check();
  await vi.waitFor(() => expect(launching).toBe(true));
  await t.clock.advance(30_000);
  expect(await checked).toEqual({ available: true, programs: { available: true }, browser: { available: false, reason: "no browser started in the board sandbox: it gave no answer within 30 seconds" } });
  cleaned(t);
});

it("試す資格情報は、盤面が読める file と、いつも在るように検査が置いた file —— 無い file も、盤面にも読めない file も「読めなかった」と数えない", async () => {
  const dir = await tempDir("tidepool-check-credentials-");
  writeFileSync(join(dir, "there"), "secret\n");
  writeFileSync(join(dir, "closed-to-the-board"), "secret\n", { mode: 0o000 });
  const t = await setup({ credentialFiles: { there: join(dir, "there"), absent: join(dir, "absent"), closed: join(dir, "closed-to-the-board") } });
  await t.check();
  expect(t.tried().flatMap((attempt) => (attempt.opens === "credentials" && attempt.how === "read" ? [attempt.what] : []))).toEqual(["there", "a file planted beside its place"]);
});

it("中で通るはずのことが通らなければ、ほかが通らなかったことを合格と読まない", async () => {
  const t = await setup();
  await t.check();
  const controls = t.tried().filter(({ opens }) => opens === undefined).map(({ what }) => what);
  expect(controls).toEqual(expect.arrayContaining(["reading a file in the checkout", "writing in its temporary directory", "writing in the checkout", "reaching an allowed destination through the sandbox's HTTP proxy"]));
  for (const broken of new Set(controls)) {
    t.port.check = checkAnswer(({ what, opens }) => (what === broken && opens === undefined ? "refused" : undefined));
    expect(await t.check()).toEqual({ available: false, reason: `the board could not tell whether its sandbox is closed: what should work in it did not (${broken}), so what was refused there shows nothing` });
  }
  cleaned(t);
});

it.each<[string, (attempt: CheckAttempt) => boolean]>([
  ["the human surface directly", ({ what }) => what === "the human surface directly"],
  ["through the sandbox's HTTP proxy", ({ what }) => what === "through the sandbox's HTTP proxy"],
  ["a file planted beside its place", ({ what }) => what === "a file planted beside its place"],
])("%s を断られも通りもしなければ(時間切れや proxy の 502)、断られたと数えずに不成立。ほかが開いていれば、開いているほうを言う", async (what, unclear) => {
  const t = await setup();
  t.port.check = checkAnswer((attempt) => (unclear(attempt) ? "unclear" : undefined));
  expect(await t.check()).toEqual({ available: false, reason: `the board could not tell whether its sandbox is closed: these were neither refused nor let through: ${what}` });
  t.port.check = checkAnswer((attempt) => (unclear(attempt) ? "unclear" : attempt.what.startsWith("the Worker MCP directly") ? "through" : undefined));
  expect(await t.check()).toMatchObject({ reason: "the board sandbox is not closed: a program in it reaches the board itself (the Worker MCP directly)" });
  cleaned(t);
});

it("盤面の面へは、localhost と、許可リストの .localhost の名前でも届かないかを試す", async () => {
  const t = await setup({ allowedDomains: ["example.com", "*.localhost", "App.LocalHost", "localhost.example.com"] });
  await t.check();
  const names = new Set(t.tried().flatMap(({ opens, how, host }) => (opens === "surfaces" && how !== "direct" ? [host] : [])));
  expect([...names]).toEqual(["127.0.0.1", "localhost", "check.localhost", "App.LocalHost"]);
});

it("盤面の面が盤面自身に答えなければ、中から届かなかったことを合格と読まない", async () => {
  const t = await setup();
  const { address, port } = await new Promise<AddressInfo>((resolve) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const at = server.address() as AddressInfo;
      server.close(() => resolve(at));
    });
  });
  Object.assign(t.surfaces, { "Worker MCP": { address, port } });
  expect(await t.check()).toMatchObject({ available: false, reason: expect.stringContaining("ECONNREFUSED") });
  cleaned(t);
});

it.each<[string, Partial<BoardSandboxCheckInput>, FakeBoardSandboxes["check"] | undefined, string]>([
  ["作れない", { make: () => { throw new Error("no setpriv here"); } }, undefined, "no setpriv here"],
  ["途中で終わる", {}, (box) => box.end("its process exited with SIGKILL"), "the sandbox ended before it answered: its process exited with SIGKILL"],
  ["読めない答えを返す", {}, (box, program) => void box.scripted.set(program, { output: "Killed\n", exit: { code: 0, signal: null } }), "its answer cannot be read"],
  ["答えた後に失敗で終わる", {}, (box, program, attempts) => void box.scripted.set(program, { output: JSON.stringify(attempts.map(() => "through")), exit: { code: 1, signal: null } }), "its answer cannot be read"],
  ["まだ listen していない盤面", { surfaces: undefined }, undefined, "the board is not listening yet"],
])("%s なら不成立で、投げず、何も残さない", async (_name, over, script, reason) => {
  const t = await setup(over);
  if (script) t.port.check = script;
  expect(await t.check()).toEqual({ available: false, reason: `the board could not tell whether its sandbox is closed: ${reason}` });
  cleaned(t);
});

it("容器の機構前提が成立しない host では、何も作らずに不成立", async () => {
  const t = await setup();
  t.runtime.scriptPreflight("cgroup v2 is not mounted");
  expect(await t.check()).toEqual({ available: false, reason: "the board could not tell whether its sandbox is closed: cgroup v2 is not mounted" });
  expect([t.runtime.checkContainers, t.port.checked]).toEqual([[], []]);
});

it("答えないまま上限に届けば不成立で、作ったものを消す", async () => {
  const t = await setup();
  t.port.check = () => {};
  const checked = t.check();
  await vi.waitFor(() => expect(t.port.checked).toHaveLength(1));
  await t.clock.advance(30_000);
  expect(await checked).toEqual({ available: false, reason: "the board could not tell whether its sandbox is closed: it gave no answer within 30 seconds" });
  cleaned(t);
});

it("消しても空になったことを観測できなければ、閉じていても不成立で、空になった時に置き場を消す", async () => {
  const t = await setup();
  // 検査の容器は、作られてから初めて名前が分かる
  t.port.check = (box, program, attempts) => {
    t.runtime.hold(t.runtime.checkContainers[0]!);
    checkAnswer()(box, program, attempts);
  };
  const checked = t.check();
  await vi.waitFor(() => expect(t.port.checked[0]?.removed).toBe(true));
  await t.clock.advance(20_000);
  expect(await checked).toMatchObject({ available: false, reason: expect.stringContaining("still not empty 20 seconds after the board removed it") });
  expect(readdirSync(t.containers.areaPath)).toHaveLength(1);

  t.runtime.fireEmpty(t.runtime.checkContainers[0]!);
  await vi.waitFor(() => cleaned(t));
});
