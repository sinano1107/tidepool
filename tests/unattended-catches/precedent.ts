import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "readEventId", sites: ["catch folds"], kind: "answerOnly", reason: "only JSON.parse is inside: a response that is not JSON carries no event id" },
] satisfies Exception[];
