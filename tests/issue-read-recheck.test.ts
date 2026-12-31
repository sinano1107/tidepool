import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type Db, openDb } from "../src/db.js";
import { createRemoteFailures, type RemoteFailures } from "../src/lasting-failures.js";
import { openQuarantineQuestion, registerQuarantine } from "../src/quarantine.js";
import { RegistryUnreadableError } from "../src/registry-unreadable-error.js";
import { type Scheduler, startScheduler } from "../src/scheduler.js";
import { Slot } from "../src/slot.js";
import { issueRepoOf, registerTask } from "../src/tasks.js";
import { type WorkspaceConfig, WorkspaceRepoMismatchError } from "../src/workspace.js";
import { FakeClock, FakeGitHubClient, fakeContainers, noRetrospectiveCalls, ScriptedWorker } from "./fakes.js";
import { HUMAN_WEBUI } from "./harness.js";

// ADR 0553 決定4・10 の、issue の読みの確かめ直し(ADR 0107 のドメイン層)。poll から見える続く失敗と回復は issue-expansion-transient-failure.test.ts。

const MINUTE = 60_000;
const DOWN = new Error("GitHub is down");
let db: Db;
let clock: FakeClock;
let github: FakeGitHubClient;
let places: Record<string, WorkspaceConfig>;
/** 置けば、その workspace を解決できない。 */
let unresolvable: Record<string, Error>;
let scheduler: Scheduler;
let failures: RemoteFailures;

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  db = openDb(":memory:");
  clock = new FakeClock();
  github = new FakeGitHubClient();
  const placeOf = (name: string) => ({ name, path: `/nowhere/${name}`, repo: `https://github.com/acme/${name}.git` }) as WorkspaceConfig;
  places = { reef: placeOf("reef"), lagoon: placeOf("lagoon") };
  unresolvable = {};
});
afterEach(() => {
  scheduler.stop();
  vi.restoreAllMocks();
});

function start() {
  failures = createRemoteFailures({ db, clock, github, rechecks: () => [scheduler.recheckIssueReads] });
  scheduler = startScheduler({
    retrospectiveCalls: noRetrospectiveCalls,
    converge: async () => [],
    db,
    clock,
    slot: new Slot(),
    worker: new ScriptedWorker(clock),
    containers: fakeContainers(),
    onSpawnFailed: () => {},
    onRecordContainerFailed: () => {},
    onPickupStopped: () => {},
    onInstructionStop: () => {},
    github,
    remoteFailures: failures,
    resolveWorkspace: (name) => {
      const failure = unresolvable[name!];
      if (failure) throw failure;
      return places[name!]!;
    },
    // 本体に入った poll は「最後の poll の失敗」に残る
    taskExecutionCandidates: () => {
      throw new Error("the poll ran");
    },
  });
}

/** `workspace` の repo の issue を待つ task。返すのは repo。 */
function issueTask(workspace: string, number: number): string {
  const repo = issueRepoOf(places[workspace]!)!;
  registerTask(db, { type: "work", workspace, github_issue_number: number, issue_repo: repo }, clock.now(), ...HUMAN_WEBUI);
  github.scriptIssue(number, { title: "t", body: "b", comments: [] });
  return repo;
}
const failingRepos = () => failures.issueReadWaits().map(({ repo }) => repo);

it.each<[string, () => void, boolean]>([
  ["宣言が覚えた repo と食い違えば、その issue は飛ばされ", () => {
    places.reef!.checkRememberedRepo = () => {
      throw new WorkspaceRepoMismatchError("workspace reef remembers another repo");
    };
  }, false],
  ["workspace を解決できなければ、その repo は落ちたままで", () => {
    unresolvable.reef = new RegistryUnreadableError({ quarantine: "registryUnreadable", value: null, reason: "the registry does not parse" });
  }, true],
])("落ちている2つの repo のうち先に確かめ直す方の%s、もう片方は同じ1分のうちに確かめ直される", async (_, breakReef, reefStillFails) => {
  start();
  const reef = issueTask("reef", 1);
  const lagoon = issueTask("lagoon", 2);
  github.scriptIssueFailure(DOWN);
  for (const repo of [reef, lagoon]) await scheduler.recheckIssueReads(repo, () => {});
  expect(failingRepos()).toEqual([reef, lagoon]);

  breakReef();
  github.scriptIssueFailure(null);
  await clock.advance(MINUTE);

  await vi.waitFor(() => expect(failingRepos()).toEqual(reefStillFails ? [reef] : []));
});

it("確かめ直しの間に落ちた読みも、その確かめ直しが通って計測から外せば、poll が走る", async () => {
  start();
  const repo = issueTask("reef", 1);
  let answer!: () => void;
  vi.spyOn(github, "waitingOn").mockReturnValueOnce(new Promise((resolve) => (answer = () => resolve([]))));
  const passing = scheduler.recheckIssueReads(repo, () => {});
  github.scriptIssueFailure(DOWN);
  await scheduler.recheckIssueReads(repo, () => {});
  expect(failingRepos()).toEqual([repo]);

  github.scriptIssueFailure(null);
  answer();
  await passing;

  expect(failingRepos()).toEqual([]);
  await vi.waitFor(() => expect(scheduler.lastPollFailure()?.message).toBe("the poll ran"));
});

it.each<[string, () => Promise<never[]>]>([
  ["落ちて", () => Promise.reject(DOWN)],
  ["通って", () => Promise.resolve([])],
])("確かめ直しの読みの間に盤面が止まれば、読みが%sも、起動の時の確かめ直しは question を閉じず、回答は拒まれる", async (_, end) => {
  const repo = issueTask("reef", 1);
  registerQuarantine(db, "remoteFailure", repo, "GitHub was down.", clock.now());
  start();
  let finish!: () => void;
  const held = new Promise<void>((resolve) => (finish = resolve));
  vi.spyOn(github, "waitingOn").mockImplementation(() => held.then(end));

  const resuming = failures.resume();
  const answering = expect(failures.recheck(repo)).rejects.toThrow("the board is stopping");
  scheduler.stop();
  finish();

  await answering;
  await resuming;
  expect(openQuarantineQuestion(db, "remoteFailure", repo)).toBeDefined();
});
