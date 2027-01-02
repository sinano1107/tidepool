import { expect, it } from "vitest";
import type { Provider } from "../src/provider.js";
import type { Role } from "../src/role.js";
import { type WebTools, webToolsOf } from "../src/web-tools.js";

/** web の道具を決める1つの規則の表(ADR 0559 決定1・2・6): agent の許可 × 役 × 提供元。 */

const OPEN_ROLES = ["work", "review", "probe_audit", "interview_root", "examinee"] as const satisfies readonly Role[];
const CLOSED_ROLES = ["memory_repair", "routing_repair"] as const satisfies readonly Role[];
const PROVIDERS = ["anthropic", "openai", "moonshot"] as const satisfies readonly Provider[];
const CLOSED: WebTools = { search: false };

it.each(OPEN_ROLES.flatMap((role) => [
  // 使えると確かめていないので伏せ、その事実を残す(ADR 0096)
  [role, "moonshot", { search: false, hidden: { tools: ["search"], reason: "provider_unverified" } }],
  // Codex の検索は #5875 が開ける
  [role, "openai", CLOSED],
  [role, "anthropic", { search: true }],
] satisfies [Role, Provider, WebTools][]))("許可のある agent の %s が %s で走ると %j", (role, provider, expected) => {
  expect(webToolsOf(true, role, provider)).toEqual(expected);
});

it.each(CLOSED_ROLES.flatMap((role) => PROVIDERS.map((provider) => [role, provider] as const)))("許可があっても役 %s は %s で何も使えず、伏せたとも残さない", (role, provider) => {
  expect(webToolsOf(true, role, provider)).toEqual(CLOSED);
});

it.each([...OPEN_ROLES, ...CLOSED_ROLES].flatMap((role) => PROVIDERS.map((provider) => [role, provider] as const)))("許可の無い agent の %s は %s で何も使えず、伏せたとも残さない", (role, provider) => {
  expect(webToolsOf(undefined, role, provider)).toEqual(CLOSED);
});
