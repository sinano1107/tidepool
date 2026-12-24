import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "allEntriesExcluded", sites: ["catch reads isUnresolvableAgentError; rethrows"], kind: "humanDoor", reason: "the queue reads of the WebUI and the management MCP" },
  { fn: "startScheduler>stopPlace>placeQuarantine", sites: ["read quarantineWorkspace"], kind: "conformsOutOfSight", reason: "the execution of a destination, which the pickup's catches hand the table" },
  { fn: "startScheduler>stopPlace>guidedPlaceQuarantine", sites: ["read quarantineWithRepoAccessGuidance"], kind: "conformsOutOfSight", reason: "the execution of a destination, which the pickup's catches hand the table" },
  { fn: "startScheduler>pickup", sites: ["catch folds; hands over"], kind: "conformsOutOfSight", reason: "returns first when the session is already over (#1973) and settles the failures that are the task's own, which only the pickup looks at (`TASK_FAILURES`, ADR 0522 決定8)" },
  { fn: "startScheduler>loggedEnd", sites: [".then folds"], kind: "outsideStages", reason: "the poll's trigger waits for a poll to end, not for its result (#3711)" },
  { fn: "startScheduler>pollNow", sites: [".catch folds"], kind: "outsideStages", reason: "the poll's trigger, called from an interval (#4029)" },
] satisfies Exception[];
