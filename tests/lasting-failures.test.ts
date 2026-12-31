import { beforeEach, expect, it, vi } from "vitest";
import { type Db, openDb } from "../src/db.js";
import { causeMessage, createRemoteFailures, type RemoteRecheck } from "../src/lasting-failures.js";
import { openQuarantineQuestion, registerQuarantine } from "../src/quarantine.js";
import { getTask } from "../src/tasks.js";
import { FakeClock, FakeGitHubClient } from "./fakes.js";

// ADR 0553 決定8〜10 のうち、用途の持ち主の手を借りずに言える、計測と question の規則(ADR 0107 のドメイン層)。用途ごとの失敗と回復は、
// landing-github-failure-question.test.ts・issue-expansion-transient-failure.test.ts・remote-failure-question.test.ts。

const REPO = "acme/widget";
const MINUTE = 60_000;
let db: Db;
let clock: FakeClock;
let github: FakeGitHubClient;
beforeEach(() => {
  db = openDb(":memory:");
  clock = new FakeClock();
  github = new FakeGitHubClient();
});
const failuresWith = (...rechecks: RemoteRecheck[]) => createRemoteFailures({ db, clock, github, rechecks: () => rechecks });
const openId = () => openQuarantineQuestion(db, "remoteFailure", REPO)?.id;
const body = () => getTask(db, openId()!)!.purpose;

/** PR の根 `root` を、`minutes` 分をまたいで2回落とす。 */
async function failPr(failures: ReturnType<typeof failuresWith>, root: string, minutes: number) {
  failures.failed("prRead", root, REPO, `The reads of ${root} have failed`, new Error(`${root} is down`));
  await clock.advance(minutes * MINUTE);
  failures.failed("prRead", root, REPO, `The reads of ${root} have failed`, new Error(`${root} is down`));
}

it("仲介が token を出せるなら、本文に修復案内は入らない", async () => {
  await failPr(failuresWith(), "one", 10);
  await new Promise((resolve) => setImmediate(resolve));

  expect(github.repoAccessCalls).toBe(1);
  expect(body()).not.toContain("installations/new");
  expect(body()).not.toContain("github-login");
});

it("仲介が token を出せなければ、本文に修復案内と再ログインのコマンドが入る。問い合わせは1回だけで、本文が書き直されても案内は1つだけ残る", async () => {
  github.scriptUnreachable(REPO);
  const failures = failuresWith();
  await failPr(failures, "one", 10);
  await vi.waitFor(() => {
    for (const said of ["installations/new", "HTTP 404: repo_unreachable", "npm run github-login"]) expect(body()).toContain(said);
  });

  await failPr(failures, "two", 10);
  expect(body()).toContain("The reads of one have failed");
  expect(body()).toContain("The reads of two have failed");
  failures.over("prRead", "one");

  expect(body()).not.toContain("The reads of one have failed");
  expect(body().split("npm run github-login")).toHaveLength(2);
  expect(github.repoAccessCalls).toBe(1);
});

it("載っていた用途が通り、残りがまだ10分に届かなければ、本文は残りを言う", async () => {
  const failures = failuresWith();
  await failPr(failures, "one", 10);
  await failPr(failures, "two", 1);

  failures.over("prRead", "one");

  expect(body()).toContain("The reads of two have failed 2 times");
  expect(body()).not.toContain("The reads of one");
});

it("試さずに待った用途は、数え直しが10分に届けば、また本文に載る", async () => {
  const failures = failuresWith();
  await failPr(failures, "one", 10);
  const question = openId();
  failures.reset("prRead", "one");
  await failPr(failures, "two", 10);
  expect(body()).not.toContain("The reads of one");

  await failPr(failures, "one", 10);

  expect(openId()).toBe(question);
  expect(body()).toContain("The reads of one have failed 2 times");
});

it("回答の検査の途中で最後の用途が通っても、盤面は答えている途中の question を閉じない", async () => {
  const failures = failuresWith(async () => failures.over("prRead", "one"), async () => expect(openId()).toBeDefined());
  await failPr(failures, "one", 10);

  await failures.recheck(REPO);

  // 閉じるのは回答
  expect(openId()).toBeDefined();
});

it("回答の検査は、1つ落ちたら残りを確かめずにその原因で投げる", async () => {
  const second = vi.fn(async () => {});
  const failures = failuresWith(async (_, fell) => fell(new Error("still down")), second);

  await expect(failures.recheck(REPO)).rejects.toThrow("still down");
  expect(second).not.toHaveBeenCalled();
});

it("回答の検査が、用途が落ちたとも通ったとも言わずに投げれば、落ちている用途が残らなくても question は開いたままで、次の確かめ直しが通れば閉じる", async () => {
  let cutOff = true;
  const failures = failuresWith(async () => {
    failures.over("prRead", "one");
    if (cutOff) throw new Error("the board is stopping");
  });
  await failPr(failures, "one", 10);

  await expect(failures.recheck(REPO)).rejects.toThrow("the board is stopping");
  expect(openId()).toBeDefined();

  cutOff = false;
  await failures.resume();
  expect(openId()).toBeUndefined();
});

it.each<[string, RemoteRecheck]>([
  ["投げた", async () => { throw new Error("the registry cannot be read"); }],
  ["計測に載らない失敗で落ちた", async (_, fell) => fell(new Error("gh is not the pinned version"))],
])("起動の時の確かめ直しが%sなら question は開いたままで、次に通れば閉じる", async (_, first) => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  registerQuarantine(db, "remoteFailure", REPO, "GitHub was down.", clock.now());
  let recheck = first;
  const failures = failuresWith((repo, fell) => recheck(repo, fell));

  await failures.resume();
  expect(openId()).toBeDefined();

  recheck = async () => {};
  await failures.resume();
  expect(openId()).toBeUndefined();
});

it("投げられた値が文字にできなくても、本文は言える", () => {
  expect(causeMessage(Object.create(null))).toBe("[object Object]");
  expect(causeMessage("plain")).toBe("plain");
});
