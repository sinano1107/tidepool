import type { FailureFamily } from "./failure-family.js";

/** Where a cell's destination comes from (ADR 0522 決定3). `adr` is a citation address: "0433 決定3" is ADR 0433 決定3. */
type Provenance =
  | { kind: "decided"; adr: string }
  | { kind: "copied"; issue: number } // no decision found; the issue decides
  | { kind: "lagging"; adr: string; issue: number } // differs from the decision; the issue corrects it
  | { kind: "unreached" }; // same destination as the column's `unclassified`

type Cell<D extends string = string> = { to: D; from: Provenance };
type Column = Record<FailureFamily, Cell>;

const decided = <D extends string>(to: D, adr: string): Cell<D> => ({ to, from: { kind: "decided", adr } });
const copied = <D extends string>(to: D, issue: number): Cell<D> => ({ to, from: { kind: "copied", issue } });
const lagging = <D extends string>(to: D, adr: string, issue: number): Cell<D> => ({ to, from: { kind: "lagging", adr, issue } });
const unreached = <D extends string>(to: D): Cell<D> => ({ to, from: { kind: "unreached" } });
/** One cell for the families it names. They are named, so a new family leaves the column a type error. */
const cells = <D extends string, F extends FailureFamily>(cell: Cell<D>, ...families: F[]) =>
  Object.fromEntries(families.map((family) => [family, cell])) as Record<F, Cell<D>>;

/** `rest` for every family but `unclassified`: for the stages and reads whose work throws no typed failure. A new family gets one line here and
 *  is "unreached" in all of them at once, with no cell left empty to say so: whoever adds it checks whether it reaches any of them. */
const allButUnclassified = <T>(rest: T, unclassified: T): Record<FailureFamily, T> => ({
  namedPlaceSide: rest,
  gitTool: rest,
  remoteSide: rest,
  host: rest,
  copyOverLimit: rest,
  stopRaised: rest,
  refsMoved: rest,
  drift: rest,
  declaredRepo: rest,
  rememberedRepo: rest,
  ghVersion: rest,
  firstCaptureRefused: rest,
  firstCaptureUnresolved: rest,
  unresolvableAgent: rest,
  recordContainer: rest,
  noReturnLineage: rest,
  remoteMismatch: rest,
  belongingMark: rest,
  checkoutUnreadable: rest,
  unclassified,
});

/** The pickup's stages before it holds the slot. Destinations: `passOn` rethrows, in the end to the poll's catch; `placeQuarantine` stops the
 *  place that failed; `guidedPlaceQuarantine` also asks whether the board can reach its repo, and adds the repair guidance when it cannot;
 *  `waitForRemote` stops nothing: the tasks that open the place wait while the board asks its remote again. */
const BEFORE_SLOT_PICKUP = {
  /** The entrance's gate, on the places the head opens. `copied` is what its catch does with a failure it does not look at (#5081). */
  pickupEntrance: {
    ...cells(copied("guidedPlaceQuarantine", 5081), "namedPlaceSide", "gitTool", "drift", "unclassified"),
    host: decided("passOn", "0433 決定5"),
    copyOverLimit: decided("passOn", "0477 決定3"),
    stopRaised: decided("passOn", "0444 決定4"),
    rememberedRepo: decided("placeQuarantine", "0378 決定8"),
    remoteMismatch: decided("placeQuarantine", "0378 決定3"),
    belongingMark: decided("placeQuarantine", "0436 決定4"),
    ...cells(
      unreached("guidedPlaceQuarantine"),
      "remoteSide", "refsMoved", "declaredRepo", "ghVersion", "firstCaptureRefused", "firstCaptureUnresolved", "unresolvableAgent", "recordContainer",
      "noReturnLineage", "checkoutUnreadable",
    ),
  },
  /** The reads of the head's named place after the entrance: a resolver's overlap and clean merge, the content floor, and what met dependencies require. `copied` as above. */
  pickupPlaceRead: {
    // The protected branch's copy is fetched before the clean merge of a root's resolver, and before a closed dependency pins its tip
    remoteSide: decided("waitForRemote", "0553 決定2"),
    ...cells(copied("guidedPlaceQuarantine", 5081), "gitTool", "host", "refsMoved", "drift", "unclassified"),
    stopRaised: decided("passOn", "0444 決定4"),
    declaredRepo: decided("passOn", "0419 決定2"),
    rememberedRepo: decided("passOn", "0378 決定8"),
    remoteMismatch: decided("placeQuarantine", "0378 決定3"),
    belongingMark: decided("placeQuarantine", "0436 決定4"),
    ...cells(
      unreached("guidedPlaceQuarantine"),
      "namedPlaceSide", "copyOverLimit", "ghVersion", "firstCaptureRefused", "firstCaptureUnresolved", "unresolvableAgent", "recordContainer",
      "noReturnLineage", "checkoutUnreadable",
    ),
  },
  /** All the gates of one head. */
  pickupTaskGates: {
    ...cells(decided("passOn", "0294 決定1"), "host", "drift", "remoteMismatch", "unclassified"),
    stopRaised: decided("passOn", "0444 決定4"),
    declaredRepo: decided("repoDisagreement", "0419 決定2"),
    // The check that throws it stopped the workspace
    rememberedRepo: decided("skipHead", "0378 決定8"),
    ...cells(
      unreached("passOn"),
      "namedPlaceSide", "gitTool", "remoteSide", "copyOverLimit", "refsMoved", "ghVersion", "firstCaptureRefused", "firstCaptureUnresolved", "unresolvableAgent",
      "recordContainer", "noReturnLineage", "belongingMark", "checkoutUnreadable",
    ),
  },
  /** Reading the execution settings a head can run with. */
  pickupCandidates: {
    stopRaised: decided("passOn", "0403 決定5"),
    unresolvableAgent: decided("agentQuarantine", "0012"),
    unclassified: decided("passOn", "0294 決定1"),
    ...cells(
      unreached("passOn"),
      "namedPlaceSide", "gitTool", "remoteSide", "host", "copyOverLimit", "refsMoved", "drift", "declaredRepo", "rememberedRepo", "ghVersion", "firstCaptureRefused",
      "firstCaptureUnresolved", "recordContainer", "noReturnLineage", "remoteMismatch", "belongingMark", "checkoutUnreadable",
    ),
  },
  /** An issue the head's gate could not read (`FAILED_READS.issueRead`). Counting the failures in a row, and the question, are `countFailure`'s own. */
  issueExpansion: {
    remoteSide: decided("countFailure", "0328 決定3"),
    ghVersion: decided("raisedStop", "0402 決定4"),
    ...cells(copied("countFailure", 4091), "drift", "remoteMismatch"),
    unclassified: decided("countFailure", "0328 決定3"),
    ...cells(
      unreached("countFailure"),
      "namedPlaceSide", "gitTool", "host", "copyOverLimit", "stopRaised", "refsMoved", "declaredRepo", "rememberedRepo", "firstCaptureRefused",
      "firstCaptureUnresolved", "unresolvableAgent", "recordContainer", "noReturnLineage", "belongingMark", "checkoutUnreadable",
    ),
  },
  /** The recheck of the remote a pickup's fetch got no answer from. `pickUpAgain` lets the pickup itself meet any other failure and send it on. */
  workspaceFetchRecheck: {
    ...allButUnclassified(unreached("pickUpAgain"), decided("pickUpAgain", "0553 決定4")),
    remoteSide: decided("countFailure", "0553 決定4"),
  },
  /** The poll's own catches. `pollFailure` keeps the last failure and asks when they go on, unless the registry's stop is open. */
  poll: {
    ...cells(decided("pollFailure", "0294 決定1"), "host", "drift", "remoteMismatch", "unclassified"),
    stopRaised: decided("pollFailure", "0403 決定5"),
    ...cells(
      unreached("pollFailure"),
      "namedPlaceSide", "gitTool", "remoteSide", "copyOverLimit", "refsMoved", "declaredRepo", "rememberedRepo", "ghVersion", "firstCaptureRefused",
      "firstCaptureUnresolved", "unresolvableAgent", "recordContainer", "noReturnLineage", "belongingMark", "checkoutUnreadable",
    ),
  },
} satisfies Record<string, Column>;

/** The pickup's hands whose failure must not stop their stage. They do the same; they are apart because their cells come from different places. */
const PICKUP_SIDE_HANDS = {
  /** Raising the question of the poll's failures, and settling it. */
  pollFailureQuestion: allButUnclassified(unreached("logged"), decided("logged", "0294 決定1")),
  /** Recording what the authentication probe answered. */
  authProbeRecord: allButUnclassified(unreached("logged"), copied("logged", 5129)),
  /** Writing the learner's shadow row, which asks the learner first when it did not choose. */
  shadowRow: {
    ...cells(decided("logged", "0405 決定3"), "stopRaised", "unclassified"),
    ...cells(
      unreached("logged"),
      "namedPlaceSide", "gitTool", "remoteSide", "host", "copyOverLimit", "refsMoved", "drift", "declaredRepo", "rememberedRepo", "ghVersion", "firstCaptureRefused",
      "firstCaptureUnresolved", "unresolvableAgent", "recordContainer", "noReturnLineage", "remoteMismatch", "belongingMark", "checkoutUnreadable",
    ),
  },
} satisfies Record<string, Column>;

/** The families a call to GitHub for a root is not known to meet. It meets `ghVersion`, what the check of the declaration right before it throws
 *  (`stopRaised`, `drift`, `declaredRepo`, `rememberedRepo`, `remoteMismatch`), the broker's failure (`remoteSide`), and failures of no type, gh's own
 *  among them. */
const notMetByGitHubCalls = [
  "namedPlaceSide", "gitTool", "host", "copyOverLimit", "refsMoved", "firstCaptureRefused", "firstCaptureUnresolved", "unresolvableAgent",
  "recordContainer", "noReturnLineage", "belongingMark", "checkoutUnreadable",
] as const;

/** The families that the reads of a PR's head do not meet, which ask GitHub and the git of the named place. */
const notMetByHeadReads = [
  "copyOverLimit", "refsMoved", "ghVersion", "firstCaptureRefused", "firstCaptureUnresolved", "unresolvableAgent", "recordContainer",
  "noReturnLineage", "belongingMark", "checkoutUnreadable",
] as const;

/** Reading a root's PR again right before its resolver is picked up. `resolverWaits` leaves the resolver for a later pickup. */
const RESOLVER_REREAD = {
  resolverReread: {
    remoteSide: copied("resolverWaits", 5112),
    declaredRepo: decided("stopRoot", "0399 決定5"),
    // The check that throws it stopped the workspace
    rememberedRepo: decided("resolverWaits", "0378 決定8"),
    ghVersion: decided("resolverWaits", "0402 決定3"),
    stopRaised: copied("resolverWaits", 5034),
    ...cells(copied("resolverWaits", 5112), "drift", "remoteMismatch"),
    unclassified: copied("resolverWaits", 5078),
    ...cells(unreached("resolverWaits"), ...notMetByGitHubCalls),
  },
} satisfies Record<string, Column>;

/** The pickup's stages after it holds the slot. Destinations as before the slot, except that `passOn` rethrows to the outer catch. A `drift`
 *  in the gate or the preparation asks for guidance, whose destination looks the name up again (`guidanceDestination`): while the name stays
 *  unresolved the pickup ends as spawn_failed and no place is quarantined. */
