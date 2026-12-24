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

/** The pickup's stages after it holds the slot. Destinations: `passOn` rethrows to the outer catch; `guidedPlaceQuarantine` is
 *  `quarantineWithRepoAccessGuidance`, which still decides by type whether guidance is added (#5085 moves that here).
 *  For `drift`, in the gate and in the preparation, it looks the name up again and rethrows while the name stays unresolved, so the pickup
 *  ends as spawn_failed and no place is quarantined. */
const SLOT_HELD_PICKUP = {
  /** The gate's list of before-open predicates. */
  pickupGate: {
    namedPlaceSide: unreached("guidedPlaceQuarantine"),
    gitTool: decided("guidedPlaceQuarantine", "0433 決定3"),
    remoteSide: unreached("guidedPlaceQuarantine"),
    host: decided("passOn", "0433 決定5"),
    copyOverLimit: decided("passOn", "0477 決定3"),
    stopRaised: decided("passOn", "0444 決定3"),
    refsMoved: unreached("guidedPlaceQuarantine"),
    drift: copied("guidedPlaceQuarantine", 5099),
    declaredRepo: unreached("guidedPlaceQuarantine"),
    rememberedRepo: decided("guidedPlaceQuarantine", "0378 決定8"),
    ghVersion: unreached("guidedPlaceQuarantine"),
    firstCaptureRefused: unreached("guidedPlaceQuarantine"),
    firstCaptureUnresolved: unreached("guidedPlaceQuarantine"),
    unresolvableAgent: unreached("guidedPlaceQuarantine"),
    recordContainer: unreached("guidedPlaceQuarantine"),
    noReturnLineage: unreached("guidedPlaceQuarantine"),
    remoteMismatch: decided("guidedPlaceQuarantine", "0378 決定3"),
    belongingMark: decided("guidedPlaceQuarantine", "0436 決定4"),
    checkoutUnreadable: unreached("guidedPlaceQuarantine"),
    // What lags is a board bug. The row also holds typed failures whose workspace Quarantine is decided: BoardStateOverlapError
    // (ADR 0040, ADR 0377 決定4), GitDirNotADirectoryError and NoOwnGitDirError (ADR 0146 決定2). They must leave it before the cell changes
    unclassified: lagging("guidedPlaceQuarantine", "0433 決定2", 3945),
  },
  /** Opening the interview room. */
  pickupRoom: {
    namedPlaceSide: unreached("placeQuarantine"),
    gitTool: decided("placeQuarantine", "0433 決定3"),
    remoteSide: unreached("placeQuarantine"),
    host: lagging("placeQuarantine", "0433 決定5", 3945),
    copyOverLimit: unreached("placeQuarantine"),
    stopRaised: unreached("placeQuarantine"),
    refsMoved: unreached("placeQuarantine"),
    drift: unreached("placeQuarantine"),
    declaredRepo: unreached("placeQuarantine"),
    rememberedRepo: unreached("placeQuarantine"),
    ghVersion: unreached("placeQuarantine"),
    firstCaptureRefused: unreached("placeQuarantine"),
    firstCaptureUnresolved: unreached("placeQuarantine"),
    unresolvableAgent: unreached("placeQuarantine"),
    recordContainer: unreached("placeQuarantine"),
    noReturnLineage: unreached("placeQuarantine"),
    remoteMismatch: unreached("placeQuarantine"),
    belongingMark: unreached("placeQuarantine"),
    checkoutUnreadable: unreached("placeQuarantine"),
    unclassified: lagging("placeQuarantine", "0433 決定2", 3945),
  },
  /** Preparing the named place and opening the task checkout. */
  pickupPreparation: {
    // ADR 0443 (rejected options): this family takes no repair guidance
    namedPlaceSide: lagging("guidedPlaceQuarantine", "0443", 3945),
    gitTool: decided("guidedPlaceQuarantine", "0433 決定3"),
    remoteSide: unreached("guidedPlaceQuarantine"),
    host: decided("passOn", "0433 決定5"),
    copyOverLimit: decided("passOn", "0477 決定3"),
    stopRaised: decided("passOn", "0444 決定3"),
    // ADR 0067 決定2: guidance belongs to a repo access failure only, so a baseline violation gets none
    refsMoved: decided("placeQuarantine", "0351 決定2"),
    drift: copied("guidedPlaceQuarantine", 5099),
    declaredRepo: decided("passOn", "0419 決定2"),
    rememberedRepo: decided("guidedPlaceQuarantine", "0378 決定8"),
    ghVersion: unreached("guidedPlaceQuarantine"),
    firstCaptureRefused: decided("raisedStop", "0373 決定13"),
    firstCaptureUnresolved: copied("passOn", 5099),
    unresolvableAgent: unreached("guidedPlaceQuarantine"),
    recordContainer: unreached("guidedPlaceQuarantine"),
    noReturnLineage: decided("passOn", "0421 決定3"),
    remoteMismatch: decided("guidedPlaceQuarantine", "0378 決定3"),
    belongingMark: unreached("guidedPlaceQuarantine"),
    checkoutUnreadable: unreached("guidedPlaceQuarantine"),
    // What lags is a board bug. The row also holds typed failures whose workspace Quarantine is decided: WithheldSectionsMismatchError
    // (ADR 0493 決定3), SkillNameOverlapError (ADR 0498 決定6), ShallowRepositoryError (ADR 0411 決定5). They must leave it before the cell changes
    unclassified: lagging("guidedPlaceQuarantine", "0433 決定2", 3945),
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
    remoteSide: unreached("wrap"),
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

/** The container, the CLI probes and the transcript store. What fails there is a file, a process or a stream, and no such failure has a type. */
const CONTAINER_AND_TRANSCRIPT = {
  /** A hand whose failure is not said: removing an empty container, writing `cgroup.kill`, watching the allotment, a CLI's stdin. */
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

/** ADR 0522 決定2〜4: stage → family → destination, today's behaviour as it is. Each process keeps its own part; an empty cell is a type error. */
export const FAILURE_TABLE = {
  ...GATE_WRAPPER,
  ...SLOT_HELD_PICKUP,
  ...CONTAINER_AND_TRANSCRIPT,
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
    ...counted({ kind: "decided", adr: "0387 決定1" }, "gitTool", "host"),
    ...counted({ kind: "copied", issue: 5112 }, "drift", "declaredRepo", "remoteMismatch"),
    // The row also holds the network failures until they have a type (#3999); ADR 0387 決定1 decides those
    ...counted({ kind: "copied", issue: 5078 }, "unclassified"),
    ...counted(
      { kind: "unreached" },
      "namedPlaceSide", "remoteSide", "copyOverLimit", "refsMoved", "ghVersion", "firstCaptureRefused", "firstCaptureUnresolved", "unresolvableAgent",
      "recordContainer", "noReturnLineage", "belongingMark", "checkoutUnreadable",
    ),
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
  /** Resolving the workspace of a landing candidate. */
  landingRootWorkspace: {
    ...counted({ kind: "copied", issue: 5112 }, "stopRaised", "drift"),
    ...counted({ kind: "copied", issue: 5078 }, "unclassified"),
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

const untypedOnly = (from: Provenance): ReadDeclaration => allButUnclassified<Provenance>({ kind: "unreached" }, from);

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

/** Read → what it counts as unreadable. Each process keeps its own part, as in `FAILURE_TABLE`. */
export const FAILED_READS = {
  ...LANDING_READS,
  ...PROBE_READS,
};
