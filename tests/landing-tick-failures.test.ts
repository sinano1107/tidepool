import { expect, it, vi } from "vitest";
import { GhVersionError } from "../src/gh-cli-version.js";
import { CheckoutHostError, GitToolError } from "../src/git.js";
import { RemoteSideError } from "../src/github-auth.js";
import { createLanding, type Landing, LandingRefCheckError } from "../src/landing.js";
import { RemoteRepositoryMismatchError } from "../src/pickup-predicates.js";
import { openQuarantineValues } from "../src/quarantine.js";
import { RegistryUnreadableError } from "../src/registry-unreadable-error.js";
import { DeclaredRepoMismatchError, UnknownWorkspaceError, WorkspaceRepoMismatchError } from "../src/workspace.js";
import { GIT_FIXTURE_TEST_TIMEOUT, shimGit, whenPrepared } from "./harness.js";
import { breakPackedRefs, finish, MINUTE, mergeQuestions, openPushedPr, profile, promotionFailures, pushOutsideBoard, readOnNextTick, UNVERIFIED_REFS } from "./landing-fixture.js";

// Where the auto-merge tick sends the failures it catches, for the families no other test covers (ADR 0522). The issues
// named in the table (src/failure-table.ts) decide the cells marked "copied".

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

const DRIFT = new UnknownWorkspaceError("reef");
const REGISTRY_STOP = new RegistryUnreadableError({ quarantine: "registryUnreadable", value: null, reason: "the registry does not parse" });
const REMEMBERED = new WorkspaceRepoMismatchError("remembered another repo");
const DECLARED = new DeclaredRepoMismatchError("recorded another repo");
const REMOTE_MISMATCH = new RemoteRepositoryMismatchError("origin points elsewhere");
const GH_VERSION = new GhVersionError("gh version mismatch");
const REF_CHECK = new LandingRefCheckError("could not verify refs");
const GIT = new GitToolError("git failed");
const HOST = new CheckoutHostError("the host is out of space");
const BUG = new TypeError("a board bug");

const named = (...errors: Error[]) => errors.map((error) => [error.constructor.name, error] as const);

/** A finished root whose PR #1 waits in the auto-merge queue with CI green, and what the tick logs. */
async function queuedPr(name: string) {
  const pr = await openPushedPr(name, "auto_if_ci_green");
  finish(pr.db, pr.clock, pr.work);
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  const asked = () => ({ merge: mergeQuestions(pr.db).length, promotion: promotionFailures(pr.db, pr.work.id).length });
  return { ...pr, logged, asked };
}

const STAYS_QUEUED = expect.stringContaining("auto-merge of PR #1 ");

// ADR 0549 決定3. A failure of no family in one tick is in landing-2.test.ts, the repo mismatch in landing-pr-repo.test.ts.
it.each(named(DRIFT, REMOTE_MISMATCH, GIT, HOST, BUG))("%s で落ちた PR は、log に出てキューに残り、10分続けば根に question が1枚立って、log にも出続ける", async (_, failure) => {
  const { landing, clock, github, logged, asked } = await queuedPr("tick-lasts");
  const read = vi.spyOn(github, "readPullRequest").mockRejectedValue(failure);

  await landing.tick("auto_merge");
  expect(asked()).toEqual({ merge: 0, promotion: 0 });
  await clock.advance(10 * MINUTE);
  await landing.tick("auto_merge");
  await landing.tick("auto_merge");

  expect(logged.mock.calls).toEqual(Array.from({ length: 3 }, () => [STAYS_QUEUED, failure]));
  expect(asked()).toEqual({ merge: 0, promotion: 1 });
  read.mockRestore();
  expect(await readOnNextTick(landing, github)).toEqual([1]);
});

// ADR 0378 決定8 / ADR 0402 決定3 / ADR 0549 決定3
it.each(named(REGISTRY_STOP, REMEMBERED, GH_VERSION))("%s で落ちた PR は、止まりが信号を持つので、log にも出さずにキューに残る", async (_, failure) => {
  const { landing, github, logged, asked } = await queuedPr("tick-waits");
  vi.spyOn(github, "readPullRequest").mockRejectedValueOnce(failure);

  await landing.tick("auto_merge");

  expect(logged).not.toHaveBeenCalled();
  expect(asked()).toEqual({ merge: 0, promotion: 0 });
  expect(await readOnNextTick(landing, github)).toEqual([1]);
});

// ADR 0403 決定4
it("ref の比較が workspace を止めた PR は、log にも出さずにキューに残る", async () => {
  const { db, workspace, landing, logged, asked } = await queuedPr("tick-refs-refused");
  breakPackedRefs(workspace);

  await landing.tick("auto_merge");

  expect(openQuarantineValues(db, "workspace")).toEqual([workspace.name]);
  expect(logged).not.toHaveBeenCalled();
  expect(asked()).toEqual({ merge: 0, promotion: 0 });
});