const SLOT_HELD_PICKUP = {
  /** The gate's list of before-open predicates. */
  pickupGate: {
    // ADR 0443 (rejected options): this family takes no repair guidance
    namedPlaceSide: decided("placeQuarantine", "0433 決定4"),
    gitTool: decided("guidedPlaceQuarantine", "0433 決定3"),
    // Not known to reach here, as `refsMoved` below: no check before the open fetches or compares refs. Not `unreached`, because ADR 0443 決定3 names
    // both for the gate, and they do not go where the rest goes
    remoteSide: decided("waitForRemote", "0553 決定2"),
    host: decided("passOn", "0433 決定5"),
    copyOverLimit: decided("passOn", "0477 決定3"),
    stopRaised: decided("passOn", "0444 決定3"),
    refsMoved: decided("placeQuarantine", "0443 決定3"),
    drift: copied("guidedPlaceQuarantine", 5099),
    declaredRepo: unreached("passOn"),
    rememberedRepo: decided("placeQuarantine", "0378 決定8"),
    ghVersion: unreached("passOn"),
    firstCaptureRefused: unreached("passOn"),
    firstCaptureUnresolved: unreached("passOn"),
    unresolvableAgent: unreached("passOn"),
    recordContainer: unreached("passOn"),
    noReturnLineage: unreached("passOn"),
    remoteMismatch: decided("placeQuarantine", "0378 決定3"),
    belongingMark: decided("placeQuarantine", "0436 決定4"),
    checkoutUnreadable: unreached("passOn"),
    unclassified: decided("passOn", "0433 決定2"),
  },
  /** Opening the interview room. */
  pickupRoom: {
    namedPlaceSide: decided("placeQuarantine", "0433 決定4"),
    gitTool: decided("placeQuarantine", "0433 決定3"),
    remoteSide: unreached("passOn"),
    host: decided("passOn", "0433 決定5"),
    copyOverLimit: unreached("passOn"),
    stopRaised: unreached("passOn"),
    refsMoved: unreached("passOn"),
    drift: unreached("passOn"),
    declaredRepo: unreached("passOn"),
    rememberedRepo: unreached("passOn"),
    ghVersion: unreached("passOn"),
    firstCaptureRefused: unreached("passOn"),
    firstCaptureUnresolved: unreached("passOn"),
    unresolvableAgent: unreached("passOn"),
    recordContainer: unreached("passOn"),
    noReturnLineage: unreached("passOn"),
    remoteMismatch: unreached("passOn"),
    belongingMark: unreached("passOn"),
    checkoutUnreadable: unreached("passOn"),
    unclassified: decided("passOn", "0433 決定2"),
  },
  /** Preparing the named place and opening the task checkout. */
  pickupPreparation: {
    // ADR 0443 (rejected options): this family takes no repair guidance
    namedPlaceSide: decided("placeQuarantine", "0443"),
    gitTool: decided("guidedPlaceQuarantine", "0433 決定3"),
    remoteSide: decided("waitForRemote", "0553 決定2"),
    host: decided("passOn", "0433 決定5"),
    copyOverLimit: decided("passOn", "0477 決定3"),
    stopRaised: decided("passOn", "0444 決定3"),
    // ADR 0067 決定2: guidance belongs to a repo access failure only, so a baseline violation gets none
    refsMoved: decided("placeQuarantine", "0351 決定2"),
    drift: copied("guidedPlaceQuarantine", 5099),
    declaredRepo: decided("passOn", "0419 決定2"),
    rememberedRepo: decided("placeQuarantine", "0378 決定8"),
    ghVersion: unreached("passOn"),
    firstCaptureRefused: decided("raisedStop", "0373 決定13"),
    firstCaptureUnresolved: copied("passOn", 5099),
    unresolvableAgent: unreached("passOn"),
    recordContainer: unreached("passOn"),
    noReturnLineage: decided("passOn", "0421 決定3"),
    remoteMismatch: decided("placeQuarantine", "0378 決定3"),
    // Not known to reach here; not `unreached`, because the catch never sent it where it sends the rest
    belongingMark: decided("placeQuarantine", "0436 決定4"),
    checkoutUnreadable: unreached("passOn"),
    unclassified: decided("passOn", "0433 決定2"),
  },
  /** Inside the preparation: comparing the refs of a place the task also reads, or capturing them first. `wrapWithPlace` puts the gate's wrapper on,
   *  so that `pickupPreparation` stops that place and not the one the task runs in. */
  readPlaceBaseline: {
    ...cells(decided("wrapWithPlace", "0443 決定3"), "namedPlaceSide", "gitTool", "refsMoved", "drift", "rememberedRepo", "remoteMismatch", "unclassified"),
    host: decided("passOn", "0433 決定5"),
    stopRaised: decided("passOn", "0444 決定4"),
    // The confirmation before the capture stopped the workspace that failed it, which is not the place read here
    firstCaptureRefused: decided("passOn", "0373 決定13"),
    // ADR 0373 決定13 only says that no name is blamed, not where the failure goes
    firstCaptureUnresolved: copied("passOn", 5099),
    // Not known to reach here; not `unreached`, because the gate's wrapper lets them through
    copyOverLimit: decided("passOn", "0477 決定3"),
    declaredRepo: decided("passOn", "0399 決定5"),
    ...cells(
      unreached("wrapWithPlace"),
      "remoteSide", "ghVersion", "unresolvableAgent", "recordContainer", "noReturnLineage", "belongingMark", "checkoutUnreadable",
    ),
  },
  /** The outer catch: the slot is held and the worker never ran. */
  pickupNeverRan: {
    namedPlaceSide: copied("spawnFailed", 5099),
    gitTool: copied("spawnFailed", 5099),
    remoteSide: unreached("spawnFailed"),
    host: decided("spawnFailed", "0433 決定5"),
    copyOverLimit: decided("spawnFailed", "0477 決定3"),
    stopRaised: decided("raisedStop", "0444 決定3"),
    refsMoved: unreached("spawnFailed"),
    drift: copied("spawnFailed", 5099),
    declaredRepo: decided("repoDisagreement", "0419 決定2"),
    rememberedRepo: copied("spawnFailed", 5099),
    ghVersion: unreached("spawnFailed"),
    firstCaptureRefused: unreached("spawnFailed"),
    firstCaptureUnresolved: copied("spawnFailed", 5099),
    unresolvableAgent: unreached("spawnFailed"),
    recordContainer: decided("recordContainerHalt", "0266 決定3"),
    noReturnLineage: decided("noReturnFailure", "0421 決定3"),
    remoteMismatch: copied("spawnFailed", 5099),
    belongingMark: unreached("spawnFailed"),
    checkoutUnreadable: copied("spawnFailed", 5099),
    unclassified: decided("spawnFailed", "0433 決定2"),
  },
} satisfies Record<string, Column>;

/** Shared by the pickup, landing and human doors: whether the gate's wrapper (`PickupGateError`) takes the failure, to carry its place, or
 *  lets it through as it is. */
const GATE_WRAPPER = {
  gateWrapper: {
    namedPlaceSide: decided("wrap", "0443 決定3"),
    gitTool: decided("wrap", "0443 決定3"),
    remoteSide: decided("wrap", "0443 決定3"),
    host: decided("passOn", "0433 決定5"),
    copyOverLimit: decided("passOn", "0477 決定3"),
    stopRaised: decided("passOn", "0444 決定4"),
    refsMoved: decided("wrap", "0443 決定3"),
    drift: decided("wrap", "0443 決定3"),
    declaredRepo: decided("passOn", "0399 決定5"),
    rememberedRepo: decided("wrap", "0443 決定3"),
    ghVersion: unreached("wrap"),
    firstCaptureRefused: unreached("wrap"),
    firstCaptureUnresolved: unreached("wrap"),
    unresolvableAgent: unreached("wrap"),
    recordContainer: unreached("wrap"),
    noReturnLineage: unreached("wrap"),
    remoteMismatch: decided("wrap", "0443 決定3"),
    belongingMark: decided("wrap", "0443 決定3"),
    checkoutUnreadable: unreached("wrap"),
    unclassified: decided("wrap", "0443 決定3"),
  },
} satisfies Record<string, Column>;

/** Asked by the guidance function the pickup and the human doors share, about its own lookup of where the guidance would ask for access. A
 *  stop for a failure met there needs no guidance; the rest is no fault of the place, so the caller's catch takes it instead of the failure
 *  being guided. */
const REPAIR_GUIDANCE = {
  guidanceDestination: {
    stopRaised: decided("passOn", "0444 決定4"),
    drift: copied("passOn", 5099),
    declaredRepo: decided("passOn", "0419 決定2"),
    rememberedRepo: decided("placeQuarantine", "0378 決定8"),
    remoteMismatch: decided("placeQuarantine", "0378 決定3"),
    // That decision names no stage before the slot; there ADR 0294 決定1 sends the failure on to the poll's catch
    unclassified: decided("passOn", "0433 決定2"),
    ...cells(
      unreached("passOn"),
      "namedPlaceSide", "gitTool", "remoteSide", "host", "copyOverLimit", "refsMoved", "ghVersion", "firstCaptureRefused", "firstCaptureUnresolved", "unresolvableAgent",
      "recordContainer", "noReturnLineage", "belongingMark", "checkoutUnreadable",
    ),
  },
} satisfies Record<string, Column>;

/** The worker's preparation. `passOn` ends in the scheduler's outer catch (`pickupNeverRan`), or, once `start` has returned, in
 *  `workerNeverRan`. */
const WORKER_PREPARATION = {
  /** Resolving the agent. */
  agentResolution: {
    ...cells(
      unreached("passOn"),
      "namedPlaceSide", "gitTool", "remoteSide", "host", "copyOverLimit", "stopRaised", "refsMoved", "drift", "declaredRepo", "rememberedRepo", "ghVersion",
      "firstCaptureRefused", "firstCaptureUnresolved", "recordContainer", "noReturnLineage", "remoteMismatch", "belongingMark", "checkoutUnreadable",
    ),
    unresolvableAgent: decided("agentQuarantine", "0012"),
    unclassified: decided("passOn", "0433 決定2"),
  },
  /** Claude: judging the settings from the recorded tree in the named place. */
  claudeSettings: {
    ...cells(
      unreached("passOn"),
      "remoteSide", "copyOverLimit", "stopRaised", "refsMoved", "drift", "declaredRepo", "ghVersion", "firstCaptureRefused",
      "firstCaptureUnresolved", "unresolvableAgent", "recordContainer", "noReturnLineage", "remoteMismatch", "belongingMark", "checkoutUnreadable",
    ),
    namedPlaceSide: decided("placeQuarantine", "0433 決定4"),
    gitTool: decided("placeQuarantine", "0433 決定3"),
    rememberedRepo: decided("placeQuarantine", "0378 決定8"),
    host: decided("passOn", "0433 決定5"),
    unclassified: decided("passOn", "0433 決定2"),
  },
  /** Claude: hiding the settings in the task checkout. The check that they are gone has a type of its own, which the catch settles
   *  (ADR 0360 決定2). */
  claudeSettingsHiding: {
    ...cells(
      unreached("passOn"),
      "namedPlaceSide", "remoteSide", "copyOverLimit", "stopRaised", "refsMoved", "drift", "declaredRepo", "rememberedRepo", "ghVersion", "firstCaptureRefused",
      "firstCaptureUnresolved", "unresolvableAgent", "recordContainer", "noReturnLineage", "remoteMismatch", "belongingMark", "checkoutUnreadable",
    ),
    // This git runs in the task checkout, not in the named place
    gitTool: decided("passOn", "0433 決定3"),
    host: decided("passOn", "0433 決定5"),
    unclassified: decided("passOn", "0433 決定2"),
  },
  /** Codex: the skill check of the task checkout. */
  codexSkillCheck: allButUnclassified(unreached("spawnFailed"), decided("spawnFailed", "0259 決定6")),
  /** Codex: opening the throwaway checkout of the protected branch's tip, for the second skill check. */
  codexTipCheckout: {
    ...cells(
      unreached("spawnFailed"),
      "remoteSide", "copyOverLimit", "refsMoved", "declaredRepo", "ghVersion", "firstCaptureRefused", "firstCaptureUnresolved", "unresolvableAgent",
      "recordContainer", "noReturnLineage", "belongingMark", "checkoutUnreadable",
    ),
    // Only `NamedPlaceFetchError` gets here: parking, merging back and releasing throw the family's other types, and opening the checkout does none
    // of them
    namedPlaceSide: decided("placeQuarantine", "0411 決定3"),
    // Only a git that reads the named place: `openThrowawayCheckout` types the git that builds the throwaway checkout as a host failure, and leaves
    // a protected branch the place does not hold in `unclassified`
    gitTool: decided("placeQuarantine", "0433 決定3"),
    host: decided("spawnFailed", "0433 決定5"),
    stopRaised: decided("passOn", "0444 決定3"),
    ...cells(copied("spawnFailed", 5099), "drift", "rememberedRepo", "remoteMismatch"),
    unclassified: decided("spawnFailed", "0433 決定2"),
  },
  /** Codex: the skill check in the open throwaway checkout, and the checkout's removal, whose failure ADR 0433 決定2 sends to the same place. */
  codexTipCheck: {
    ...allButUnclassified(unreached("spawnFailed"), decided("spawnFailed", "0259 決定6")),
    // Nothing here loads the registry, so none arrives; today's catch rethrows one all the same
    stopRaised: decided("passOn", "0444 決定3"),
  },
  /** `WorkerSessions`, for both Harnesses: everything after `start` returned its promise, up to the wiring of the spawned child. */
  workerNeverRan: {
    ...cells(
      unreached("spawnFailed"),
      "namedPlaceSide", "gitTool", "remoteSide", "host", "copyOverLimit", "refsMoved", "drift", "declaredRepo", "rememberedRepo", "ghVersion",
      "firstCaptureRefused", "firstCaptureUnresolved", "unresolvableAgent", "noReturnLineage", "remoteMismatch", "belongingMark", "checkoutUnreadable",
    ),
    stopRaised: decided("raisedStop", "0444 決定3"),
    recordContainer: decided("recordContainerHalt", "0266 決定4"),
    unclassified: decided("spawnFailed", "0433 決定2"),
  },
  /** `WorkerSessions`, for both Harnesses: the child's `error` event. The hand only logs an error whose syscall is not `spawn …` (ADR 0118). */
  workerSpawnError: allButUnclassified(unreached("spawnFailed"), decided("spawnFailed", "0118 決定2")),
  /** `WorkerSessions`, for both Harnesses: the prompt could not be written to the child. */
  workerPrompt: allButUnclassified(unreached("forceReclaim"), copied("forceReclaim", 5137)),
  /** The Ctrl-C that ends the usage TUI. A session that does not end by it is reclaimed after the grace period. */
  usageExitKeys: allButUnclassified(unreached("ignored"), decided("ignored", "0136 決定8")),
} satisfies Record<string, Column>;

/** The container, the CLI probes and the transcript store. What fails there is a file, a process or a stream, and no such failure has a type. */
const CONTAINER_AND_TRANSCRIPT = {
  /** A hand whose failure is not said: removing an empty container, writing `cgroup.kill`, watching the allotment, a CLI's stdin, ending the
   *  process group of a git that ran out of time, adding the owner's permissions to a tree that could not be removed, removing what is left of a
   *  checkout that could not be made. */
  quietHand: allButUnclassified(unreached("goOn"), copied("goOn", 5129)),
  /** The error of a process started in a container. ADR 0118 決定3 tears down a process that never came to be through an empty container,
   *  so it is counted out. Any other error does not say that the process ended, so it counts nothing out: only an observed empty container is
   *  reclaimed (ADR 0099 決定3). */
  containedProcessError: allButUnclassified(unreached("countNeverSpawned"), decided("countNeverSpawned", "0118 決定3")),
  /** Marking a ledger as cut. */
  ledgerCutMark: allButUnclassified(unreached("log"), copied("log", 5129)),
  /** A transcript that stopped being writable after its session started. */
  transcriptLost: allButUnclassified(unreached("reportOnce"), decided("reportOnce", "0149 決定4")),
} satisfies Record<string, Column>;

/** A Board call, and the hands of more than one module that are only logged. */
const BOARD_CALL = {
  /** Making a Board call's disposable directory, and the call that runs in it. The hand answers null when the worker area ran out, and rethrows
   *  every other failure: that split is by allotment, not by family. `gitTool` and `host` come from the `git init` of the probes that make a repo
   *  there. */
  boardCallPlace: {
    ...allButUnclassified(unreached("nullIfAreaFull"), decided("nullIfAreaFull", "0477 決定6")),
    ...cells(decided("nullIfAreaFull", "0477 決定6"), "gitTool", "host"),
  },
  /** A process that could not be started, or could not be given its input. The caller gets null, as from a call that ran out of time. */
  boardCallProcess: allButUnclassified(unreached("noAnswer"), copied("noAnswer", 5129)),
  /** A hand whose failure is only said in the log: removing a Board call's directory, raising or settling the question about gh's version, adding the
   *  repair guidance to the question about a repo that gives no answer or checking that repo again after a restart, raising the registry's stop again after
   *  the caller's transaction. */
  loggedHand: allButUnclassified(unreached("logged"), copied("logged", 5129)),
} satisfies Record<string, Column>;

