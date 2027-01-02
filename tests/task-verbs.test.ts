import { expect, it } from "vitest";
import { isBoardSandboxVerb } from "../src/board-sandbox.js";
import { openDb } from "../src/db.js";
import { isGitHubVerb } from "../src/github-verbs.js";
import { boardVerbsOf } from "../src/task-verbs.js";
import { boardReaders } from "./board-term-check.js";
import { finalVerbNames, registeredNames } from "./registered-names.js";

it("worker MCP に登録する盤面 verb の名前は、すべて盤面の読み手の少なくとも1つの集合(boardVerbsOf)に入る", () => {
  const db = openDb(":memory:");
  const verbs = new Set<string>(boardReaders(db, new Date("2026-12-01T00:00:00.000Z")).flatMap(([, task]) => [...boardVerbsOf(db, task.id)]));
  db.close();
  // MCP の登録と Codex の宣言は同じ集合を読むので、集合に書き忘れた verb は両方から消え、両者の一致のテスト(ADR 0125 決定2)では捕まらない。
  // GitHub の verb と盤面の sandbox の verb は集合の外で、githubVerbSurface と boardSandboxVerbsOf が足す
  expect([...registeredNames("mcp.ts"), ...finalVerbNames()].filter((name) => !isGitHubVerb(name) && !isBoardSandboxVerb(name) && !verbs.has(name))).toEqual([]);
});
