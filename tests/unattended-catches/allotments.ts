import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "cgroupLimit", sites: ["catch folds; rethrows"], kind: "answerOnly", reason: "ENOENT means the cgroup has no such limit; the rest is rethrown" },
] satisfies Exception[];
