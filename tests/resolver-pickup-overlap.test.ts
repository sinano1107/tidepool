import { expect, it, vi } from "vitest";
import type { AssigneeDeps } from "../src/assignee.js";
import { RemoteSideError } from "../src/github-auth.js";
import { createLanding, registerPrPromotionFailureQuestion, resolverPickupAwaits } from "../src/landing.js";
import type { MergeDial } from "../src/registry.js";
import { getTask, pickupTask, recordPrOpened, registerResolver, type Task } from "../src/tasks.js";
import { FakeGitHubClient } from "./fakes.js";
import { checkoutTaskBranch, commitWork, GIT_FIXTURE_TEST_TIMEOUT, git, headRepoRecord, makeLandingWorkspace } from "./harness.js";
import { AWAITING_APPROVAL, finish, landingWork, mergeQuestions, openBoard, profile, promotionFailures, pushPrHead, recheckFor, recordPushedHeadRepo } from "./landing-fixture.js";

// ADR 0482 決定7 / ADR 0492 決定2: 根の解き手の pickup は、path が重なり人間を待たずに着地へ進む根と、path が重なる先の解き手を待つ。
// 重なりは各根の `task/<root>` が保護ブランチに対して変える path で読む。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

async function overlapBoard(name: string, assigneeDeps?: AssigneeDeps) {
  const { workspace, publish } = await makeLandingWorkspace(name);
  const { db, clock } = await openBoard();
  const github = new FakeGitHubClient();
  let wakes = 0;
  const landing = createLanding({
    defaultAgentName: "tako", db, clock, workspace, github, assigneeDeps, resolveAuthority: () => profile("auto_if_ci_green"), pollNow: () => void wakes++,
  });
  /** `file` を変えた `task/<root>` を持つ done の根。 */
  const root = (file: string): Task => {
    const work = landingWork(db, clock);
    checkoutTaskBranch(db, workspace, work.id);
    commitWork(workspace.path, file, `${work.id}\n`);
    git(workspace.path, "checkout", "main");
    return finish(db, clock, work);
  };
  /** 盤面が根を push して PR を開いた —— `auto_if_ci_green` なら無人 merge のキュー、`escalate` なら merge question が人間を待つ。 */
  const openPr = (r: Task, prNumber: number, merge: MergeDial) => {
    const pushed = pushPrHead(github, workspace, r.id, prNumber);
    git(workspace.path, "update-ref", headRepoRecord(workspace, `task/${r.id}`), pushed);
    recordPushedHeadRepo(db, r.id, workspace);
    recordPrOpened(db, getTask(db, r.id)!, prNumber, pushed, clock.now(), { merge }, undefined);
  };
  /** 根の追いつきの解き手(保護ブランチとの conflict)。 */
  const resolverOf = (r: Task, counterpart = "refs/remotes/origin/main"): Task =>
    registerResolver(db, getTask(db, r.id)!, { mark: { target: `task/${r.id}`, counterpart }, conflicted: ["shared.txt"], prNumber: null }, clock.now())!;
  const awaits = (resolver: Task) => [...resolverPickupAwaits(db, workspace, getTask(db, resolver.id)!)][0]?.task_id;
  return { db, clock, github, publish, landing, root, openPr, resolverOf, awaits, wakes: () => wakes };
}

it("path が重なり無人 merge のキューにいる根を解き手は待ち、その根が merge された後は待たない", async () => {
  const b = await overlapBoard("resolver-overlap-queue");
  const resolver = b.resolverOf(b.root("shared.txt"));
  const landing = b.root("shared.txt");
  b.openPr(landing, 2, "auto_if_ci_green");

  expect(b.awaits(resolver)).toBe(landing.id);

  await b.landing.tick("auto_merge");
  expect(b.github.merged).toHaveLength(1);
  expect(b.awaits(resolver)).toBeUndefined();
});

// 待つ解き手が次の契機まで待たされないように、tick は行が merge されてキューを外れたときだけ pickup の poll を突く
it("無人 merge の tick は、行がキューに残る回も question になった回も pickup の poll を突かず、merge で行が外れた回に突く", async () => {
  const b = await overlapBoard("resolver-overlap-wake");
  b.openPr(b.root("shared.txt"), 2, "auto_if_ci_green");
  b.github.scriptCiStatus("pending");

  await b.landing.tick("auto_merge");
  expect(b.wakes()).toBe(0);

  b.github.scriptCiStatus("success");
  await b.landing.tick("auto_merge");
  expect(b.github.merged).toHaveLength(1);
  expect(b.wakes()).toBe(1);

  b.openPr(b.root("other.txt"), 3, "auto_if_ci_green");
  b.github.scriptChecks(AWAITING_APPROVAL);
  await b.landing.tick("auto_merge");
  expect(mergeQuestions(b.db)).toHaveLength(1);
  expect(b.wakes()).toBe(1);
});

