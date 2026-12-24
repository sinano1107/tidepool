import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "writeRecord", sites: ["catch rewraps"], kind: "typesAtSource", reason: "puts the record container's type on a write that failed (ADR 0266)" },
  { fn: "readRecordFile", sites: ["catch folds; rethrows"], kind: "answerOnly", reason: "ENOENT means no record; the rest is rethrown" },
  { fn: "TranscriptStore.readPrompt", sites: ["catch folds; rethrows"], kind: "answerOnly", reason: "ENOENT and a record that does not parse mean no prompt; the rest is rethrown" },
] satisfies Exception[];
