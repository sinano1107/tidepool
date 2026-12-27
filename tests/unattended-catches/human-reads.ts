import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "waitPlaces>arrived", sites: ["catch folds"], kind: "humanDoor", reason: "the task and queue reads of the WebUI and the management MCP show a dependency they cannot compare as still waited for; pickup stops the workspace (ADR 0528 決定8)" },
] satisfies Exception[];
