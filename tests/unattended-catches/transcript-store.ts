import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "writeRecord", sites: ["catch rewraps"], kind: "typesAtSource", reason: "puts the record container's type on a write that failed (ADR 0266)" },
  { fn: "readRecordFile", sites: ["catch folds; rethrows"], kind: "answerOnly", reason: "ENOENT means no record; the rest is rethrown" },
  { fn: "recordSession>checkLedgers", sites: ["catch folds"], kind: "notMoved", ticket: 5087, reason: "swallows the failure of a hand that must not stop its stage" },
  { fn: "TranscriptStore.open>watch", sites: ["on error folds"], kind: "notMoved", ticket: 5087, reason: "a listener: hands a transcript that stopped being written to the board's one shot (ADR 0342 決定5)" },
  { fn: "TranscriptStore.readPrompt", sites: ["catch folds; rethrows"], kind: "answerOnly", reason: "ENOENT and a record that does not parse mean no prompt; the rest is rethrown" },
] satisfies Exception[];
