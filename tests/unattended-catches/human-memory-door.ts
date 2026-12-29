import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "refusingUnreadable", sites: ["catch reads CheckoutHostError, GitToolError, UnreadableRefError; rethrows"], kind: "humanDoor", reason: "the settings HTTP and the management MCP refuse a memory write whose workspace git or the host cannot read (ADR 0427 決定3)" },
] satisfies Exception[];