/** The cells that the two ref-check stages, `landingRefCheck` and `rootlessRefCheck`, share. */
const REF_CHECK_SHARED = {
  gitTool: decided("unverifiedQuarantine", "0403 決定4"),
  stopRaised: decided("rootFailure", "0444 決定1"),
  refsMoved: decided("placeQuarantine", "0370 決定1"),
  // Not known to reach here: the read of the destination before the `try` meets it first, in the same synchronous stretch. Not `unreached`,
  // because the catch never sent it where it sends the rest
  declaredRepo: decided("passOn", "0399 決定5"),
  // The check that throws it stopped the workspace
  rememberedRepo: decided("passOn", "0378 決定8"),
  firstCaptureRefused: decided("raisedStop", "0373 決定13"),
  // It holds what the name's lookup threw, except a drift and the registry's stop: a board bug
  firstCaptureUnresolved: decided("rootFailure", "0433 決定2"),
  remoteMismatch: decided("unverifiedQuarantine", "0378 決定3"),
  belongingMark: decided("unverifiedQuarantine", "0436 決定4"),
  // The checks before the open, whose workspace Quarantine is decided at the landing too, and a mark that cannot be read (ADR 0545 決定3)
  namedPlaceSide: decided("unverifiedQuarantine", "0399 決定7"),
};

/** The stages around a named place's ref baseline. The human doors go through them too. Of the unattended processes, only the landing goes
 *  through the two ref checks and `belongingMarkCheck`, the pickup shares the two before a first capture, and every one that writes a ref
 *  shares `failedWriteFold`. */
const REF_BASELINE = {
  /** The landing's ref check. `placeQuarantine` gives the failure itself as the reason, `unverifiedQuarantine` says that the refs could not be
   *  verified; a check that failed before the open keeps the gate's wrapper as its reason under both. `rootFailure` stops no place: the
   *  convergence turns it into the root's promotion failure question, the auto-merge tick keeps the PR queued and asks the same once it lasts (ADR 0549
   *  決定3), and a human door refuses. */
  landingRefCheck: {
    ...REF_CHECK_SHARED,
    host: decided("rootFailure", "0545 決定2"),
    unclassified: decided("rootFailure", "0433 決定2"),
    ...cells(
      unreached("rootFailure"),
      // `drift`: as `declaredRepo`
      "drift",
      "remoteSide", "copyOverLimit", "ghVersion", "unresolvableAgent", "recordContainer", "noReturnLineage", "checkoutUnreadable",
    ),
  },
  /** The same check before it is known which root it is for: before the write-target pass, and before the lineage of a landing candidate is read.
   *  Where it differs from `landingRefCheck` it keeps the Quarantine: a `rootFailure` there would reach no human, or would ask on a child that is
   *  no root (ADR 0545 決定5). The cells are today's behaviour, the shared `rootFailure` ones too; #5458 decides them, `firstCaptureUnresolved`
   *  included. */
  rootlessRefCheck: {
    ...REF_CHECK_SHARED,
    ...cells(copied("unverifiedQuarantine", 5458), "host", "unclassified"),
    ...cells(
      unreached("unverifiedQuarantine"),
      "drift", // as in `landingRefCheck`
      "remoteSide", "copyOverLimit", "ghVersion", "unresolvableAgent", "recordContainer", "noReturnLineage", "checkoutUnreadable",
    ),
  },
  /** Before a first capture: looking up each name the board holds a baseline for. `unresolvedName` counts against no name. */
  firstCaptureLookup: {
    stopRaised: decided("passOn", "0444 決定4"),
    drift: decided("placeQuarantine", "0373 決定13"),
    unclassified: decided("unresolvedName", "0373 決定13"),
    ...cells(
      unreached("unresolvedName"),
      "namedPlaceSide", "gitTool", "remoteSide", "host", "copyOverLimit", "refsMoved", "declaredRepo", "rememberedRepo", "ghVersion", "firstCaptureRefused",
      "firstCaptureUnresolved", "unresolvableAgent", "recordContainer", "noReturnLineage", "remoteMismatch", "belongingMark", "checkoutUnreadable",
    ),
  },
  /** Before a first capture: comparing each of those places with its baseline. `passOn` goes to the entrance that came to capture. */
  firstCaptureComparison: {
    // Not known to reach here; not `unreached`, because the place compared is the one to repair
    namedPlaceSide: decided("placeQuarantine", "0433 決定4"),
    gitTool: decided("placeQuarantine", "0433 決定3"),
    host: decided("passOn", "0433 決定5"),
    refsMoved: decided("placeQuarantine", "0373 決定13"),
    unclassified: decided("passOn", "0433 決定2"),
    ...cells(
      unreached("passOn"),
      "remoteSide", "copyOverLimit", "stopRaised", "drift", "declaredRepo", "rememberedRepo", "ghVersion", "firstCaptureRefused",
      "firstCaptureUnresolved", "unresolvableAgent", "recordContainer", "noReturnLineage", "remoteMismatch", "belongingMark", "checkoutUnreadable",
    ),
  },
  /** Comparing the belonging mark, outside the checks before an open. Its hand stops the place and rethrows. */
  belongingMarkCheck: {
    ...allButUnclassified(unreached("passOn"), decided("passOn", "0433 決定2")),
    // The mark that the file system cannot read, and the one a full disk keeps from being read
    namedPlaceSide: decided("passOn", "0545 決定3"),
    host: decided("passOn", "0433 決定5"),
    belongingMark: decided("placeQuarantine", "0436 決定4"),
  },
  /** Folding the announced baseline after the write itself failed. It never passes on: the write's failure is the one to throw. */
  failedWriteFold: allButUnclassified(unreached("logged"), copied("logged", 5129)),
} satisfies Record<string, Column>;

/** The convergence's write-target pass (ADR 0492 決定4). What `copied` #5458 leaves open is whether a failure is one of the place's resources
 *  (ADR 0492 決定1) or a board bug (決定9). */
const WRITE_TARGET_PASS = {
  /** One merge back, and raising the receiver of its conflict. `passOn` goes to `mergeBackPass`. The human door that accepts a repair shares the
   *  loop but never asks this column: there every failure is rethrown first. A bundle is opened here (`BUNDLES`). */
  mergeBackCarry: {
    ...cells(decided("passOn", "0492 決定1"), "gitTool", "remoteSide", "host"),
    refsMoved: decided("passOn", "0370 決定1"),
    // `namedPlaceSide` and `copyOverLimit` are not known to reach here; not `unreached`, because the catch never sent them where it sends the rest
    namedPlaceSide: decided("passOn", "0492 決定1"),
    copyOverLimit: decided("passOn", "0477 決定3"),
    drift: copied("passOn", 5458),
    stopRaised: lagging("stopDelivery", "0444 決定1", 5033),
    declaredRepo: copied("stopDelivery", 5458),
    rememberedRepo: lagging("stopDelivery", "0378 決定8", 5144),
    remoteMismatch: lagging("stopDelivery", "0378 決定3", 5144),
    unclassified: decided("stopDelivery", "0492 決定9"),
    ...cells(
      unreached("stopDelivery"),
      "ghVersion", "firstCaptureRefused", "firstCaptureUnresolved", "unresolvableAgent", "recordContainer", "noReturnLineage", "belongingMark", "checkoutUnreadable",
    ),
  },
  /** One workspace's deliveries. A failure from before the refs were compared may come from a ref that moved, so `compareRefsFirst` compares
   *  them and drops the failure when that stops the workspace; every other failure it throws on to `writeTargetPass`. */
  mergeBackPass: {
    ...cells(decided("compareRefsFirst", "0370 決定1"), "gitTool", "remoteSide", "host", "refsMoved"),
    ...cells(copied("compareRefsFirst", 5458), "drift", "declaredRepo", "rememberedRepo", "remoteMismatch", "unclassified"),
    stopRaised: copied("compareRefsFirst", 5033),
    ...cells(
      unreached("compareRefsFirst"),
      "namedPlaceSide", "copyOverLimit", "ghVersion", "firstCaptureRefused", "firstCaptureUnresolved", "unresolvableAgent", "recordContainer",
      "noReturnLineage", "belongingMark", "checkoutUnreadable",
    ),
  },
  /** What the pass throws, over every workspace or over one root's tree. */
  writeTargetPass: {
    ...cells(decided("placeQuarantine", "0492 決定1"), "gitTool", "remoteSide", "host"),
    refsMoved: decided("placeQuarantine", "0370 決定1"),
    rememberedRepo: decided("placeQuarantine", "0378 決定8"),
    remoteMismatch: decided("placeQuarantine", "0378 決定3"),
    stopRaised: lagging("placeQuarantine", "0444 決定1", 5033),
    ...cells(copied("placeQuarantine", 5458), "drift", "declaredRepo", "unclassified"),
    ...cells(
      unreached("placeQuarantine"),
      "namedPlaceSide", "copyOverLimit", "ghVersion", "firstCaptureRefused", "firstCaptureUnresolved", "unresolvableAgent", "recordContainer", "noReturnLineage",
      "belongingMark", "checkoutUnreadable",
    ),
  },
} satisfies Record<string, Column>;

/** The landing's ticks. Whatever failed is met again by the next tick. */
const LANDING_TICKS = {
  /** The auto-merge tick, over one queued PR, which stays queued. `nextTick` says nothing: what stopped the PR has its own question.
   *  `gitHubFailure` and `rootFailure` are logged and counted, and ask once they last: on the declared repo (`lasting-failures.ts`), and on the root. A failure
   *  of the read of the PR's state, and one that its own step has logged, come here too, and the hand does not log them. */
  autoMergeTick: {
    remoteSide: decided("gitHubFailure", "0549 決定3"),
    declaredRepo: decided("stopRoot", "0399 決定5"),
    // The check that throws it stopped the workspace
    rememberedRepo: decided("nextTick", "0378 決定8"),
    ghVersion: decided("nextTick", "0402 決定3"),
    stopRaised: decided("nextTick", "0549 決定3"),
    ...cells(unreached("rootFailure"), ...notMetByGitHubCalls),
    // `namedPlaceSide`, `gitTool` and `host`: fetching the protected branch's tip, asking whether the PR's head holds it, and trying their merge
    ...cells(decided("rootFailure", "0549 決定3"), "namedPlaceSide", "gitTool", "host", "drift", "remoteMismatch", "unclassified"),
  },
  /** The outside-merge tick's scans, each over one PR: the changes a resolver or a workbench waits on, the open merge questions, the `external` PRs,
   *  and the PRs of abandoned roots. The destinations are as in `autoMergeTick`, but `rootFailure` counts only the `external` PRs that no resolver or
   *  workbench waits on: the others have a receiver, and are only logged. */
  outsideScan: {
    remoteSide: decided("gitHubFailure", "0549 決定6"),
    declaredRepo: decided("stopRoot", "0399 決定5"),
    // The check that throws it stopped the workspace
    rememberedRepo: decided("nextTick", "0378 決定8"),
    ...cells(decided("nextTick", "0549 決定3"), "ghVersion", "stopRaised"),
    ...cells(unreached("rootFailure"), ...notMetByGitHubCalls),
    // `gitTool` and `host`: comparing the content of the head whose CI is red
    ...cells(decided("rootFailure", "0549 決定6"), "gitTool", "host", "drift", "remoteMismatch", "unclassified"),
  },
  /** The merge itself: gh's token and version, and the last synchronous section. `passOn` goes to `autoMergeTick`; `rootFailure` is
   *  counted as there, but not logged. gh's own failure to merge becomes the `merge_failed` question: the catch tells it by its type (`GhProcessError`)
   *  before it asks here. */
  autoMergeFire: {
    remoteSide: decided("passOn", "0549 決定4"),
    stopRaised: decided("passOn", "0444 決定4"),
    declaredRepo: decided("passOn", "0399 決定5"),
    rememberedRepo: decided("passOn", "0378 決定8"),
    ghVersion: decided("passOn", "0402 決定3"),
    ...cells(decided("rootFailure", "0549 決定4"), "drift", "remoteMismatch", "unclassified"),
    ...cells(unreached("rootFailure"), ...notMetByGitHubCalls),
  },
  /** Inspecting the commits' references in that synchronous section, before gh merges. `rootFailure` as in `autoMergeFire`. */
  mergeReferenceCheck: {
    ...cells(decided("rootFailure", "0549 決定4"), "gitTool", "host", "checkoutUnreadable", "unclassified"),
    ...cells(
      unreached("rootFailure"),
      "namedPlaceSide", "remoteSide", "copyOverLimit", "stopRaised", "refsMoved", "drift", "declaredRepo", "rememberedRepo", "ghVersion", "firstCaptureRefused",
      "firstCaptureUnresolved", "unresolvableAgent", "recordContainer", "noReturnLineage", "remoteMismatch", "belongingMark",
    ),
  },
  /** Asking GitHub to rerun one run's failed jobs. The runs it accepted are recorded before a failure is looked at. `nextTick` as in `autoMergeTick`. The
   *  tick that pursues the PR's CI then sends the cause of either destination on through its own stage, `autoMergeTick` or `outsideScan`. */
  ciRerun: {
    remoteSide: decided("logged", "0549 決定3"),
    declaredRepo: decided("passOn", "0399 決定5"),
    ghVersion: decided("passOn", "0402 決定3"),
    ...cells(decided("nextTick", "0549 決定3"), "rememberedRepo", "stopRaised"),
    ...cells(copied("logged", 5112), "drift", "remoteMismatch"),
    unclassified: copied("logged", 5129),
    ...cells(unreached("logged"), ...notMetByGitHubCalls),
  },
  /** The watch over one workspace's protected branch CI. A failure leaves that workspace's question as it was, and the other workspaces are still read
   *  (ADR 0535 決定2). `nextTick` as in `autoMergeTick`; a root whose repo differs is asked about by `autoMergeTick`
   *  while its PR is queued, and by `outsideScan` otherwise. */
  protectedBranchWatch: {
    remoteSide: decided("logged", "0229 決定3"),
    ...cells(decided("nextTick", "0549 決定3"), "declaredRepo", "rememberedRepo", "ghVersion", "stopRaised"),
    ...cells(copied("logged", 5112), "drift", "remoteMismatch"),
    unclassified: decided("logged", "0229 決定1"),
    ...cells(unreached("logged"), ...notMetByGitHubCalls),
  },
  /** Asking about a root whose recorded repo differs from the declaration. The pickup and a human door share it. */
  repoMismatchQuestion: allButUnclassified(unreached("logged"), copied("logged", 5129)),
} satisfies Record<string, Column>;

