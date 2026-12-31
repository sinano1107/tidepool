import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "withoutStopped", sites: ["catch reads RegistryUnreadableError, isUnresolvableAgentError; folds"], kind: "humanDoor", reason: "runs only with `leaveOut`, which pickup does not pass and only human doors do: the task and queue reads of the WebUI and the management MCP, and the move door's Pickable head check. They leave out the reason they cannot read and log the failure, except an agent or registry failure, which its own stop says (ADR 0543 決定8)" },
  { fn: "allEntriesExcluded", sites: ["catch reads isUnresolvableAgentError; rethrows"], kind: "humanDoor", reason: "the queue reads of the WebUI and the management MCP" },
  { fn: "startScheduler>pickup", sites: ["catch reads SkillNameOverlapError; rethrows", "catch folds; hands over"], kind: "conformsOutOfSight", reason: "returns first when the session is already over (#1973) and settles the failures that are the task's own, which only the pickup looks at (`TASK_FAILURES`, ADR 0522 決定8); the other puts the task's own type on a skill name overlap first seen at the spawn (ADR 0498 決定6)" },
  { fn: "startScheduler>dependencyGate", sites: ["catch folds; hands over"], kind: "conformsOutOfSight", reason: "a dependency GitHub did not answer for goes back as the `gitHub` verdict, which the poll hands to `issueExpansion`; the rest goes to `pickupPlaceRead` here" },
  { fn: "startScheduler>loggedEnd", sites: [".then folds"], kind: "outsideStages", reason: "the poll's trigger waits for a poll to end, not for its result (#3711)" },
  { fn: "startScheduler>pollNow", sites: [".catch folds"], kind: "outsideStages", reason: "the poll's trigger, called from an interval (#4029)" },
  { fn: "startScheduler>watchDependencies", sites: ["catch folds"], kind: "outsideStages", reason: "only the 60-second interval checks waiting tasks and retries failed reads on the next tick (ADR 0528 決定7)" },
  { fn: "startScheduler>everyMinute", sites: [".catch folds"], kind: "outsideStages", reason: "the intervals of the dependency watch and of the recheck of failed GitHub reads log a failed tick, and the next one tries again (ADR 0522 決定1)" },
] satisfies Exception[];
