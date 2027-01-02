import { expect, it, vi } from "vitest";
import type { Clock } from "../src/clock.js";
import { type Db, openDb } from "../src/db.js";
import { GH_CLI_VERSION, GhVersionError } from "../src/gh-cli-version.js";
import { withGhVersionQuarantine } from "../src/gh-version-signal.js";
import { openQuarantineQuestion } from "../src/quarantine.js";
import { FakeClock, FakeGitHubClient } from "./fakes.js";

// ADR 0402 決定3: question は信号 —— 信号の書き込みが投げても、gh の呼び出しの結末(merge 済み)を失敗に差し替えない
it("信号の書き込みが投げても、版の門を通った merge の準備はそのまま返り、merge まで進む", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const github = new FakeGitHubClient();
  github.scriptHead(7, "abc123");
  const db = { prepare: () => { throw new Error("the board DB refused the write"); } } as unknown as Db;
  const clock = { now: () => new Date(0) } as Clock;
  const workspace = { name: "widget", path: "/fake/path" };

  await withGhVersionQuarantine(github, db, clock).prepareMerge({ workspace, number: 7, issueNumber: null }).then((merge) => merge("abc123"));

  expect(github.merged).toEqual([{ path: "/fake/path", number: 7 }]);
});

// ADR 0535 決定2: 保護ブランチの見張りは、PR の読みを通らずにこの読みから始まる —— ここで門に当たっても question が立つ
it("保護ブランチの commit の読みの版の拒否でも gh の版の question を立てる", async () => {
  const db = openDb(":memory:");
  const github = new FakeGitHubClient();
  github.scriptGhVersion("gh version 2.46.0");
  const workspace = { name: "widget", path: "/fake/path", repo: "https://github.com/acme/widget.git" };

  await expect(withGhVersionQuarantine(github, db, new FakeClock()).readCommitChecks({ workspace }, ["refs/heads/main~0"])).rejects.toThrow(GhVersionError);

  expect(openQuarantineQuestion(db, "ghVersion", null)).toBeDefined();
  db.close();
});

it("コメント編集の版の拒否で gh の版の question を立て、編集が通ると決着する", async () => {
  const db = openDb(":memory:");
  const github = new FakeGitHubClient();
  const client = withGhVersionQuarantine(github, db, new FakeClock());
  const ref = { workspace: { name: "widget", path: "/fake/path" }, issueRepo: "acme/widget", number: 1 };
  github.scriptIssue(1, { title: "bug", body: "steps", comments: [{ id: 77, body: "draft" }] });
  github.scriptGhVersion("gh version 2.46.0");
  await expect(client.editIssueComment(ref, 77, "edit")).rejects.toThrow(GhVersionError);
  expect(openQuarantineQuestion(db, "ghVersion", null)).toBeDefined();
  github.scriptGhVersion(`gh version ${GH_CLI_VERSION} (2026-11-18)`);
  await client.editIssueComment(ref, 77, "edit");
  expect(openQuarantineQuestion(db, "ghVersion", null)).toBeUndefined();
  db.close();
});