/** Bringing the state labels of the delegated issues up to date. */
const STATE_LABELS = {
  /** One issue's labels. The failure is recorded once on a task that holds the issue, and the next run writes again: a label is a copy and stops
   *  nothing. */
  issueStateLabels: {
    ...cells(
      decided("failureRecorded", "0546 決定1"),
      "remoteSide", "stopRaised", "drift", "declaredRepo", "rememberedRepo", "remoteMismatch", "ghVersion", "unclassified",
    ),
    ...cells(unreached("failureRecorded"), ...notMetByGitHubCalls),
  },
} satisfies Record<string, Column>;

/** The convergence. Its other failures are in `WRITE_TARGET_PASS`, `REF_BASELINE` and `workspaceLookup`. */
const CONVERGENCE = {
  /** Reading the authority profile a root lands under, right before its surface is chosen. The auto-merge tick shares it. */
  landingAuthority: {
    ...allButUnclassified(unreached("passOn"), decided("passOn", "0433 決定2")),
    stopRaised: decided("passOn", "0444 決定1"),
    unresolvableAgent: decided("agentQuarantine", "0217 決定3"),
  },
  /** The boundary of one root's landing. `promotionFailure` and `repoMismatch` ask on that root, unless an open stop or an answer on its way has the
   *  signal already; the two differ in the question's text and mark. `remoteWaits` counts the failure, and the board lands the root again; it asks on the
   *  root once the failure has lasted ten minutes. `rootWaits` asks nothing. A root that the convergence itself stopped
   *  (`RootStopped`) never gets here. */
  rootLanding: {
    remoteSide: decided("remoteWaits", "0553 決定2"),
    // The check or the read that throws these two raised a stop, which the hand finds open
    rememberedRepo: decided("promotionFailure", "0378 決定8"),
    stopRaised: decided("promotionFailure", "0403 決定5"),
    declaredRepo: decided("repoMismatch", "0399 決定5"),
    ghVersion: decided("rootWaits", "0402 決定3"),
    // Only the ref check stops a named place here
    ...cells(decided("promotionFailure", "0545 決定1"), "namedPlaceSide", "gitTool", "refsMoved", "drift", "remoteMismatch", "checkoutUnreadable"),
    host: copied("promotionFailure", 5073),
    unclassified: decided("promotionFailure", "0403 決定2"),
    ...cells(
      unreached("promotionFailure"),
      "copyOverLimit", "firstCaptureRefused", "firstCaptureUnresolved", "unresolvableAgent", "recordContainer", "noReturnLineage", "belongingMark",
    ),
  },
  /** The recheck of the remote a root's landing got no answer from. `landAgain` lets the landing itself meet any other failure and send it on. */
  landingRemoteRecheck: {
    ...allButUnclassified(unreached("landAgain"), decided("landAgain", "0553 決定4")),
    remoteSide: decided("remoteWaits", "0553 決定4"),
  },
  /** One root of the pass, around that boundary: deriving the root, and what the boundary's own hands throw. */
  rootPass: allButUnclassified(unreached("promotionFailure"), decided("promotionFailure", "0403 決定3")),
  /** Commenting later work on a root's open PR. The failure is recorded on the root, and the next convergence comments again. */
  laterWorkComment: {
    remoteSide: copied("failureRecorded", 5129),
    // The check that throws it stopped the workspace
    rememberedRepo: decided("failureRecorded", "0378 決定8"),
    stopRaised: copied("failureRecorded", 5034),
    ...cells(copied("failureRecorded", 5129), "drift", "declaredRepo", "remoteMismatch", "ghVersion", "unclassified"),
    ...cells(unreached("failureRecorded"), ...notMetByGitHubCalls),
  },
  /** A hand whose failure must not stop the pass or the tick: the write-target pass as a whole, asking about a root that failed, counting a PR that
   *  keeps failing and raising or settling the question about it, recording a failed comment, and the convergence a tick asked for. */
  convergenceHand: allButUnclassified(unreached("logged"), copied("logged", 5129)),
} satisfies Record<string, Column>;

/** Looking a workspace up by its name: only a name the registry does not hold stops it. ADR 0363 決定2 names the pickup and the teardown as the
 *  observers of a drift; ADR 0366 決定4 adds landing's polls. */
const nameLookup = {
  drift: decided("placeQuarantine", "0363 決定2"),
  stopRaised: decided("passOn", "0444 決定1"),
  unclassified: decided("passOn", "0433 決定2"),
  ...cells(
    unreached("passOn"),
    "namedPlaceSide", "gitTool", "remoteSide", "host", "copyOverLimit", "refsMoved", "declaredRepo", "rememberedRepo", "ghVersion", "firstCaptureRefused",
    "firstCaptureUnresolved", "unresolvableAgent", "recordContainer", "noReturnLineage", "remoteMismatch", "belongingMark", "checkoutUnreadable",
  ),
} satisfies Column;

/** The teardown and the release it runs. Human doors share parts of the release: the answer to the allotment's stop runs all of it, the answer that
 *  accepts a workspace's repair runs `taskCheckoutCarry` and what is under it, and the answer to a held checkout runs `worktreeSetAside`. */
const TEARDOWN = {
  /** Shared by the pickup, `WorkerSessions`, landing and the door that starts human work (`resolveOrQuarantine`). `passOn` goes to the caller. */
  workspaceLookup: nameLookup,
  /** The place the teardown releases. The hand also removes the checkouts that need no place. `passOn` goes to `teardownHand`, or refuses the
   *  answer that ran the teardown or the release again. */
  teardownPlaceLookup: nameLookup,
  /** A hand that closes the session's record. */
  sessionCloseHand: allButUnclassified(unreached("unclosedSession"), decided("unclosedSession", "0344 決定1")),
  /** The start-up's recovery of a session the last board left unclosed. The catch also ends the scan (ADR 0344 決定2): the next start closes the rest. */
  unclosedSessionRecovery: allButUnclassified(unreached("unclosedSession"), decided("unclosedSession", "0344 決定2")),
  /** Removing a directory of a session, shared by `WorkerSessions` and that recovery. Its failure must not stop the closing. */
  sessionDirRemoval: allButUnclassified(unreached("logged"), copied("logged", 5129)),
  /** Every other hand of the teardown, while its session holds the slot. `holdForRegistry` asks nothing: the answer to the registry's stop runs the
   *  hand again. */
  teardownHand: {
    ...allButUnclassified(unreached("failedTeardown"), decided("failedTeardown", "0342 決定1")),
    stopRaised: decided("holdForRegistry", "0444 決定2"),
  },
  /** The release's three steps: the belonging mark, carrying the work (what `taskCheckoutCarry` passes on), and comparing the refs and parking the
   *  named place. Setting aside a released checkout whose branch was lost afterwards shares the second. `passOn` keeps the task checkout and goes to
   *  `teardownHand`, or refuses the answer that ran the release again. */
  taskCheckoutRelease: {
    namedPlaceSide: decided("placeQuarantine", "0433 決定4"),
    gitTool: decided("placeQuarantine", "0433 決定3"),
    host: decided("passOn", "0433 決定5"),
    stopRaised: decided("passOn", "0444 決定1"),
    refsMoved: decided("placeQuarantine", "0351 決定2"),
    drift: decided("placeQuarantine", "0363 決定2"),
    rememberedRepo: decided("placeQuarantine", "0378 決定8"),
    remoteMismatch: decided("placeQuarantine", "0378 決定3"),
    // Only the mark's step throws it, and nobody has stopped the workspace for it yet. On other paths it was stopped already (#5072)
    belongingMark: decided("placeQuarantine", "0436 決定4"),
    unclassified: decided("passOn", "0433 決定2"),
    ...cells(
      unreached("passOn"),
      // `remoteSide`: `releaseProtectedFetch` answers it
      "remoteSide", "copyOverLimit", "declaredRepo", "ghVersion", "firstCaptureRefused", "firstCaptureUnresolved", "unresolvableAgent", "recordContainer",
      "noReturnLineage", "checkoutUnreadable",
    ),
  },
  /** Inside the release's last step: the fetch of the protected copy, and the token warmed for it. `logged` goes on to park the named place;
   *  `passOn` goes to `taskCheckoutRelease`. */
  releaseProtectedFetch: {
    namedPlaceSide: decided("passOn", "0433 決定4"),
    gitTool: decided("passOn", "0433 決定3"),
    remoteSide: decided("logged", "0553 決定6"),
    host: decided("passOn", "0433 決定5"),
    stopRaised: decided("passOn", "0444 決定1"),
    refsMoved: decided("passOn", "0351 決定2"),
    drift: decided("passOn", "0363 決定2"),
    rememberedRepo: decided("passOn", "0378 決定8"),
    remoteMismatch: decided("passOn", "0378 決定3"),
    unclassified: decided("passOn", "0433 決定2"),
    ...cells(
      unreached("passOn"),
      "copyOverLimit", "declaredRepo", "ghVersion", "firstCaptureRefused", "firstCaptureUnresolved", "unresolvableAgent", "recordContainer", "noReturnLineage",
      "belongingMark", "checkoutUnreadable",
    ),
  },
  /** Reading the task checkout and carrying its work into the named place. `passOn` goes to `taskCheckoutRelease`, or refuses the answer that accepts
   *  a repair. `unreadable` only observes the checkout when the gate recorded the tip, and sets its worktree aside when it did not. */
  taskCheckoutCarry: {
    ...cells(decided("unreadable", "0485 決定1"), "checkoutUnreadable", "host"),
    // The hand stops the allotment for an unsettled task, and goes on as `unreadable` does for the others
    copyOverLimit: decided("overCopyLimit", "0477 決定6"),
    refsMoved: decided("passOn", "0373 決定12"),
    drift: decided("passOn", "0363 決定2"),
    stopRaised: decided("passOn", "0444 決定1"),
    rememberedRepo: decided("passOn", "0378 決定8"),
    remoteMismatch: decided("passOn", "0378 決定3"),
    ...cells(decided("passOn", "0485 決定1"), "namedPlaceSide", "gitTool", "unclassified"),
    // `noReturnLineage`: `releaseForkSource` answers it. What the hand of `unreadable` throws is not judged here again: it goes on by itself
    ...cells(
      unreached("passOn"),
      "remoteSide", "declaredRepo", "ghVersion", "firstCaptureRefused", "firstCaptureUnresolved", "unresolvableAgent", "recordContainer", "noReturnLineage",
      "belongingMark",
    ),
  },
  /** The checks on work before it enters the named place, and keeping work off the task branch. `passOn` goes to `taskCheckoutCarry`. */
  uncarryableWork: {
    ...cells(decided("uncarryable", "0485 決定1"), "checkoutUnreadable", "host"),
    // The hand of `taskCheckoutCarry` knows whether the task still runs: it stops the allotment, or sets the worktree aside
    copyOverLimit: decided("passOn", "0477 決定6"),
    ...cells(decided("passOn", "0485 決定1"), "namedPlaceSide", "gitTool", "unclassified"),
    ...cells(
      unreached("passOn"),
      "remoteSide", "stopRaised", "refsMoved", "drift", "declaredRepo", "rememberedRepo", "ghVersion", "firstCaptureRefused", "firstCaptureUnresolved",
      "unresolvableAgent", "recordContainer", "noReturnLineage", "remoteMismatch", "belongingMark",
    ),
  },
  /** Setting aside the worktree when the board cannot carry the work. `passOn` goes to `taskCheckoutRelease`, or refuses the answer that
   *  sets it aside again. */
  worktreeSetAside: {
    // A family sent here needs a word of its own in `heldCauseOf`, which calls every other failure `untreeable`
    // `noReturnLineage` is a fact of the task (ADR 0421 決定3): repairing the named place does not change it
    ...cells(decided("holdCheckout", "0485 決定2"), "host", "copyOverLimit", "checkoutUnreadable", "noReturnLineage"),
    ...cells(decided("passOn", "0485 決定1"), "namedPlaceSide", "gitTool", "unclassified"),
    // Where the named place holds no `task/<id>`, the fork source is read, and the declaration with it, as in `taskCheckoutCarry`
    drift: decided("passOn", "0363 決定2"),
    stopRaised: decided("passOn", "0444 決定1"),
    rememberedRepo: decided("passOn", "0378 決定8"),
    remoteMismatch: decided("passOn", "0378 決定3"),
    ...cells(
      unreached("passOn"),
      "remoteSide", "refsMoved", "declaredRepo", "ghVersion", "firstCaptureRefused", "firstCaptureUnresolved", "unresolvableAgent", "recordContainer",
      "belongingMark",
    ),
  },
  /** The first fetch of the board's copy into the named place, by the gate, the release, the interview's copy and the human doors that take a workbench
   *  in. `reinsert` puts back what is damaged there and fetches once more. */
  carriedFetch: {
    namedPlaceSide: decided("reinsert", "0425 決定1"),
    host: decided("passOn", "0433 決定5"),
    // Only the time limit gets here
    checkoutUnreadable: decided("passOn", "0423 決定4"),
    // `gitTool` and `unclassified`: `fetchFromBoardCopy` puts the named place's type on them
    ...cells(
      unreached("passOn"),
      "gitTool", "unclassified",
      "remoteSide", "copyOverLimit", "stopRaised", "refsMoved", "drift", "declaredRepo", "rememberedRepo", "ghVersion", "firstCaptureRefused",
      "firstCaptureUnresolved", "unresolvableAgent", "recordContainer", "noReturnLineage", "remoteMismatch", "belongingMark",
    ),
  },
  /** Removing a workbench after its work was written, shared by landing and the human doors. */
  writtenWorkbenchRemoval: allButUnclassified(unreached("sayWhatIsLeft"), decided("sayWhatIsLeft", "0401 決定1")),
} satisfies Record<string, Column>;