// ADR 0545 決定2 / ADR 0549 決定3. The convergence, which checks the same root, asks at once (landing-convergence-failures.test.ts).
it.each(UNVERIFIED_REFS)("ref の確認が%sに落ちた PR は、workspace を止めず、log に出てキューに残り、10分続けば根に question が立つ", async (_, arrange, reason) => {
  const { db, clock, landing, github, logged, asked } = await queuedPr("tick-refs-unverified");
  await arrange(db);

  await landing.tick("auto_merge");

  expect(openQuarantineValues(db, "workspace")).toEqual([]);
  expect(asked()).toEqual({ merge: 0, promotion: 0 });
  expect(logged.mock.calls).toEqual([[STAYS_QUEUED, expect.objectContaining({ message: expect.stringContaining(reason) })]]);
  expect(github.merged).toEqual([]);
  await clock.advance(10 * MINUTE);
  expect(await readOnNextTick(landing, github)).toEqual([1]);
  expect(openQuarantineValues(db, "workspace")).toEqual([]);
  expect(asked()).toEqual({ merge: 0, promotion: 1 });
});

it("食い違いの question を立てられなくても、tick は落ちずに理由を log に出し、次の tick が立てる", async () => {
  const { db, work, landing, github, logged, asked } = await queuedPr("tick-mismatch-unasked");
  vi.spyOn(github, "readPullRequest").mockRejectedValueOnce(DECLARED).mockRejectedValueOnce(DECLARED);
  db.exec("CREATE TEMP TRIGGER fail_question BEFORE INSERT ON tasks WHEN NEW.type = 'question' BEGIN SELECT RAISE(ABORT, 'question insert failed'); END");

  await expect(landing.tick("auto_merge")).resolves.toBeUndefined();

  expect(logged.mock.calls).toEqual([
    [expect.stringContaining(`could not ask about the repo mismatch for root ${work.id}`), expect.objectContaining({ message: "question insert failed" })],
  ]);
  expect(asked()).toEqual({ merge: 0, promotion: 0 });
  db.exec("DROP TRIGGER fail_question");
  await landing.tick("auto_merge");
  expect(asked()).toEqual({ merge: 0, promotion: 1 });
});

/** A green PR whose head was pushed outside the board, after a tick in which comparing its content failed. */
async function uncomparedHead(name: string, failure: Error) {
  const pr = await queuedPr(name);
  await pushOutsideBoard(pr.workspace, pr.work.id);
  whenPrepared(pr.db, "(id = @root OR (type = 'work' AND status = 'done'))", () => { throw failure; });
  await pr.landing.tick("auto_merge");
  return pr;
}

// ADR 0387 決定1 / ADR 0242 決定3
it.each(named(DRIFT, REMOTE_MISMATCH, GIT, HOST, BUG))("PR の内容を %s で比べられなければ、盤面の外の head として merge question になる", async (_, failure) => {
  const { logged, asked, github } = await uncomparedHead("content-unread", failure);

  expect(asked()).toEqual({ merge: 1, promotion: 0 });
  expect(github.merged).toEqual([]);
  expect(logged).not.toHaveBeenCalled();
});

it.each([
  ["registry の止まりは log にも出ない", REGISTRY_STOP, 0, 0],
  ["確かめられない ref は log に出る", REF_CHECK, 0, 1],
  ["宣言が覚えた repo との違いは log にも出ない", REMEMBERED, 0, 0],
  ["repo の食い違いは根を止める", DECLARED, 1, 0],
] as const)("PR の内容の比較が止まれば、比べられないに数えず、merge question を立てない: %s", async (_, failure, promotion, logs) => {
  const { logged, asked } = await uncomparedHead("content-stopped", failure);

  expect(asked()).toEqual({ merge: 0, promotion });
  expect(logged.mock.calls).toEqual(Array.from({ length: logs }, () => [STAYS_QUEUED, failure]));
});

// ADR 0549 決定4. gh's own failure to merge is in landing-2.test.ts.
it("merge の token が取れなければ、question を立てずに log に出してキューに残し、次の tick が撃ち直す", async () => {
  const { landing, github, logged, asked } = await queuedPr("merge-token");
  const failure = new RemoteSideError("the broker refused a token");
  vi.spyOn(github, "prepareMerge").mockRejectedValueOnce(failure);

  await landing.tick("auto_merge");
  expect(asked()).toEqual({ merge: 0, promotion: 0 });
  expect(github.merged).toEqual([]);
  expect(logged.mock.calls).toEqual([[STAYS_QUEUED, failure]]);

  await landing.tick("auto_merge");
  expect(github.merged).toHaveLength(1);
  expect(asked()).toEqual({ merge: 0, promotion: 0 });
});

