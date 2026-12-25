import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "runTeardownSteps", sites: [".catch folds", "catch folds"], kind: "conformsOutOfSight", reason: "hands the failure to the table through `holdThrownRest`, which keeps it with the hands still to run" },
  { fn: "drive", sites: ["catch rewraps", ".then rewraps"], kind: "conformsOutOfSight", reason: "carries the failure and the hands still to run out to `runTeardownSteps`, or to the answer that runs them again" },
  { fn: "acceptRerun>threwAgain", sites: ["read RegistryUnreadableError"], kind: "humanDoor", reason: "the answers that re-run a teardown word their refusal with it" },
  { fn: "acceptRerun", sites: ["catch reads threwAgain; folds; rewraps", "read threwAgain"], kind: "humanDoor", reason: "the answers that re-run a teardown" },
  { fn: "acceptRegistryWait>absorb", sites: ["read RegistryUnreadableError"], kind: "humanDoor", reason: "the answer to the registry stop re-runs the teardown that waited for it" },
  { fn: "teardown", sites: ["catch folds"], kind: "conformsOutOfSight", reason: "carries the failed token to the release, which throws it where the protected branch would have been fetched (ADR 0093)" },
] satisfies Exception[];