it("path が重ならないキューの根は待たない", async () => {
  const b = await overlapBoard("resolver-overlap-queue-apart");
  const resolver = b.resolverOf(b.root("shared.txt"));
  b.openPr(b.root("other.txt"), 2, "auto_if_ci_green");

  expect(b.awaits(resolver)).toBeUndefined();
});

it("path が重なっても merge question で人間を待つ根は待たない", async () => {
  const b = await overlapBoard("resolver-overlap-human");
  const resolver = b.resolverOf(b.root("shared.txt"));
  b.openPr(b.root("shared.txt"), 2, "escalate");

  expect(b.awaits(resolver)).toBeUndefined();
});

it("path が重なっても、昇格の question が開いているキューの根は待たない", async () => {
  const b = await overlapBoard("resolver-overlap-promotion-question");
  const resolver = b.resolverOf(b.root("shared.txt"));
  const stopped = b.root("shared.txt");
  b.openPr(stopped, 2, "auto_if_ci_green");
  registerPrPromotionFailureQuestion(b.db, getTask(b.db, stopped.id)!, "the declared repo does not match", b.clock.now(), undefined, null, true);

  expect(b.awaits(resolver)).toBeUndefined();
});

it("path が重なっても、解き手を立てられず作業台に倒れたキューの根は待たない", async () => {
  const b = await overlapBoard("resolver-overlap-workbench", { agentRegistered: () => false });
  const resolver = b.resolverOf(b.root("shared.txt"));
  const fallen = b.root("shared.txt");
  b.openPr(fallen, 2, "auto_if_ci_green");
  b.publish("shared.txt", "protected version\n", "move main on GitHub");
  b.github.scriptMergeable(2, "CONFLICTING");
  await b.landing.tick("auto_merge");
  expect(promotionFailures(b.db, fallen.id)).toHaveLength(1);

  expect(b.awaits(resolver)).toBeUndefined();
});

it("キューの根に解き手が生きていれば(conflict している)その根は待たず、後ろの解き手も待たない", async () => {
  const b = await overlapBoard("resolver-overlap-conflicting");
  const resolver = b.resolverOf(b.root("shared.txt"));
  const conflicting = b.root("shared.txt");
  b.openPr(conflicting, 2, "auto_if_ci_green");
  b.resolverOf(conflicting);

  expect(b.awaits(resolver)).toBeUndefined();
});

it("path が重なる先の解き手を待ち、走っている解き手は pickup 順に依らず先にいる。重ならない解き手は待たない", async () => {
  const b = await overlapBoard("resolver-overlap-resolvers");
  const first = b.resolverOf(b.root("shared.txt"));
  const second = b.resolverOf(b.root("shared.txt"));
  const apart = b.resolverOf(b.root("other.txt"));

  expect(b.awaits(second)).toBe(first.id);
  expect(b.awaits(first)).toBeUndefined();
  expect(b.awaits(apart)).toBeUndefined();

  pickupTask(b.db, getTask(b.db, second.id)!, "tako", b.clock.now());
  expect(b.awaits(first)).toBe(second.id);
});

it("根の解き手は先の merge back の解き手を待たず、merge back の解き手は重なるキューの根も先の根の解き手も待たない", async () => {
  const b = await overlapBoard("resolver-overlap-merge-back");
  b.resolverOf(b.root("shared.txt"), "refs/heads/task/carried");
  const rootResolver = b.resolverOf(b.root("shared.txt"));
  expect(b.awaits(rootResolver)).toBeUndefined();

  b.openPr(b.root("shared.txt"), 2, "auto_if_ci_green");
  const mergeBack = b.resolverOf(b.root("shared.txt"), "refs/heads/task/carried");
  expect(b.awaits(mergeBack)).toBeUndefined();
});

// ADR 0553 決定7
it("path が重なるキューの根は、収束が remote を待って立てた question が開いていても、盤面が撃ち続けるので待つ", async () => {
  const b = await overlapBoard("resolver-overlap-remote");
  const resolver = b.resolverOf(b.root("shared.txt"));
  const retried = b.root("shared.txt");
  b.openPr(retried, 2, "auto_if_ci_green");
  b.publish("direct.txt", "advanced\n", "commit on main");
  b.github.scriptMergeable(2, "CONFLICTING");
  b.github.scriptFindFailure(new RemoteSideError("HTTP 502: Bad Gateway"));
  await b.landing.tick("auto_merge");
  await recheckFor(b, 11);
  expect(promotionFailures(b.db, retried.id)).toHaveLength(1);

  expect(b.awaits(resolver)).toBe(retried.id);
});