/** The hands on a workbench, and the text of one that did not open. Most run for a human's answer, through its door or the convergence it asked
 *  for. The unattended processes also open a workbench without an answer, for a stop or a conflict they leave to a human. */
const WORKBENCH = {
  /** Fetching `board/*` again, after a take-in and after a refusal. `sayWhy` adds the failure to the board's answer. */
  workbenchRepoint: {
    // Only `NamedPlaceFetchError` gets here
    namedPlaceSide: decided("sayWhy", "0411 決定5"),
    // ADR 0433 決定5 sends it to the stage's own host line, and no ADR draws one for this stage
    host: copied("sayWhy", 5129),
    // Not known to reach here; not `unreached`, because the catch told it as a host failure and not as it does the rest
    copyOverLimit: copied("sayWhy", 5129),
    checkoutUnreadable: decided("sayWhy", "0427 決定3"),
    // git inside the workbench and the declaration check before the fetch
    ...cells(copied("goOn", 5129), "gitTool", "stopRaised", "drift", "declaredRepo", "rememberedRepo", "remoteMismatch", "unclassified"),
    ...cells(
      unreached("goOn"),
      "remoteSide", "refsMoved", "ghVersion", "firstCaptureRefused", "firstCaptureUnresolved", "unresolvableAgent", "recordContainer", "noReturnLineage",
      "belongingMark",
    ),
  },
  /** Deleting one ref of `board/*`, or of what a fetch received. It does as `quietHand`, but it runs git, whose failures have a type. */
  workbenchRefRemoval: {
    ...allButUnclassified(unreached("goOn"), copied("goOn", 5129)),
    ...cells(copied("goOn", 5129), "gitTool", "host"),
  },
  /** Moving the workbench's branch to the commit that took its tip in. `leaveToHuman` leaves the branch, and the answer asks for a merge. */
  workbenchAdvance: {
    ...allButUnclassified(unreached("leaveToHuman"), copied("leaveToHuman", 5129)),
    // `checkoutUnreadable`: only the time limit
    ...cells(copied("leaveToHuman", 5129), "gitTool", "host", "checkoutUnreadable"),
  },
  /** What is said of a workbench that did not open. `sayRefusal` gives the failure's own text: opening again does not help, so none is offered.
   *  `sayRetry` is copied from the reads that count the failure (`workbenchOpening`, `containmentWorkbench`). */
  workbenchNotOpened: {
    // Only `NamedPlaceFetchError` gets here
    namedPlaceSide: decided("sayRefusal", "0411 決定5"),
    ...cells(copied("sayRetry", 5112), "gitTool", "host", "stopRaised", "drift", "declaredRepo", "rememberedRepo", "remoteMismatch", "checkoutUnreadable"),
    unclassified: copied("sayRetry", 5078),
    ...cells(
      unreached("sayRetry"),
      "remoteSide", "copyOverLimit", "refsMoved", "ghVersion", "firstCaptureRefused", "firstCaptureUnresolved", "unresolvableAgent", "recordContainer",
      "noReturnLineage", "belongingMark",
    ),
  },
} satisfies Record<string, Column>;

/** The registry and its remote. */
const REGISTRY_REMOTE = {
  /** Refreshing the registry clone from its remote. Both answers refuse a write at the human doors. At the pickup, `unanswered` (a broker failure
   *  included, ADR 0093 決定7) waits for the remote, and `unreadable` stops the whole board. */
  registryRefresh: {
    ...allButUnclassified(unreached("unreadable"), copied("unreadable", 5078)),
    remoteSide: decided("unanswered", "0553 決定2"),
    gitTool: decided("unreadable", "0052 決定5"),
    host: copied("unreadable", 5112),
  },
  /** The recheck of the remote the refresh got no answer from. `readAgain` lets the refresh itself meet any other failure and send it on. */
  registryRemoteRecheck: {
    ...allButUnclassified(unreached("readAgain"), decided("readAgain", "0553 決定4")),
    remoteSide: decided("remoteWaits", "0553 決定4"),
  },
} satisfies Record<string, Column>;

/** ADR 0522 決定2〜4: stage → family → destination, today's behaviour as it is. Each process keeps its own part; an empty cell is a type error. */
export const FAILURE_TABLE = {
  ...GATE_WRAPPER,
  ...REPAIR_GUIDANCE,
  ...BEFORE_SLOT_PICKUP,
  ...PICKUP_SIDE_HANDS,
  ...SLOT_HELD_PICKUP,
  ...RESOLVER_REREAD,
  ...WORKER_PREPARATION,
  ...CONTAINER_AND_TRANSCRIPT,
  ...BOARD_CALL,
  ...REF_BASELINE,
  ...WRITE_TARGET_PASS,
  ...LANDING_TICKS,
  ...STATE_LABELS,
  ...CONVERGENCE,
  ...REGISTRY_REMOTE,
  ...TEARDOWN,
  ...WORKBENCH,
};

/** Stage → where a bundle (`AggregateError`) goes when one failure in it, at any depth, goes there. A bundle without one, and any bundle at a
 *  stage not named here, goes where `unclassified` does. */
export const BUNDLES: { [S in keyof typeof FAILURE_TABLE]?: Cell<(typeof FAILURE_TABLE)[S][FailureFamily]["to"]> } = {
  // A write whose rollback failed too: the worktree it left is broken
  mergeBackCarry: copied("passOn", 5458),
};

/** ADR 0522 決定6: the families a failed read counts as unreadable, today's behaviour as it is. Every other failure passes through the read,
 *  so a new family is added to the reads that count it. A read that counts `unclassified` also names the families that do not reach it. */
type ReadDeclaration = Partial<Record<FailureFamily, Provenance>>;

const counted = (from: Provenance, ...families: FailureFamily[]): ReadDeclaration => Object.fromEntries(families.map((family) => [family, from]));

/** The reads of the landing's read model. */
const LANDING_READS = {
  /** Comparing the content the board carries with a head. */
  contentLeftBehind: {
    ...counted({ kind: "decided", adr: "0242 決定3" }, "gitTool", "host"),
    ...counted({ kind: "copied", issue: 5112 }, "stopRaised", "drift", "declaredRepo", "rememberedRepo", "remoteMismatch"),
    ...counted({ kind: "copied", issue: 5078 }, "unclassified"),
    ...counted(
      { kind: "unreached" },
      "namedPlaceSide", "remoteSide", "copyOverLimit", "refsMoved", "ghVersion", "firstCaptureRefused", "firstCaptureUnresolved", "unresolvableAgent",
      "recordContainer", "noReturnLineage", "belongingMark", "checkoutUnreadable",
    ),
  },
  /** Fetching a PR's head: the token, then the commit. `stopRaised` passes (ADR 0444 決定4); so does `rememberedRepo`, whose check raised the
   *  workspace's Quarantine (ADR 0378 決定8). */
  prHeadFetch: {
    ...counted({ kind: "decided", adr: "0387 決定1" }, "gitTool", "remoteSide", "host"),
    ...counted({ kind: "copied", issue: 5112 }, "namedPlaceSide", "drift", "declaredRepo", "remoteMismatch"),
    ...counted({ kind: "copied", issue: 5078 }, "unclassified"),
    ...counted({ kind: "unreached" }, ...notMetByHeadReads),
  },
  /** Whether a PR's head holds what the board last pushed. */
  prHeadAncestry: {
    ...counted({ kind: "decided", adr: "0387 決定1" }, "gitTool", "host"),
    ...counted({ kind: "copied", issue: 5078 }, "unclassified"),
    ...counted(
      { kind: "unreached" },
      "namedPlaceSide", "remoteSide", "copyOverLimit", "stopRaised", "refsMoved", "drift", "declaredRepo", "rememberedRepo", "ghVersion", "firstCaptureRefused",
      "firstCaptureUnresolved", "unresolvableAgent", "recordContainer", "noReturnLineage", "remoteMismatch", "belongingMark", "checkoutUnreadable",
    ),
  },
  /** Which root blocks a child: resolving the workspace, then reading the lineage and the root's content. */
  blockingRoot: {
    ...counted({ kind: "decided", adr: "0413 決定5" }, "gitTool", "host", "drift"),
    ...counted({ kind: "copied", issue: 5112 }, "stopRaised"),
    ...counted({ kind: "copied", issue: 5078 }, "unclassified"),
    ...counted(
      { kind: "unreached" },
      "namedPlaceSide", "remoteSide", "copyOverLimit", "refsMoved", "declaredRepo", "rememberedRepo", "ghVersion", "firstCaptureRefused", "firstCaptureUnresolved",
      "unresolvableAgent", "recordContainer", "noReturnLineage", "remoteMismatch", "belongingMark", "checkoutUnreadable",
    ),
  },
  /** Resolving the workspace of a landing candidate, there and where the convergence goes on without it. */
  landingRootWorkspace: {
    ...counted({ kind: "copied", issue: 5112 }, "stopRaised", "drift"),
    ...counted({ kind: "copied", issue: 5078 }, "unclassified"),
    ...counted(
      { kind: "unreached" },
      "namedPlaceSide", "gitTool", "remoteSide", "host", "copyOverLimit", "refsMoved", "declaredRepo", "rememberedRepo", "ghVersion", "firstCaptureRefused",
      "firstCaptureUnresolved", "unresolvableAgent", "recordContainer", "noReturnLineage", "remoteMismatch", "belongingMark", "checkoutUnreadable",
    ),
  },
  /** Resolving a workspace whose issues may carry state labels. An unreadable one leaves its issues as they are. */
  stateLabelWorkspace: {
    ...counted({ kind: "copied", issue: 5487 }, "stopRaised", "drift", "unclassified"),
    ...counted(
      { kind: "unreached" },
      "namedPlaceSide", "gitTool", "remoteSide", "host", "copyOverLimit", "refsMoved", "declaredRepo", "rememberedRepo", "ghVersion", "firstCaptureRefused",
      "firstCaptureUnresolved", "unresolvableAgent", "recordContainer", "noReturnLineage", "remoteMismatch", "belongingMark", "checkoutUnreadable",
    ),
  },
  /** Whether a landing candidate is a root. The answer carries the failure, and `landRoot` shows it. */
  landingRootLineage: {
    ...counted({ kind: "copied", issue: 5112 }, "gitTool", "host", "stopRaised", "drift", "rememberedRepo", "remoteMismatch"),
    ...counted({ kind: "copied", issue: 5078 }, "unclassified"),
    ...counted(
      { kind: "unreached" },
      "namedPlaceSide", "remoteSide", "copyOverLimit", "refsMoved", "declaredRepo", "ghVersion", "firstCaptureRefused", "firstCaptureUnresolved",
      "unresolvableAgent", "recordContainer", "noReturnLineage", "belongingMark", "checkoutUnreadable",
    ),
  },
} satisfies Record<string, ReadDeclaration>;

/** The reads of the landing's ticks, and the GitHub client's own, which the convergence and the human doors share. In each that calls GitHub
 *  (all but `installationToken`, which asks only the broker), `unclassified` also holds what GitHub does on a bad day, which has no type. */
const GITHUB_READS = {
  /** An open PR's state, for the outside-merge tick's scans. The scan sends the cause to `outsideScan` without logging it, and the next tick reads the PR
   *  again. `declaredRepo` passes: it stops the root (ADR 0399 決定5). */
  openPrState: {
    remoteSide: { kind: "decided", adr: "0549 決定6" },
    ...counted({ kind: "decided", adr: "0378 決定8" }, "rememberedRepo"),
    ...counted({ kind: "decided", adr: "0402 決定3" }, "ghVersion"),
    ...counted({ kind: "decided", adr: "0549 決定3" }, "stopRaised", "drift", "remoteMismatch", "unclassified"),
    ...counted({ kind: "unreached" }, ...notMetByGitHubCalls),
  },
  /** A PR's state and CI in one read, for the auto-merge tick and the answer to a merge question. `ghVersion` passes (ADR 0402 決定3). The tick sends the
   *  cause, which the answer carries, to `autoMergeTick`; the human's answer is refused whatever it is. Both callers check the declaration again right after
   *  it, so what is folded of a mismatch is thrown there. */
  prStatus: {
    ...counted({ kind: "decided", adr: "0549 決定3" }, "remoteSide", "stopRaised", "drift", "declaredRepo", "rememberedRepo", "remoteMismatch", "unclassified"),
    ...counted({ kind: "unreached" }, ...notMetByGitHubCalls),
  },
  /** A green run's job log, for the protected branch commit it tested. Unread, the pair counts as stale and the PR is caught up (ADR 0529 決定1). The six
   *  that pass are no missing log: they are stops of their own (`stopRaised` ADR 0444 決定4, `declaredRepo` ADR 0399 決定5, `rememberedRepo`
   *  ADR 0378 決定8, `ghVersion` ADR 0402 決定3) or a declaration that does not lead to the PR's repo (`drift`, `remoteMismatch`), which no catch-up mends. */
  mergeCheckoutLog: {
    ...counted({ kind: "decided", adr: "0529 決定1" }, "remoteSide", "unclassified"),
    ...counted({ kind: "unreached" }, ...notMetByGitHubCalls),
  },
  /** One run's failed job logs. The CI repair then names the run as unread. The two that pass stop the repair. */
  ciFailureLogs: {
    ...counted({ kind: "copied", issue: 5034 }, "stopRaised"),
    ...counted({ kind: "copied", issue: 5112 }, "remoteSide", "drift", "rememberedRepo", "remoteMismatch"),
    ...counted({ kind: "copied", issue: 5078 }, "unclassified"),
    ...counted({ kind: "unreached" }, ...notMetByGitHubCalls),
  },
  /** The declared repo's settings that send credentials to a fork PR's workflows. Unreadable, the board does not push. The two disagreements about the
   *  repo and `ghVersion` pass: they are stops of their own. */
  forkPrCredentials: {
    remoteSide: { kind: "decided", adr: "0395 決定6" },
    ...counted({ kind: "copied", issue: 5034 }, "stopRaised"),
    ...counted({ kind: "copied", issue: 5112 }, "drift", "remoteMismatch"),
    ...counted({ kind: "copied", issue: 5078 }, "unclassified"),
    ...counted({ kind: "unreached" }, ...notMetByGitHubCalls),
  },
  /** Whether the broker issues a token for a repo. The answer is the reason it did not; ADR 0093 決定8 decides a refusal, and no board bug. */
  installationToken: {
    ...allButUnclassified<Provenance>({ kind: "unreached" }, { kind: "copied", issue: 5078 }),
    remoteSide: { kind: "decided", adr: "0093 決定8" },
  },
  /** Comparing the content of a queued PR's head: what cannot be compared is not merged. The caller also lets `LandingRefCheckError` pass, which only
   *  the landing throws. The three that pass here are stops of their own (ADR 0444 決定4, ADR 0399 決定5, ADR 0378 決定8). */
  queuedPrContent: {
    ...counted({ kind: "decided", adr: "0242 決定3" }, "gitTool", "remoteSide", "host"),
    ...counted({ kind: "copied", issue: 5112 }, "namedPlaceSide", "drift", "remoteMismatch"),
    ...counted({ kind: "copied", issue: 5078 }, "unclassified"),
    ...counted({ kind: "unreached" }, ...notMetByHeadReads),
  },
} satisfies Record<string, ReadDeclaration>;

