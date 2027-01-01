import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { programVerbsOf } from "../src/board-sandbox.js";
import { openDb } from "../src/db.js";
import { type Role, roleOpensPrograms } from "../src/role.js";
import { floorRange, SANDBOX_STUB_PATHS } from "../src/sandbox.js";
import { registerTask } from "../src/tasks.js";
import { placeSandboxStubs } from "../src/workspace.js";
import { git, HUMAN_WEBUI, makeWorkspace } from "./harness.js";
import { tempDir } from "./temp-dir.js";

// 盤面の sandbox(ADR 0556)のドメイン: 役ごとの扱い、床から導く読み書きの範囲、重なりのために先に置く stub。

it.each<[Role, boolean]>([
  ["work", true],
  ["examinee", true],
  ["interview_root", true],
  // 成果物を書き換えられないことを盤面の sandbox が保証してから開く(#5848)
  ["review", false],
  ["probe_audit", false],
  ["memory_repair", false],
  ["routing_repair", false],
])("プログラムを起こす verb を役 %s に見せるか: %s(ADR 0556 決定6)", (role, opens) => {
  expect(roleOpensPrograms(role)).toBe(opens);
});

it("プログラムの verb は、agent 定義の許可と、役が許すことの両方が揃ったときだけ出る", () => {
  const db = openDb(":memory:");
  const plain = { title: "t", purpose: "p", completion_criteria: "c" };
  const work = registerTask(db, { type: "work", ...plain }, new Date(0), ...HUMAN_WEBUI);
  const review = registerTask(db, { type: "review", ...plain }, new Date(0), ...HUMAN_WEBUI);

  expect(programVerbsOf(db, work, true)).toEqual(["program_start", "program_output", "program_stop"]);
  expect(programVerbsOf(db, work, undefined)).toEqual([]);
  expect(programVerbsOf(db, review, true)).toEqual([]);
});

it("床の読み書きの範囲: 読みは checkout・一時領域・OS・読むだけの checkout、書きは checkout と一時領域で、read-only を運ぶ type の checkout には書けない", () => {
  const input = { workspacePath: "/area/co", temp: "/area/tmp", lib64: false, readPaths: ["/area/room"] };
  const work = floorRange({ taskType: "work", ...input });
  expect(work.denyRead).toEqual(["/"]);
  expect(work.allowRead).toEqual(["/area/co", "/area/tmp", "/usr", "/bin", "/lib", "/sbin", "/etc", "/proc", "/dev", "/area/room"]);
  expect(work.allowWrite).toEqual(["/area/co", "/area/tmp"]);
  expect(work.denyWrite).toEqual(["/area/co/.claude/settings.json", "/area/co/.claude/settings.local.json"]);
  for (const taskType of ["review", "memory_repair", "routing_repair"] as const) expect(floorRange({ taskType, ...input }).allowWrite).toEqual(["/area/tmp"]);
});

/** `git status` を、worker の env の git の設定無しで撃つ —— CLI が session の始めに撃つ git の形。 */
const plainStatus = (checkout: string) => execFileSync("git", ["status", "--porcelain"], { cwd: checkout, encoding: "utf8", env: { PATH: process.env.PATH } });

it("stub は checkout に無い path にだけ空のファイルで置き、在る file は変えず、隠した settings の場所に置いても git は変更と言わない", async () => {
  const { path: checkout } = await makeWorkspace("stubs");
  mkdirSync(join(checkout, ".claude"));
  writeFileSync(join(checkout, ".claude", "settings.json"), "{}\n");
  writeFileSync(join(checkout, ".mcp.json"), '{"mcpServers":{}}\n');
  git(checkout, "add", "-A");
  git(checkout, "commit", "-qm", "settings");
  git(checkout, "sparse-checkout", "set", "--no-cone", "/*", "!/.claude/settings.json");
  writeFileSync(join(checkout, ".git", "info", "exclude"), SANDBOX_STUB_PATHS.map((path) => `/${path}\n`).join(""));
  expect(existsSync(join(checkout, ".claude", "settings.json"))).toBe(false);

  placeSandboxStubs(checkout);

  expect(SANDBOX_STUB_PATHS.filter((path) => statSync(join(checkout, path)).size > 0)).toEqual([".mcp.json"]);
  expect(plainStatus(checkout)).toBe("");
});

it("`.claude` が symlink の checkout では、その先へ stub を置かない", async () => {
  const { path: checkout } = await makeWorkspace("stubs");
  const outside = await tempDir("tidepool-stubs-outside-");
  symlinkSync(outside, join(checkout, ".claude"));

  placeSandboxStubs(checkout);

  expect(readdirSync(outside)).toEqual([]);
  expect(existsSync(join(checkout, ".mcp.json"))).toBe(true);
});