/** The merge section fails in every tick: `asked` says nothing for a failure that is gone in a minute, and one question on the root once it lasts ten. */
async function lastsInMergeSection({ db, clock, work, github, logged, asked }: Awaited<ReturnType<typeof queuedPr>>, landing: Landing, reason: string) {
  await landing.tick("auto_merge");
  expect(landing.queueReasonOf(work.id)).toEqual({ failing: "step_failed" });
  await clock.advance(MINUTE);
  await landing.tick("auto_merge");
  expect(asked()).toEqual({ merge: 0, promotion: 0 });

  await clock.advance(9 * MINUTE);
  await landing.tick("auto_merge");
  await landing.tick("auto_merge");
  expect(asked()).toEqual({ merge: 0, promotion: 1 });
  expect(promotionFailures(db, work.id)[0]!.purpose).toContain(reason);
  expect(github.merged).toEqual([]);
  expect(logged).not.toHaveBeenCalled();
}

// ADR 0549 決定4: the client checks the destination once more right before it starts gh
it.each(named(DRIFT, REMOTE_MISMATCH))("merge を撃つ手が gh を起動する前に %s で落ちる PR は、merge の失敗でなく続く失敗に数え、merge せずキューに残す", async (_, failure) => {
  const pr = await queuedPr("merge-not-fired");
  pr.github.scriptMergeFailure(1, failure);

  await lastsInMergeSection(pr, pr.landing, failure.message);
});

// ADR 0549 決定4 / ADR 0433 決定8
it("無人 merge の最後の同期区間の盤面のバグも、続く失敗に数え、merge しない", async () => {
  const pr = await queuedPr("merge-section-bug");
  const { db, clock, workspace, github } = pr;
  let armed = false;
  const landing = createLanding({
    defaultAgentName: "tako", db, clock, workspace, github,
    resolveAuthority: () => {
      if (!armed) return profile("auto_if_ci_green");
      armed = false;
      throw BUG;
    },
  });
  const prepare = github.prepareMerge.bind(github);
  vi.spyOn(github, "prepareMerge").mockImplementation(async (ref) => {
    armed = true;
    return prepare(ref);
  });

  await lastsInMergeSection(pr, landing, BUG.message);
});

// ADR 0444 決定4 / ADR 0378 決定8 / ADR 0402 決定3 / ADR 0549 決定3. The repo mismatch is in landing-pr-repo.test.ts.
it.each([
  ["registry の止まりは log にも出ない", REGISTRY_STOP, 0],
  ["確かめられない ref は log に出る", REF_CHECK, 1],
  ["宣言が覚えた repo との違いは log にも出ない", REMEMBERED, 0],
  ["gh の版の不一致は log にも出ない", GH_VERSION, 0],
] as const)("merge を撃つ手が止まれば、merge の失敗に数えず、PR はキューに残る: %s", async (_, failure, logs) => {
  const { landing, github, logged, asked } = await queuedPr("merge-stopped");
  vi.spyOn(github, "prepareMerge").mockRejectedValue(failure);

  await landing.tick("auto_merge");

  expect(asked()).toEqual({ merge: 0, promotion: 0 });
  expect(logged.mock.calls).toEqual(Array.from({ length: logs }, () => [STAYS_QUEUED, failure]));
  expect(await readOnNextTick(landing, github)).toEqual([1]);
});

// ADR 0549 決定4
it.each([
  ["git の道具の失敗", "fatal: the object store cannot be read"],
  ["host の失敗", "fatal: write error: No space left on device"],
])("merge の直前の履歴の検査が%sで落ちる PR も、続く失敗に数え、merge せずキューに残す", async (_, stderr) => {
  const pr = await queuedPr("references-unread");
  await shimGit({ fails: ["--no-show-signature", stderr] });

  await lastsInMergeSection(pr, pr.landing, "Could not inspect PR #1's head");
});

// ADR 0549 決定4
it("merge の直前の失敗が1分で消えれば、question は立たず、PR は merge される", async () => {
  const { landing, clock, github, asked } = await queuedPr("merge-section-blip");
  vi.spyOn(github, "prepareMerge").mockResolvedValueOnce(async () => { throw DRIFT; });
  await landing.tick("auto_merge");
  expect(github.merged).toEqual([]);
  await clock.advance(MINUTE);

  await landing.tick("auto_merge");

  expect(github.merged).toHaveLength(1);
  expect(asked()).toEqual({ merge: 0, promotion: 0 });
});