/** The reads of the write-target pass. Human doors share the last two. */
const WRITE_TARGET_READS = {
  /** Resolving a workspace the pass may write to, or where it may retire a conflict's receiver; the pass leaves it out. */
  writeTargetWorkspace: {
    ...counted({ kind: "copied", issue: 5112 }, "stopRaised", "drift"),
    ...counted({ kind: "copied", issue: 5078 }, "unclassified"),
    ...counted(
      { kind: "unreached" },
      "namedPlaceSide", "gitTool", "remoteSide", "host", "copyOverLimit", "refsMoved", "declaredRepo", "rememberedRepo", "ghVersion", "firstCaptureRefused",
      "firstCaptureUnresolved", "unresolvableAgent", "recordContainer", "noReturnLineage", "remoteMismatch", "belongingMark", "checkoutUnreadable",
    ),
  },
  /** Whether a pair of write target and carried side is still carried. The answer that approves an instruction stop asks it in its transaction
   *  after the first write, which `tryRead` must not, so the function keeps its own catch and this only says what it counts. */
  judgedPairRetirement: {
    ...counted({ kind: "decided", adr: "0504 決定4" }, "gitTool", "host", "drift", "declaredRepo", "rememberedRepo", "remoteMismatch"),
    ...counted({ kind: "copied", issue: 5034 }, "stopRaised"),
    ...counted({ kind: "copied", issue: 5078 }, "unclassified"),
    ...counted(
      { kind: "unreached" },
      "namedPlaceSide", "remoteSide", "copyOverLimit", "refsMoved", "ghVersion", "firstCaptureRefused", "firstCaptureUnresolved", "unresolvableAgent",
      "recordContainer", "noReturnLineage", "belongingMark", "checkoutUnreadable",
    ),
  },
  /** Opening the workbench a refusal or a question points at. The text says why it did not open. */
  workbenchOpening: {
    ...counted(
      { kind: "copied", issue: 5112 },
      "namedPlaceSide", "gitTool", "host", "stopRaised", "drift", "declaredRepo", "rememberedRepo", "remoteMismatch", "checkoutUnreadable",
    ),
    // The row also holds the workbench that cannot be read (`WorkbenchUnreadableError`), which has no family
    ...counted({ kind: "copied", issue: 5078 }, "unclassified"),
    ...counted(
      { kind: "unreached" },
      // `copyOverLimit`: the limit is on what a session wrote (ADR 0477 決定3), and a workbench is no session's
      "copyOverLimit",
      "remoteSide", "refsMoved", "ghVersion", "firstCaptureRefused", "firstCaptureUnresolved", "unresolvableAgent", "recordContainer", "noReturnLineage",
      "belongingMark",
    ),
  },
} satisfies Record<string, ReadDeclaration>;

const untypedOnly = (from: Provenance): ReadDeclaration => allButUnclassified<Provenance>({ kind: "unreached" }, from);

/** The reads of the convergence. The auto-merge tick shares the ones a merge question is asked with, and the answer to a merge question some of those. */
const CONVERGENCE_READS = {
  /** The tip a question copies, from resolving the workspace. The question is asked all the same, without a tip. Asking may come after the first write
   *  of its transaction, where `tryRead` must not run, so `questionTip` keeps its own catch around git and this says what it counts too. */
  questionTip: {
    ...untypedOnly({ kind: "decided", adr: "0403 決定1" }),
    ...counted({ kind: "decided", adr: "0403 決定1" }, "gitTool", "host", "stopRaised", "drift"),
  },
  /** What has reached a held root since. The question asked again then names none of it. */
  arrivedContent: {
    ...untypedOnly({ kind: "copied", issue: 5078 }),
    ...counted({ kind: "copied", issue: 5112 }, "gitTool", "host", "drift", "declaredRepo", "rememberedRepo", "remoteMismatch"),
    ...counted({ kind: "copied", issue: 5034 }, "stopRaised"),
  },
  /** Fetching a commit a merge question is judged by: the head of the PR just opened, or the PR's protected base. The question is asked all the same.
   *  The four that pass are stops of their own (ADR 0444 決定4, ADR 0399 決定5, ADR 0378 決定8, ADR 0402 決定3). */
  questionCommitFetch: {
    ...counted({ kind: "copied", issue: 5112 }, "namedPlaceSide", "gitTool", "remoteSide", "host", "drift", "remoteMismatch"),
    ...counted({ kind: "copied", issue: 5078 }, "unclassified"),
    ...counted(
      { kind: "unreached" },
      "copyOverLimit", "refsMoved", "firstCaptureRefused", "firstCaptureUnresolved", "unresolvableAgent", "recordContainer",
      "noReturnLineage", "belongingMark", "checkoutUnreadable",
    ),
  },
  /** Reading a PR back right after opening it. The same four pass: the PR stays unrecorded, and a later pass finds it. */
  openedPrState: {
    ...counted({ kind: "copied", issue: 5112 }, "remoteSide", "drift", "remoteMismatch"),
    ...counted({ kind: "copied", issue: 5078 }, "unclassified"),
    ...counted({ kind: "unreached" }, ...notMetByGitHubCalls),
  },
  /** Inspecting the commits' references for a merge question, which is then asked without the warning; the merge itself inspects them again
   *  (`mergeReferenceCheck`). It too may come after a transaction's first write, so `tryCheckMergeReferences` keeps its own catch. */
  questionReferences: {
    ...untypedOnly({ kind: "copied", issue: 5078 }),
    ...counted({ kind: "copied", issue: 5112 }, "gitTool", "host", "checkoutUnreadable"),
  },
  /** The paths of a PR that need a human merge, by git. Unreadable needs one too. */
  humanMergePaths: {
    ...untypedOnly({ kind: "copied", issue: 5078 }),
    ...counted({ kind: "copied", issue: 5112 }, "gitTool", "host"),
  },
  /** Looking up the current declaration that names those paths. `stopRaised` passes: counted, it would take a PR off the auto-merge queue
   *  (ADR 0444 決定1). */
  humanMergePathDeclaration: {
    ...counted({ kind: "copied", issue: 5112 }, "drift"),
    ...counted({ kind: "copied", issue: 5078 }, "unclassified"),
    ...counted(
      { kind: "unreached" },
      "namedPlaceSide", "gitTool", "remoteSide", "host", "copyOverLimit", "refsMoved", "declaredRepo", "rememberedRepo", "ghVersion", "firstCaptureRefused",
      "firstCaptureUnresolved", "unresolvableAgent", "recordContainer", "noReturnLineage", "remoteMismatch", "belongingMark", "checkoutUnreadable",
    ),
  },
  /** Both, for a question that has to be asked anyway. Only what `humanMergePathDeclaration` lets through is left to count. */
  questionPathReview: {
    ...untypedOnly({ kind: "unreached" }),
    ...counted({ kind: "copied", issue: 5034 }, "stopRaised"),
  },
  /** A root's merge dial, where it only picks what to look at. Unreadable is no dial; `landingAuthority` stops the agent where the board acts on it. */
  mergeDial: {
    ...untypedOnly({ kind: "copied", issue: 5078 }),
    ...counted({ kind: "copied", issue: 5112 }, "unresolvableAgent"),
    ...counted({ kind: "copied", issue: 5034 }, "stopRaised"),
  },
  /** The commits on a head that the board has no record of pushing. The refusal then names the command that lists them. */
  outsideCommits: {
    ...untypedOnly({ kind: "copied", issue: 5078 }),
    ...counted({ kind: "copied", issue: 5112 }, "gitTool", "host"),
  },
  /** The head on GitHub before a push: the branch, then its commit. Unreadable fails the root with a text of its own, which leaves every type but the
   *  remote side's behind (ADR 0553 決定2); the two disagreements about the repo pass, so that they keep theirs (ADR 0419 決定2, ADR 0378 決定8). */
  headBeforePush: {
    ...counted({ kind: "copied", issue: 5078 }, "unclassified"),
    ...counted({ kind: "unreached" }, ...notMetByHeadReads),
    ...counted({ kind: "decided", adr: "0376 決定2" }, "gitTool", "remoteSide", "host"),
    ...counted({ kind: "copied", issue: 5112 }, "namedPlaceSide", "drift", "remoteMismatch"),
    ...counted({ kind: "copied", issue: 5034 }, "stopRaised"),
  },
  /** The head on GitHub after a push that failed. Unreadable records no push, and the push's own failure goes on; `declaredRepo` passes and stops
   *  the root instead (ADR 0419 決定2). */
  failedPushHead: {
    ...counted({ kind: "copied", issue: 5078 }, "unclassified"),
    ...counted({ kind: "unreached" }, ...notMetByHeadReads),
    ...counted({ kind: "copied", issue: 5112 }, "namedPlaceSide", "gitTool", "remoteSide", "host", "drift", "rememberedRepo", "remoteMismatch"),
    ...counted({ kind: "copied", issue: 5034 }, "stopRaised"),
  },
  /** The record of a push, read back after the push has landed. Unreadable, the root goes on as pushed, to the ref check that stops the place. */
  pushedRecord: counted({ kind: "decided", adr: "0427 決定2" }, "gitTool", "host"),
  /** Comparing a workspace's refs before the write-target pass writes there. What stops the place is `landingRefCheck`'s; the row of `unclassified`
   *  also holds the types it answers with, which only the landing looks at (ADR 0522 決定8). */
  writeTargetRefs: {
    ...untypedOnly({ kind: "copied", issue: 5078 }),
    ...counted({ kind: "decided", adr: "0378 決定8" }, "rememberedRepo"),
  },
  /** The refs of a held root whose repo disagrees, before its content is compared with what was held. Unreadable, the root stops on that disagreement;
   *  the row of `unclassified` also holds `RootStopped`, which the caller rethrows. */
  heldRootRefs: {
    ...untypedOnly({ kind: "decided", adr: "0419 決定1" }),
    ...counted({ kind: "decided", adr: "0378 決定8" }, "rememberedRepo"),
  },
  /** The roots a pass may land. Unreadable ends the pass, and the next trigger runs it again. */
  landingCandidates: untypedOnly({ kind: "copied", issue: 5078 }),
} satisfies Record<string, ReadDeclaration>;

