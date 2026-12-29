import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ProcessContainers } from "../src/process-container.js";
import { homeWorkerArea, workerArea } from "../src/worker-area.js";
import { FakeContainerRuntime, FakeWorkerArea } from "./fakes.js";
import { tempDir } from "./temp-dir.js";

/** worker の区画(GLOSSARY.md「床」/ ADR 0477 決定4): 前提検査の2つと、尽きたことの読み。kernel の値は注入する ——
 *  開発機と CI には、別の filesystem を作る権限が無い。 */

const MIB = 1024 ** 2;

async function host() {
  const dir = realpathSync(await tempDir("tidepool-area-"));
  const path = join(dir, "area");
  const home = join(dir, "home");
  mkdirSync(home);
  return { path, home, places: [{ label: "board home (TIDEPOOL_HOME)", path: home }] };
}

it("区画が無ければ不成立 — 在り処と直し方を名指す", async () => {
  const { path, places } = await host();

  const capability = workerArea(places, { path }).preflight();

  expect(capability).toEqual({ available: false, reason: expect.stringContaining(path) });
  expect(capability).toEqual({ available: false, reason: expect.stringContaining("docs/mac-first-boot.md") });
});

it("区画が盤面の置き場と同じ filesystem なら不成立 — どの置き場とかを名指す", async () => {
  const { path, places, home } = await host();
  mkdirSync(path);

  const capability = workerArea(places, { path, device: (at) => (at === path || at === home ? 2 : 1) }).preflight();

  expect(capability).toEqual({ available: false, reason: expect.stringContaining("board home (TIDEPOOL_HOME)") });
});

it("ホストの一時置き場も盤面の置き場として比べる", async () => {
  const { path } = await host();
  mkdirSync(path); // mount されていない mount point の dir

  expect(workerArea([], { path }).preflight()).toEqual({ available: false, reason: expect.stringContaining("temporary directory") });
});

it("区画だけが別の device なら成立 — まだ無い盤面の置き場は比べない", async () => {
  const { path, places, home } = await host();
  mkdirSync(path);

  const area = workerArea([...places, { label: "Moonshot API key file", path: join(home, "absent") }], { path, device: (at) => (at === path ? 2 : 1) });

  expect(area.preflight()).toEqual({ available: true });
});

it.each([
  ["空きがある", { bavail: 5000, ffree: 5000 }, undefined],
  ["空きの容量が尽きた", { bavail: 0, ffree: 5000 }, "disk"],
  // 書き込みは空きが少し残っていても ENOSPC になる
  ["空きの容量が少しだけ残っている", { bavail: (8 * MIB) / 4096, ffree: 5000 }, "disk"],
  ["空きの inode が尽きた", { bavail: 5000, ffree: 0 }, "inodes"],
] as const)("%s", async (_name, free, exhausted) => {
  const { path } = await host();
  const area = workerArea([], { path, usage: () => ({ bsize: 4096, blocks: 10_000, files: 10_000, ...free }) });

  expect(area.exhausted()).toBe(exhausted);
  expect(area.size()).toEqual({ disk: 10_000 * 4096, inodes: 10_000 });
});

it("空きを読めない区画は尽きたと言わない — 無いことは前提検査が言う", async () => {
  const { path } = await host();

  expect(workerArea([], { path }).exhausted()).toBeUndefined();
});

it("盤面の置き場の device を読めない失敗は、不成立に畳まれずに投げられる — 畳むのは区画に書けるかの読みだけ", async () => {
  const { path, places } = await host();
  mkdirSync(path);
  const device = () => {
    throw new Error("EIO: i/o error, stat");
  };

  expect(() => workerArea(places, { path, device }).preflight()).toThrow("EIO");
});

it("inode の数を数えない filesystem では、空きの inode が 0 でも尽きたと読まない", async () => {
  const { path } = await host();

  expect(workerArea([], { path, usage: () => ({ bsize: 4096, blocks: 10_000, bavail: 5000, files: 0, ffree: 0 }) }).exhausted()).toBeUndefined();
});

it("家の領域は区画の前提検査が通ってから作られる — 落ちた区画には何も作らず、その理由を返す", () => {
  const whole = new FakeWorkerArea();
  const own = homeWorkerArea(whole, "home-a");
  whole.scriptPreflight("the worker area is not mounted");

  expect(own.preflight()).toEqual({ available: false, reason: "the worker area is not mounted" });
  expect(existsSync(own.path)).toBe(false);

  whole.scriptPreflight();
  expect(own.preflight()).toEqual({ available: true });
  expect(existsSync(own.path)).toBe(true);
});

it("家の領域を作れなければ不成立 — その在り処を名指す", () => {
  const own = homeWorkerArea(new FakeWorkerArea(), "home-a");
  writeFileSync(own.path, "a file where the home's directory goes\n");

  expect(own.preflight()).toEqual({ available: false, reason: expect.stringContaining(own.path) });
});

/** 区画を埋めて終わった worker session。容器は空で、checkout は後始末までまだ区画に在る。 */
async function filledByFinishedSession() {
  const area = new FakeWorkerArea();
  const runtime = new FakeContainerRuntime();
  const containers = new ProcessContainers(runtime, area);
  containers.open("7", "worker_session");
  area.exhaust("disk");
  containers.forceReclaim("7"); // root の exit
  await containers.reclaimed("7");
  containers.open("board-call-1", "board_call");
  return { area, runtime, containers };
}

it("区画を埋めた session が終わっても、空きが戻るまでその session の当たりのままで、並ぶ Board call は止めない", async () => {
  const { runtime, containers } = await filledByFinishedSession();

  containers.checkArea();

  expect(runtime.forceReclaims).not.toContain("board-call-1");
  expect(containers.observeAllotmentHit("board-call-1")).toBeUndefined();
  expect(containers.observeAllotmentHit("7")).toMatchObject({ unit: "worker_session", resource: "disk" });
});

it("空きが戻った後にまた尽きれば、走っている Board call の当たり", async () => {
  const { area, containers } = await filledByFinishedSession();
  area.exhaust();
  containers.checkArea();

  area.exhaust("inodes");
  containers.checkArea();

  expect(containers.observeAllotmentHit("board-call-1")).toMatchObject({ unit: "board_call", resource: "inodes" });
});
