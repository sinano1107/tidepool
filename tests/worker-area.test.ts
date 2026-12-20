import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { workerArea } from "../src/worker-area.js";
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

it("inode の数を数えない filesystem では、空きの inode が 0 でも尽きたと読まない", async () => {
  const { path } = await host();

  expect(workerArea([], { path, usage: () => ({ bsize: 4096, blocks: 10_000, bavail: 5000, files: 0, ffree: 0 }) }).exhausted()).toBeUndefined();
});