/** The reads of the pickup before it holds the slot, and the ones it shares with other processes and doors. */
const PICKUP_READS = {
  /** A head's issue, or the one its parent's text comes from. The three families it lets through are the registry's stop (ADR 0444 決定4) and
   *  the two disagreements about the repo (ADR 0419 決定2, ADR 0378 決定8), which are no weather of GitHub's. */
  issueRead: {
    remoteSide: { kind: "decided", adr: "0328 決定1" },
    ...counted({ kind: "decided", adr: "0402 決定3" }, "ghVersion"),
    ...counted({ kind: "copied", issue: 4091 }, "drift", "remoteMismatch"),
    // The row also holds what GitHub's API does on a bad day, which has no type; ADR 0328 決定1 decides that
    ...counted({ kind: "copied", issue: 5078 }, "unclassified"),
    ...counted({ kind: "unreached" }, ...notMetByGitHubCalls),
  },
  /** The declaration under which a failed issue read is rechecked outside the poll. An issue it no longer lets the board read says nothing about
   *  GitHub, and the recheck goes on to the next one. */
  recheckedIssueDeclaration: counted({ kind: "decided", adr: "0430 決定2" }, "drift", "declaredRepo", "rememberedRepo", "remoteMismatch"),
  /** Comparing the declaration once more when the issue has answered: with no comparison to make, the answer stands. */
  issueDeclaration: counted({ kind: "copied", issue: 4091 }, "drift", "remoteMismatch"),
  /** The tools a proxied MCP server lists. Unreadable is that server's fault. */
  proxiedTools: untypedOnly({ kind: "decided", adr: "0327 決定7" }),
  /** The probe that tells an expired login from a usage panel that did not render. */
  authProbe: untypedOnly({ kind: "copied", issue: 5078 }),
  /** The English view of the text the injection is looked up by. */
  injectionView: untypedOnly({ kind: "decided", adr: "0175 決定4" }),
  /** The learner's choice; without it the table's first setting runs. */
  learnerChoice: {
    ...counted({ kind: "copied", issue: 5034 }, "stopRaised"),
    ...counted({ kind: "copied", issue: 5078 }, "unclassified"),
    ...counted(
      { kind: "unreached" },
      "namedPlaceSide", "gitTool", "remoteSide", "host", "copyOverLimit", "refsMoved", "drift", "declaredRepo", "rememberedRepo", "ghVersion", "firstCaptureRefused",
      "firstCaptureUnresolved", "unresolvableAgent", "recordContainer", "noReturnLineage", "remoteMismatch", "belongingMark", "checkoutUnreadable",
    ),
  },
  /** The text of a thrown value that is no error. */
  thrownText: untypedOnly({ kind: "decided", adr: "0294 決定1" }),
  /** The registry's agents, which an open proposal to lower an agent's tier is compared with. */
  registryAgents: {
    ...counted({ kind: "decided", adr: "0403 決定5" }, "stopRaised"),
    ...counted({ kind: "copied", issue: 5078 }, "unclassified"),
    ...counted(
      { kind: "unreached" },
      "namedPlaceSide", "gitTool", "remoteSide", "host", "copyOverLimit", "refsMoved", "drift", "declaredRepo", "rememberedRepo", "ghVersion", "firstCaptureRefused",
      "firstCaptureUnresolved", "unresolvableAgent", "recordContainer", "noReturnLineage", "remoteMismatch", "belongingMark", "checkoutUnreadable",
    ),
  },
  /** The workspace of the owner a resolver writes to, to judge whether its pair is still carried. */
  resolverTarget: {
    ...counted({ kind: "decided", adr: "0504 決定4" }, "drift"),
    ...counted({ kind: "copied", issue: 5034 }, "stopRaised"),
    ...counted({ kind: "copied", issue: 5078 }, "unclassified"),
    ...counted(
      { kind: "unreached" },
      "namedPlaceSide", "gitTool", "remoteSide", "host", "copyOverLimit", "refsMoved", "declaredRepo", "rememberedRepo", "ghVersion", "firstCaptureRefused",
      "firstCaptureUnresolved", "unresolvableAgent", "recordContainer", "noReturnLineage", "remoteMismatch", "belongingMark", "checkoutUnreadable",
    ),
  },
  /** The repository a path without a `.git` of its own lies in. */
  outerRepository: {
    ...counted({ kind: "decided", adr: "0146" }, "gitTool"),
    ...counted({ kind: "copied", issue: 5112 }, "host"),
    ...counted({ kind: "copied", issue: 5078 }, "unclassified"),
    ...counted(
      { kind: "unreached" },
      "namedPlaceSide", "remoteSide", "copyOverLimit", "stopRaised", "refsMoved", "drift", "declaredRepo", "rememberedRepo", "ghVersion", "firstCaptureRefused",
      "firstCaptureUnresolved", "unresolvableAgent", "recordContainer", "noReturnLineage", "remoteMismatch", "belongingMark", "checkoutUnreadable",
    ),
  },
  /** A path's real spelling. */
  realPath: untypedOnly({ kind: "copied", issue: 5078 }),
  /** The commit a task's record of a repo-less declaration stands on. Unreadable, the pickup records none, which matches nothing. A memory write
   *  calls `standingCommit` in its transaction, without this declaration, and lets the failure through. */
  standingCommit: {
    ...counted({ kind: "decided", adr: "0427 決定1" }, "gitTool"),
    ...counted({ kind: "copied", issue: 5112 }, "host"),
    ...counted({ kind: "copied", issue: 5078 }, "unclassified"),
    ...counted(
      { kind: "unreached" },
      "namedPlaceSide", "remoteSide", "copyOverLimit", "stopRaised", "refsMoved", "drift", "declaredRepo", "rememberedRepo", "ghVersion", "firstCaptureRefused",
      "firstCaptureUnresolved", "unresolvableAgent", "recordContainer", "noReturnLineage", "remoteMismatch", "belongingMark", "checkoutUnreadable",
    ),
  },
} satisfies Record<string, ReadDeclaration>;

/** The reads of the worker's preparation. The answers to a Quarantine read the Claude CLI's version and the Codex capability too. `unclassified` is decided only
 *  where the decision settles the whole row, a board bug included; where a board bug would go elsewhere (ADR 0433 決定2), #5078 decides. */
const WORKER_PREPARATION_READS = {
  /** The two pings that enumerate the skills and subagents. Unreadable ends as `spawn_failed`, where a board bug goes too. */
  skillEnumeration: untypedOnly({ kind: "decided", adr: "0025 決定6" }),
  /** The `tools/list` of the upstreams of a spawn's proxied MCP servers. The spawn records why one was unreadable and goes on; whether it stops the server is #5524. */
  upstreamToolList: untypedOnly({ kind: "lagging", adr: "0327 決定7", issue: 5524 }),
  /** The files of a checkout, or of the spawn's copied skills, that the adapter looks through for skills and subagents. Unreadable is absent. */
  checkoutFiles: untypedOnly({ kind: "copied", issue: 5078 }),
  /** The Moonshot API key. The read throws nothing but the missing key's type, so no board bug is in the row. */
  moonshotKey: untypedOnly({ kind: "decided", adr: "0331 決定5" }),
  /** The version of the host's Claude CLI. Which unreadable ones are unobservable, not a breach, `versionAnswer` tells by structure (ADR 0537's 追記 of
   *  #5522), for the Codex CLI's version too; a version check that itself throws before a Board call (`harnessCliVersion`) is always a breach. The
   *  callers of `codexCapability` and `humanSurfaceProbe` tell the rest of theirs by ADR 0537 決定2. */
  claudeCliVersion: untypedOnly({ kind: "copied", issue: 5078 }),
  /** The Codex containment preflight. `NoAnswerError` has no family, so it is counted here and not rethrown. */
  codexCapability: untypedOnly({ kind: "copied", issue: 5078 }),
  /** The usage read again after a Codex exit. ADR 0261 決定6 decides a usage that cannot be read, not a board bug. */
  codexUsageRecheck: untypedOnly({ kind: "copied", issue: 5078 }),
  /** Composing the usage TUI's screen. */
  usageScreen: untypedOnly({ kind: "copied", issue: 5078 }),
} satisfies Record<string, ReadDeclaration>;

/** The probes of the container and the CLIs, and the reads of a checkout's skill files. They read, write and watch files and run CLIs, and none
 *  of those failures has a type, so only `unclassified` is reached. Where that cell is "decided", the ADR decides these failures; that the cell
 *  folds a board bug too is #5078. */
const PROBE_READS = {
  /** The board's own cgroup. */
  boardCgroup: untypedOnly({ kind: "decided", adr: "0099 決定5" }),
  /** Whether a container is empty: its count, and the watch for the moment it empties. */
  containerEmpty: untypedOnly({ kind: "decided", adr: "0099 決定3" }),
  /** The containers a previous run left. An unreadable parent answers "none left", which is no proof that no process of that run remains. */
  leftoverContainers: untypedOnly({ kind: "lagging", adr: "0109 決定5", issue: 5128 }),
  /** Whether the board can create containers. */
  containerCreation: untypedOnly({ kind: "decided", adr: "0099 決定5" }),
  /** The workers' share of the host: deriving it, and writing it as limits. */
  workerShare: untypedOnly({ kind: "decided", adr: "0477 決定7" }),
  /** Whether the board sandbox is closed, and whether a browser starts in it. Every way either ends without an answer hides its verbs, a board bug too. */
  boardSandboxCheck: untypedOnly({ kind: "decided", adr: "0556 決定3" }),
  /** Whether the board itself can read a credential file. One it cannot read is no secret of its own that the board sandbox could show. */
  credentialFile: untypedOnly({ kind: "decided", adr: "0556 決定3" }),
  /** The kernel's counts that say a container reached its allotment. */
  allotmentCounts: untypedOnly({ kind: "copied", issue: 5078 }),
  /** Whether the board can write to the worker area. */
  workerAreaWritable: untypedOnly({ kind: "decided", adr: "0477 決定7" }),
  /** What is left in the worker area. */
  workerAreaFree: untypedOnly({ kind: "copied", issue: 5078 }),
  /** Whether the Codex CLI is the one the board knows: its version and its generated schema. */
  codexConformance: untypedOnly({ kind: "decided", adr: "0098 決定4" }),
  /** What the App Server answered. Most of what fails here is a response that left the known schema; the error rows and
   *  `requiresOpenaiAuth: false` are ADR 0127 決定1・2. */
  codexResponse: untypedOnly({ kind: "decided", adr: "0098 決定4" }),
  /** Running the App Server. */
  codexAppServerCall: untypedOnly({ kind: "copied", issue: 5078 }),
  /** One path of a checkout's skills and commands. */
  checkoutSkillPath: untypedOnly({ kind: "copied", issue: 5078 }),
} satisfies Record<string, ReadDeclaration>;

/** The reads around the ref baseline, which the unattended processes and the human doors share. */
const REF_BASELINE_READS = {
  /** Whether a checkout's remote agrees with the declaration, before a remembered repo folds. A transaction runs it after its first write,
   *  which `tryRead` must not, so the function keeps its own catch and this only says what it counts. */
  remoteAgreement: counted({ kind: "decided", adr: "0391 決定3" }, "remoteMismatch"),
  /** One ref, or HEAD, mostly around the board's own write of it. "Absent" is the read's own answer, so a git or a host that fails passes (ADR 0427
   *  決定1). */
  refValue: {
    ...counted({ kind: "copied", issue: 5078 }, "unclassified"),
    ...counted(
      { kind: "unreached" },
      "namedPlaceSide", "remoteSide", "copyOverLimit", "stopRaised", "refsMoved", "drift", "declaredRepo", "rememberedRepo", "ghVersion", "firstCaptureRefused",
      "firstCaptureUnresolved", "unresolvableAgent", "recordContainer", "noReturnLineage", "remoteMismatch", "belongingMark", "checkoutUnreadable",
    ),
  },
  /** The target of a checkout move that may have stopped part-way, for the note a refusal carries. Unreadable leaves the note out: the refusal
   *  stands without it. */
  stalledCheckoutMove: {
    ...untypedOnly({ kind: "copied", issue: 5078 }),
    ...counted({ kind: "copied", issue: 5112 }, "gitTool", "host"),
  },
  /** The task branch of another stop that an `approve` lets through, read once that answer is committed. Unreadable, that stop's question stays open,
   *  and the answer stands. */
  approvedStopTip: counted({ kind: "decided", adr: "0427 決定1" }, "gitTool"),
  /** Which task wrote a commit, for `read_task_log`: the workspace's place, its git and the board's records. Unreadable, the verb says that it could
   *  not check, not that no task wrote the commit. */
  commitTaskLog: {
    ...counted({ kind: "decided", adr: "0551 決定10" }, "gitTool", "host", "stopRaised", "drift"),
    ...counted({ kind: "copied", issue: 5078 }, "unclassified"),
    ...counted(
      { kind: "unreached" },
      "namedPlaceSide", "remoteSide", "copyOverLimit", "refsMoved", "declaredRepo", "rememberedRepo", "ghVersion", "firstCaptureRefused",
      "firstCaptureUnresolved", "unresolvableAgent", "recordContainer", "noReturnLineage", "remoteMismatch", "belongingMark", "checkoutUnreadable",
    ),
  },
  /** The deletion door's commit for a name that left the registry. Unreadable, the exit says so, not that the board found none. */
  deletionCommit: {
    ...counted({ kind: "decided", adr: "0427 決定1" }, "gitTool", "host"),
    ...counted({ kind: "copied", issue: 5078 }, "unclassified"),
    ...counted(
      { kind: "unreached" },
      "namedPlaceSide", "remoteSide", "copyOverLimit", "stopRaised", "refsMoved", "drift", "declaredRepo", "rememberedRepo", "ghVersion", "firstCaptureRefused",
      "firstCaptureUnresolved", "unresolvableAgent", "recordContainer", "noReturnLineage", "remoteMismatch", "belongingMark", "checkoutUnreadable",
    ),
  },
} satisfies Record<string, ReadDeclaration>;

/** The reads of the teardown's release. Human doors share them all, and the agent's verbs share the ones that say so. */
const TEARDOWN_READS = {
  /** What the worker left in the checkout after its completion, or in a read-only one. */
  taskCheckoutWrites: {
    ...counted({ kind: "decided", adr: "0359 決定5" }, "checkoutUnreadable"),
    ...counted({ kind: "decided", adr: "0485 決定1" }, "copyOverLimit"),
  },
  /** The same of a read-only checkout, where a host failure is unreadable too: it holds no work to keep. */
  readOnlyResidue: {
    ...counted({ kind: "decided", adr: "0463 決定2" }, "host"),
    ...counted({ kind: "unreached" }, "copyOverLimit"), // `taskCheckoutWrites` answers it
  },
  /** The tip a decomposing worker's children would start from. Unreadable, the release does not carry it either, so the recorded branch is judged;
   *  the spawn line is the floor. */
  decomposedTip: {
    ...counted({ kind: "decided", adr: "0448 決定1" }, "checkoutUnreadable"),
    ...counted({ kind: "decided", adr: "0485 決定1" }, "copyOverLimit"),
  },
  /** Where the task's changes start. The judgement of work about to go onto the task branch (`releaseRefusedWork`) then keeps the work off it, as
   *  work whose start is unknown. Work that is kept already (`orphanedTaskBranch`) then gets no word about its history. */
  releaseForkSource: counted({ kind: "copied", issue: 4567 }, "noReturnLineage"),
  /** The hidden `.gitignore` files of a released checkout. The event says why they were not read. */
  hiddenGitignores: {
    ...counted({ kind: "decided", adr: "0499 決定5" }, "namedPlaceSide", "gitTool", "host", "checkoutUnreadable", "unclassified"),
    ...counted(
      { kind: "unreached" },
      "remoteSide", "copyOverLimit", "stopRaised", "refsMoved", "drift", "declaredRepo", "rememberedRepo", "ghVersion", "firstCaptureRefused",
      "firstCaptureUnresolved", "unresolvableAgent", "recordContainer", "noReturnLineage", "remoteMismatch", "belongingMark",
    ),
  },
  /** Whether a linked worktree lies inside the checkout. The decision reads one only where its real directory does, so one whose directory cannot be
   *  resolved is not read. The verbs that take a checkout's tip share it. */
  linkedWorktreeInside: untypedOnly({ kind: "decided", adr: "0481 決定4" }),
  /** The files of a checkout the board holds. The list says that it is not complete. */
  heldCheckoutFiles: untypedOnly({ kind: "copied", issue: 5078 }),
  /** The files the declaration of the withheld sections names. Unreadable names none. The completion gate shares it. */
  withheldSectionPaths: {
    ...counted({ kind: "copied", issue: 5112 }, "gitTool", "host"),
    // The row also holds a declaration that is not YAML
    ...counted({ kind: "copied", issue: 5078 }, "unclassified"),
    ...counted(
      { kind: "unreached" },
      "namedPlaceSide", "remoteSide", "copyOverLimit", "stopRaised", "refsMoved", "drift", "declaredRepo", "rememberedRepo", "ghVersion", "firstCaptureRefused",
      "firstCaptureUnresolved", "unresolvableAgent", "recordContainer", "noReturnLineage", "remoteMismatch", "belongingMark", "checkoutUnreadable",
    ),
  },
  /** A workspace's declaration, for the memory's readers and writers, the pickup among them, and for the envelope of an interview
   *  (`resolveUnlessDrifted`). A memory write asks it in its transaction, sometimes after its first write, which `tryRead` must not, so the
   *  function keeps its own catch and this only says what it counts. */
  workspaceDeclaration: counted({ kind: "decided", adr: "0363 決定2" }, "drift"),
} satisfies Record<string, ReadDeclaration>;

