import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "runTeardownSteps>fail", sites: ["read holdThrownRest"], kind: "notMoved", ticket: 5092, reason: "the named handler of the runner" },
  { fn: "runTeardownSteps", sites: [".catch reads holdThrownRest; folds", "catch reads fail; folds"], kind: "notMoved", ticket: 5092, reason: "chooses a destination itself" },
  { fn: "holdThrownRest", sites: ["read raisedRegistryStop"], kind: "notMoved", ticket: 5092, reason: "where the runner sends the hand that threw: a raised registry stop gets no question of its own (ADR 0444 決定2)" },
  { fn: "drive", sites: ["catch rewraps", ".then rewraps"], kind: "notMoved", ticket: 5092, reason: "rewraps the failure" },
  { fn: "acceptRerun>threwAgain", sites: ["read raisedRegistryStop"], kind: "humanDoor", reason: "the answers that re-run a teardown word their refusal with it" },
  { fn: "acceptRerun", sites: ["catch reads threwAgain; folds; rewraps", "read threwAgain"], kind: "humanDoor", reason: "the answers that re-run a teardown" },
  { fn: "acceptRegistryWait>absorb", sites: ["read raisedRegistryStop", "read holdThrownRest"], kind: "humanDoor", reason: "the answer to the registry stop re-runs the teardown that waited for it" },
  { fn: "teardown", sites: ["catch folds"], kind: "notMoved", ticket: 5092, reason: "folds a failed read" },
  { fn: "runPlaceToRelease", sites: ["catch reads UnknownWorkspaceError, quarantineWorkspace; rethrows"], kind: "notMoved", ticket: 5092, reason: "chooses a destination itself" },
] satisfies Exception[];
