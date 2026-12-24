import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "readBoardCgroup", sites: ["catch folds"], kind: "notMoved", ticket: 5087, reason: "folds a failed read" },
  { fn: "isEmpty", sites: ["catch folds"], kind: "notMoved", ticket: 5087, reason: "folds a failed read" },
  { fn: "moveBoardToLeaf", sites: ["catch folds; rethrows", "catch folds; rethrows"], kind: "notMoved", ticket: 5087, reason: "swallows the failure of a hand that must not stop its stage" },
  { fn: "cgroupContainerRuntime>preflight", sites: ["catch folds"], kind: "notMoved", ticket: 5087, reason: "swallows the failure of a hand that must not stop its stage" },
  { fn: "cgroupContainerRuntime>preflight", sites: ["catch folds", "catch folds", "catch folds"], kind: "notMoved", ticket: 5087, reason: "folds a failed read" },
  { fn: "containerAt", sites: ["catch folds"], kind: "notMoved", ticket: 5087, reason: "swallows the failure of a hand that must not stop its stage" },
  { fn: "containerAt>armEmptyWatch", sites: ["catch folds"], kind: "notMoved", ticket: 5087, reason: "folds a failed read" },
  { fn: "containerAt>spawn", sites: ["on error folds"], kind: "notMoved", ticket: 5087, reason: "a listener: counts a process that never spawned out of the container" },
  { fn: "containerAt>forceReclaim", sites: ["catch folds"], kind: "notMoved", ticket: 5087, reason: "swallows the failure of a hand that must not stop its stage" },
  { fn: "watchAllotment>check", sites: ["catch folds"], kind: "notMoved", ticket: 5087, reason: "folds a failed read" },
  { fn: "watchAllotment>arm", sites: ["catch folds"], kind: "notMoved", ticket: 5087, reason: "swallows the failure of a hand that must not stop its stage" },
  { fn: "listProcesses", sites: ["catch folds; rethrows", "catch folds"], kind: "agentVerb", reason: "the verb guard that looks up which session called reads the container's processes (ADR 0452 決定2)" },
  { fn: "leftoverContainers", sites: ["catch folds"], kind: "notMoved", ticket: 5087, reason: "folds a failed read" },
] satisfies Exception[];