/** The reads inside the git module, and of a checkout's own configuration. Every process and the human doors reach them. The first three only look at
 *  the file system, whose failures have no type. */
const GIT_READS = {
  /** Whether a path in a task checkout is a real directory, and whether it holds a `.git`. Unreadable is no. */
  untrustedPath: untypedOnly({ kind: "copied", issue: 5078 }),
  /** The size of a file about to be copied out of a task checkout. One that cannot be read adds nothing to the estimate. */
  copiedFileSize: untypedOnly({ kind: "copied", issue: 5078 }),
  /** What is left where a git failed. Unreadable, the failure is not called a full disk; on one that says so itself, it is the bytes that ran out. Any
   *  failed git asks it, also in a transaction after its first write, where `tryRead` must not run, so `noFreeSpace` and `exhaustedAt` keep their
   *  own catches and this only says what they count. */
  freeSpace: untypedOnly({ kind: "copied", issue: 5078 }),
  /** A checkout's configured remote. Unreadable is an answer of its own (null), which the comparison with the declaration calls a mismatch (the
   *  family then is `remoteMismatch`). `remoteAgreement` runs it after a transaction's first write, so `readCheckoutRemote` keeps its own catch. */
  checkoutRemote: {
    ...untypedOnly({ kind: "copied", issue: 5078 }),
    // `checkoutUnreadable`: only the time limit
    ...counted({ kind: "copied", issue: 5112 }, "gitTool", "host", "checkoutUnreadable"),
  },
  /** The titles of the commits one write put on a task branch, for the history a worker reads. Unreadable is null, an answer of its own. */
  historyCommits: {
    ...untypedOnly({ kind: "decided", adr: "0551 決定10" }),
    ...counted({ kind: "decided", adr: "0551 決定10" }, "gitTool", "host", "drift", "stopRaised"),
  },
} satisfies Record<string, ReadDeclaration>;

/** The reads of a broker's response, and of which repo a call or a record belongs to; of the registry, its stop, and what an agent may do by it; and
 *  of the board's own host: a CLI's version, a path, the human surface, the sandbox. More than one process asks some of them, and so do human doors. */
const NETWORK_AND_REGISTRY_READS = {
  /** The body of a broker's response. Unreadable is no code and no token. */
  brokerBody: untypedOnly({ kind: "copied", issue: 5078 }),
  /** The origin a call from a checkout authenticates against. Unreadable is none, and the call runs anonymously. */
  checkoutOriginValue: {
    // The row also holds a checkout that has no origin
    ...untypedOnly({ kind: "copied", issue: 5078 }),
    ...counted({ kind: "copied", issue: 5112 }, "gitTool", "host"),
  },
  /** The protected branch's history, which a record without a repo is compared with. Unreadable, no such record is known to match. A git failure gets here
   *  without its type: `protectedHistory` throws it again with the ref and the place named. A memory write compares records in its transaction after
   *  its first write, where `tryRead` must not run, so `recordMatcher` keeps its own catch and this only says what it counts. */
  protectedHistory: untypedOnly({ kind: "copied", issue: 5078 }),
  /** Where the registry clone's `origin/HEAD` points. Unreadable stops the whole board, as a refresh that failed does. */
  registryDefaultBranch: {
    ...untypedOnly({ kind: "copied", issue: 5078 }),
    ...counted({ kind: "decided", adr: "0427 決定2" }, "gitTool"),
    ...counted({ kind: "copied", issue: 5112 }, "host"),
  },
  /** Loading the registry, for the pickup gate and the answer to its stop. */
  registryAvailability: counted({ kind: "decided", adr: "0403 決定5" }, "stopRaised"),
  /** Whether the registry's stop is open. Unreadable is not open, so the caller's own question or count is not left out (#3711). */
  registryStopOpen: untypedOnly({ kind: "copied", issue: 5078 }),
  /** Whether an agent runs on a Harness, for the stops of one. An agent whose definition does not stand runs on none. */
  agentHarnesses: counted({ kind: "copied", issue: 5112 }, "unresolvableAgent"),
  /** The GitHub operations and the board sandbox's verbs open to a task, for the listing of its verbs, and the operations for the issue text the pickup writes. Unreadable is none. */
  verbSurface: {
    ...untypedOnly({ kind: "copied", issue: 5078 }),
    ...counted({ kind: "copied", issue: 5034 }, "stopRaised"),
    ...counted({ kind: "copied", issue: 5112 }, "drift", "unresolvableAgent"),
  },
  /** The items to answer and the PR body form a completion is checked against, for the read of a human's task and for `complete_task`'s input. Unreadable is null on
   *  the task; `complete_task` throws it inside the verb (ADR 0442 決定3). The row of no type also holds the refusal of an invalid declaration. */
  completionDeclaration: {
    ...counted({ kind: "copied", issue: 5112 }, "gitTool", "host", "stopRaised"),
    ...counted({ kind: "copied", issue: 5078 }, "unclassified"),
    ...counted(
      { kind: "unreached" },
      "namedPlaceSide", "remoteSide", "copyOverLimit", "refsMoved", "drift", "declaredRepo", "rememberedRepo", "ghVersion", "firstCaptureRefused",
      "firstCaptureUnresolved", "unresolvableAgent", "recordContainer", "noReturnLineage", "remoteMismatch", "belongingMark", "checkoutUnreadable",
    ),
  },
  /** The version of a Harness's CLI, right before a Board call. Unreadable does not match the pinned one. */
  harnessCliVersion: untypedOnly({ kind: "copied", issue: 5078 }),
  /** The real spelling of a path compared with the board's own. Only the file system is asked, so no board bug is in the row. */
  comparedPath: untypedOnly({ kind: "decided", adr: "0040" }),
  /** Whether the human surface refuses a request without credentials. Only the request and the reading of its body are inside. */
  humanSurfaceProbe: untypedOnly({ kind: "decided", adr: "0036" }),
  /** Whether a sandbox can be entered on this host. Only starting the process is inside. Unreadable is always a breach: `spawnSync` returns a timeout
   *  and a signal as its value, so those are no failed read, and the caller tells them unobservable from that value (ADR 0537 決定2). */
  sandboxProbe: untypedOnly({ kind: "decided", adr: "0033" }),
} satisfies Record<string, ReadDeclaration>;

/** What the git that reads or writes the carried objects in the named place counts. The time limit passes: it found no damage, and it is the carried
 *  checkout's failure (ADR 0423 決定4・5). */
const onCarriedObjects = (adr: string): ReadDeclaration => ({
  ...counted({ kind: "decided", adr }, "gitTool"),
  // A full disk. The caller throws it on as the host failure it is
  ...counted({ kind: "decided", adr: "0433 決定5" }, "host"),
  // The row holds the file system's failures, which the carry's ADRs cover, and a board bug, which they do not
  ...counted({ kind: "copied", issue: 5078 }, "unclassified"),
  ...counted(
    { kind: "unreached" },
    "namedPlaceSide", "remoteSide", "copyOverLimit", "stopRaised", "refsMoved", "drift", "declaredRepo", "rememberedRepo", "ghVersion", "firstCaptureRefused",
    "firstCaptureUnresolved", "unresolvableAgent", "recordContainer", "noReturnLineage", "remoteMismatch", "belongingMark",
  ),
});

/** The reads around carrying work out of a checkout the board does not trust. The gate, the release, the interview's copy and the human doors of a
 *  workbench share them; only the gate and the release ask the last. */
const CARRY_READS = {
  /** Whether the carried objects read whole in the named place. Unreadable is damage, or damage nothing can name. */
  carriedObjects: onCarriedObjects("0408 決定1"),
  /** Putting the damaged objects back, then moving their loose files aside. The carry's failure gives the reason. */
  carriedReinsertion: onCarriedObjects("0388 決定2"),
  /** Which objects are missing, for the text of a carry that failed already. Unreadable, only those git's stderr named are said. */
  missingCarriedObjects: {
    ...counted({ kind: "copied", issue: 5112 }, "gitTool", "host", "checkoutUnreadable"),
    ...counted({ kind: "copied", issue: 5078 }, "unclassified"),
    ...counted(
      { kind: "unreached" },
      "namedPlaceSide", "remoteSide", "copyOverLimit", "stopRaised", "refsMoved", "drift", "declaredRepo", "rememberedRepo", "ghVersion", "firstCaptureRefused",
      "firstCaptureUnresolved", "unresolvableAgent", "recordContainer", "noReturnLineage", "remoteMismatch", "belongingMark",
    ),
  },
  /** The return branch's value, which the count of other tasks' commits leaves out (ADR 0417 決定2). Unreadable, its commits are counted. */
  returnBranchValue: {
    ...counted({ kind: "copied", issue: 5112 }, "gitTool", "host", "stopRaised", "drift", "rememberedRepo", "remoteMismatch"),
    ...counted({ kind: "copied", issue: 5078 }, "unclassified"),
    ...counted(
      { kind: "unreached" },
      "namedPlaceSide", "remoteSide", "copyOverLimit", "refsMoved", "declaredRepo", "ghVersion", "firstCaptureRefused", "firstCaptureUnresolved",
      "unresolvableAgent", "recordContainer", "noReturnLineage", "belongingMark", "checkoutUnreadable",
    ),
  },
} satisfies Record<string, ReadDeclaration>;

/** What closing a session from its record reads: the start-up's recovery, and the answer to the stop of a session it could not close. */
const SESSION_RECORD_READS = {
  /** The transcript. Unreadable marks the exit `stream_read: false`. */
  closedTranscript: untypedOnly({ kind: "decided", adr: "0432 決定1" }),
  /** The end of the stderr log. Unreadable leaves the field empty. */
  closedStderrTail: untypedOnly({ kind: "copied", issue: 5078 }),
  /** The directories a session may have left. Unreadable leaves them where they are. */
  sessionDirNames: untypedOnly({ kind: "copied", issue: 5078 }),
  /** The subjects of the commits a session made, for the judge of an objection and an RCA. Unreadable is an answer of its own (null), so that a
   *  registry that cannot be read or a repo that is gone does not stop the judgment. */
  sessionCommits: {
    // `stopRaised`: a registry that cannot be read
    ...counted({ kind: "copied", issue: 5672 }, "gitTool", "host", "stopRaised", "unclassified"),
    ...counted(
      { kind: "unreached" },
      "namedPlaceSide", "remoteSide", "copyOverLimit", "refsMoved", "drift", "declaredRepo", "rememberedRepo", "ghVersion", "firstCaptureRefused",
      "firstCaptureUnresolved", "unresolvableAgent", "recordContainer", "noReturnLineage", "remoteMismatch", "belongingMark", "checkoutUnreadable",
    ),
  },
} satisfies Record<string, ReadDeclaration>;

/** The reads of a workbench, and the one before a fetch by sha. Human doors share all but `containmentWorkbench`. */
const WORKBENCH_READS = {
  /** Whether a commit is in the named place already. Unreadable is absent, and the commit is fetched. */
  commitPresence: {
    ...untypedOnly({ kind: "copied", issue: 5078 }),
    // `gitTool` holds a commit that is absent, which ADR 0242 決定1 decides, and a git that could not tell, which it does not
    ...counted({ kind: "copied", issue: 5112 }, "gitTool", "host"),
  },
  /** The refs to delete from a workbench. While any ref there is unreadable, none is deleted. */
  workbenchRefs: {
    ...untypedOnly({ kind: "copied", issue: 5078 }),
    // `checkoutUnreadable`: only the time limit
    ...counted({ kind: "copied", issue: 5112 }, "gitTool", "host", "checkoutUnreadable"),
  },
  /** Whose the workbench is after its tip was taken in. Unreadable, it is kept: the first answer still moves its branch forward, and a repeated one
   *  leaves it as it is. */
  takenInWorkbench: {
    ...untypedOnly({ kind: "copied", issue: 5078 }),
    ...counted({ kind: "copied", issue: 5112 }, "namedPlaceSide", "gitTool", "host", "checkoutUnreadable"),
  },
  /** Opening the workbench that the stop of a containment pair points at. Unreadable, the stop says why it did not open. `stopRaised` passes: no
   *  second stop is added to it (ADR 0444 決定1). */
  containmentWorkbench: {
    ...counted(
      { kind: "copied", issue: 5112 },
      "namedPlaceSide", "gitTool", "host", "drift", "declaredRepo", "rememberedRepo", "remoteMismatch", "checkoutUnreadable",
    ),
    // The row also holds the workbench that cannot be read, as in `workbenchOpening`
    ...counted({ kind: "copied", issue: 5078 }, "unclassified"),
    ...counted(
      { kind: "unreached" },
      "remoteSide", "copyOverLimit", "refsMoved", "ghVersion", "firstCaptureRefused", "firstCaptureUnresolved", "unresolvableAgent", "recordContainer",
      "noReturnLineage", "belongingMark",
    ),
  },
} satisfies Record<string, ReadDeclaration>;

/** Read → what it counts as unreadable. Each process keeps its own part, as in `FAILURE_TABLE`. */
export const FAILED_READS = {
  ...LANDING_READS,
  ...GITHUB_READS,
  ...PICKUP_READS,
  ...WORKER_PREPARATION_READS,
  ...PROBE_READS,
  ...REF_BASELINE_READS,
  ...WRITE_TARGET_READS,
  ...CONVERGENCE_READS,
  ...TEARDOWN_READS,
  ...GIT_READS,
  ...NETWORK_AND_REGISTRY_READS,
  ...CARRY_READS,
  ...SESSION_RECORD_READS,
  ...WORKBENCH_READS,
};
