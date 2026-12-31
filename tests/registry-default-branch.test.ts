import { rmSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkRegistryAvailability } from "../src/registry.js";
import { FORMS } from "./broken-refs.js";
import { git, shimGit } from "./harness.js";
import { makeRemoteBackedRegistry } from "./registry-fixture.js";

const ORIGIN_HEAD = "refs/remotes/origin/HEAD";
const check = (registryDir: string) => checkRegistryAvailability(registryDir, undefined);

describe("registry clone の default branch はレジストリ可用性の検査に載る(ADR 0377 決定7)", () => {
  it("origin/HEAD が origin/main 以外を指すなら registry は使えず、理由は直す手を名指す", async () => {
    const { registryDir } = await makeRemoteBackedRegistry();
    git(registryDir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop");
    expect(await check(registryDir)).toEqual({
      available: false,
      reason: `the registry clone's origin/HEAD does not point at origin/main. In ${registryDir}, run \`git remote set-head origin main\`.`,
    });
  });

  it("origin/HEAD が origin/main を指すなら使える", async () => {
    const { registryDir } = await makeRemoteBackedRegistry();
    git(registryDir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    expect(await check(registryDir)).toEqual({ available: true });
  });

  // spec #3273 の読み: symref が無ければ今日どおり通す(ユーザー未確認)
  it("origin/HEAD の symref が無いなら使える", async () => {
    const { registryDir } = await makeRemoteBackedRegistry();
    expect(await check(registryDir)).toEqual({ available: true });
  });

  // ADR 0427 決定1・2: 読めない ref を「無い」と読んで通さない
  it.each([
    ["git の道具の失敗", "fatal: unable to read refs/remotes/origin/HEAD"],
    ["host の失敗", "fatal: write error: No space left on device"],
  ])("origin/HEAD の読みが%sで落ちれば registry は使えず、理由は失敗の文を持ち、手で直すよう言う", async (_, stderr) => {
    const { registryDir } = await makeRemoteBackedRegistry();
    await shimGit({ fails: ["symbolic-ref", stderr] });
    const { available, reason } = await check(registryDir);
    expect(available).toBe(false);
    expect(reason).toContain("the board cannot tell where the registry clone's origin/HEAD points: ");
    expect(reason).toContain(stderr);
    expect(reason).toContain("Repair it by hand");
  });

  it.each(FORMS)("origin/HEAD が%sなら registry は使えず、理由は origin/HEAD を名指し、直せば通る", async (_, breaks) => {
    const { registryDir } = await makeRemoteBackedRegistry();
    git(registryDir, "update-ref", ORIGIN_HEAD, "main");
    const repair = breaks({ path: registryDir }, ORIGIN_HEAD);
    expect(await check(registryDir)).toEqual({ available: false, reason: expect.stringContaining(ORIGIN_HEAD) });
    repair();
    expect(await check(registryDir)).toEqual({ available: true });
  });

  // 読めているので ADR 0427 の外 —— 扱いは #3310 が決める
  it("origin/HEAD が sha を持つ素の ref なら、今どおり使える", async () => {
    const { registryDir } = await makeRemoteBackedRegistry();
    git(registryDir, "update-ref", ORIGIN_HEAD, "main");
    expect(await check(registryDir)).toEqual({ available: true });
  });

  it("`git remote set-head origin main` で直せば同じ検査が通る(受理の撃ち直しが通る根拠)", async () => {
    const { registryDir } = await makeRemoteBackedRegistry();
    git(registryDir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop");
    expect((await check(registryDir)).available).toBe(false);
    git(registryDir, "remote", "set-head", "origin", "main");
    expect(await check(registryDir)).toEqual({ available: true });
  });
});

describe("registry の refresh の失敗は、投げずに「使えない」という答えで返る(ADR 0052 決定5)", () => {
  it("remote が無くなっていれば、答えを得られなかった印を持つ(ADR 0553 決定2)", async () => {
    const { registryDir } = await makeRemoteBackedRegistry();
    git(registryDir, "remote", "set-url", "origin", "/nonexistent/registry-remote");
    expect(await check(registryDir)).toEqual({ available: false, unanswered: true, reason: expect.stringContaining("/nonexistent/registry-remote") });
  });

  it("clone が無ければ、git の道具の失敗の文が理由に入る", async () => {
    const { registryDir } = await makeRemoteBackedRegistry();
    rmSync(registryDir, { recursive: true });
    expect(await check(registryDir)).toEqual({ available: false, reason: expect.stringContaining(`the directory ${registryDir} does not exist`) });
  });

  it("disk が満ちて落ちれば、host の失敗の文が理由に入る", async () => {
    const { registryDir } = await makeRemoteBackedRegistry();
    await shimGit({ fails: ["ls-remote", "fatal: write error: No space left on device"] });
    expect(await check(registryDir)).toEqual({ available: false, reason: expect.stringContaining("the host is out of space") });
  });
});
