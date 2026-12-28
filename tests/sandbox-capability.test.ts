import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { checkSandboxCapability, type SandboxRunFn } from "../src/sandbox.js";

/** ADR 0033 の fail-closed: サンドボックスが成立しない環境では worker を裸で
 *  走らせない。この検査は「入っているか」ではなく「実際に動くか」を見る —
 *  Linux の bwrap は user namespace / AppArmor に塞がれれば入っていても動かず、
 *  それこそが調査時に踏んだ既知の失敗形だから。
 *
 *  ここでのシナリオは、実測した実コマンド(macOS の
 *  `sandbox-exec -p '(version 1)(allow default)' /usr/bin/true`、Linux の
 *  `bwrap … /bin/true` と `socat -V`)を台本にしたもの。実 OS が本当に拒否する
 *  ことの確認は実機スモークの担当(ADR 0027)。 */
function scriptedRun(
  fails: string[] = [],
  failure: ReturnType<SandboxRunFn> = { status: 1, signal: null },
): { run: SandboxRunFn; calls: string[] } {
  const calls: string[] = [];
  const run: SandboxRunFn = (command, args) => {
    // bwrap は梯子に2段あるので、コマンド名だけでは台本が段を区別できない —
    // ネストした userns を作る段は引数の `unshare` で見分ける
    const name = command === "bwrap" && args.includes("unshare") ? "bwrap(userns)" : command;
    calls.push(name);
    return fails.includes(name) ? failure : { status: 0, signal: null };
  };
  return { run, calls };
}

describe("checkSandboxCapability", () => {
  it("macOS: Seatbelt が実際に起動できれば成立する", () => {
    const { run, calls } = scriptedRun();
    expect(checkSandboxCapability("darwin", run)).toEqual({ available: true });
    expect(calls).toEqual(["/usr/bin/sandbox-exec"]);
  });

  it("macOS: sandbox-exec が起動できなければ不成立(理由つき)", () => {
    const { run } = scriptedRun(["/usr/bin/sandbox-exec"]);
    const result = checkSandboxCapability("darwin", run);
    expect(result.available).toBe(false);
    expect(result.available === false && result.reason).toContain("sandbox-exec");
  });

  it("Linux: bwrap・ネスト userns・socat の3段が実際に動けば成立する", () => {
    const { run, calls } = scriptedRun();
    expect(checkSandboxCapability("linux", run)).toEqual({ available: true });
    expect(calls).toEqual(["bwrap", "bwrap(userns)", "socat"]);
  });

  it("Linux: bwrap が入っていても実行に失敗すれば不成立 — user namespace / AppArmor に塞がれた形を捉える", () => {
    const { run, calls } = scriptedRun(["bwrap"]);
    const result = checkSandboxCapability("linux", run);
    expect(result.available).toBe(false);
    expect(result.available === false && result.reason).toContain("bwrap");
    // 1段目で止まる — ネスト userns の段まで進まない
    expect(calls).toEqual(["bwrap"]);
  });

  it("Linux: bwrap は動くがネストした userns が塞がれていれば不成立 — reason が AppArmor の対処を名指す", () => {
    const { run } = scriptedRun(["bwrap(userns)"]);
    const result = checkSandboxCapability("linux", run);
    expect(result.available).toBe(false);
    const reason = result.available === false ? result.reason : "";
    expect(reason).toContain("apparmor_restrict_unprivileged_userns");
    expect(reason).toContain("bwrap-userns-restrict");
  });

  it("Linux: socat が無ければ不成立(サンドボックスのネットワークプロキシが立たない)", () => {
    const { run } = scriptedRun(["socat"]);
    const result = checkSandboxCapability("linux", run);
    expect(result.available).toBe(false);
    expect(result.available === false && result.reason).toContain("socat");
  });

  // 結果の形は、同じ node の spawnSync に実物の process で作らせる(ADR 0537 決定2 —— 文面でなく構造で見分ける)
  it.each([
    ["darwin", "/usr/bin/sandbox-exec"],
    ["linux", "bwrap"],
    ["linux", "bwrap(userns)"],
    ["linux", "socat"],
  ] as const)("%s: %s が timeout か signal で終われば観測不能、0 以外の exit か起動の失敗なら不成立(ADR 0537 決定2)", (platform, name) => {
    const answer = (failure: ReturnType<SandboxRunFn>) => checkSandboxCapability(platform, scriptedRun([name], failure).run);

    const timedOut = spawnSync("sleep", ["5"], { timeout: 20 });
    const signalled = spawnSync(process.execPath, ["-e", "process.kill(process.pid, 'SIGTERM')"]);
    for (const failure of [timedOut, signalled]) expect(answer(failure)).toMatchObject({ available: false, unobservable: true });

    const missing = spawnSync("tidepool-no-such-binary", []);
    for (const failure of [missing, { status: 1, signal: null }]) expect(answer(failure)).toEqual({ available: false, reason: expect.any(String) });
  });

  it("対応外のプラットフォームは不成立に倒す(fail-open にしない)", () => {
    const { run, calls } = scriptedRun();
    const result = checkSandboxCapability("win32", run);
    expect(result.available).toBe(false);
    expect(result.available === false && result.reason).toContain("win32");
    // 検査すら走らせない — 走らせて「たまたま 0 で返る」余地を残さない
    expect(calls).toEqual([]);
  });
});
