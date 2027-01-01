import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "handOverOverdue", sites: ["catch folds"], kind: "outsideStages", reason: "a watchdog tick (ADR 0522 決定1): a conversation that was not handed over goes to the console and waits again, and the others go on" },
] satisfies Exception[];
