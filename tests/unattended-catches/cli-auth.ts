import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "execFailureEnvelope", sites: ["catch folds"], kind: "answerOnly", reason: "only JSON.parse is inside: output that does not parse has no envelope" },
] satisfies Exception[];
