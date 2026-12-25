import { rmSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkRegistryAvailability } from "../src/registry.js";
import { git, shimGit } from "./harness.js";
import { makeRemoteBackedRegistry } from "./registry-fixture.js";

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

  it.each([
    ["git の道具の失敗", "fatal: unable to read refs/remotes/origin/HEAD"],
    ["host の失敗", "fatal: write error: No space left on device"],
  ])("origin/HEAD の読みが%sで落ちても、symref が無いのと同じく使える", async (_, stderr) => {
    const { registryDir } = await makeRemoteBackedRegistry();
    git(registryDir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop");
    await shimGit({ fails: ["symbolic-ref", stderr] });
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
