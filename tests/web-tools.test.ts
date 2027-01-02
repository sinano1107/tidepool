import { expect, it } from "vitest";
import type { Provider } from "../src/provider.js";
import type { Role } from "../src/role.js";
import { type WebTools, webToolsOf } from "../src/web-tools.js";

/** web の道具を決める1つの規則の表(ADR 0559 決定1・2・3・6): agent の許可 × 役 × 提供元 × workspace の `allowed_domains`。 */

const OPEN_ROLES = ["work", "review", "probe_audit", "interview_root", "examinee"] as const satisfies readonly Role[];
const CLOSED_ROLES = ["memory_repair", "routing_repair"] as const satisfies readonly Role[];
const PROVIDERS = ["anthropic", "openai", "moonshot"] as const satisfies readonly Provider[];
const CLOSED: WebTools = { search: false };
const DOMAINS = ["docs.example.com", "*.Example.ORG"];
// 使えると確かめていないので両方を伏せる(ADR 0096)—— 行き先を引き受けた workspace でも、理由は提供元
const KIMI: WebTools = { search: false, hidden: { tools: ["search", "fetch"], reason: "provider_unverified" } };
const SEARCH_ONLY: WebTools = { search: true, hidden: { tools: ["fetch"], reason: "no_accepted_destination" } };

it.each(OPEN_ROLES.flatMap((role) => [
  [role, "moonshot", undefined, KIMI],
  [role, "moonshot", DOMAINS, KIMI],
  // Codex の検索は #5875 が開ける
  [role, "openai", undefined, CLOSED],
  [role, "openai", DOMAINS, CLOSED],
  [role, "anthropic", undefined, SEARCH_ONLY],
  [role, "anthropic", [], SEARCH_ONLY],
  // 大文字の綴りは、URL の host と同じ小文字に揃う
  [role, "anthropic", DOMAINS, { search: true, fetch: ["docs.example.com", "*.example.org"] }],
] satisfies [Role, Provider, string[] | undefined, WebTools][]))("許可のある agent の %s が %s で、allowed_domains が %j の workspace で走ると %j", (role, provider, domains, expected) => {
  expect(webToolsOf(true, role, provider, domains)).toEqual(expected);
});

it.each(CLOSED_ROLES.flatMap((role) => PROVIDERS.map((provider) => [role, provider] as const)))("許可があっても役 %s は %s で何も使えず、伏せたとも残さない", (role, provider) => {
  expect(webToolsOf(true, role, provider, DOMAINS)).toEqual(CLOSED);
});

it.each([...OPEN_ROLES, ...CLOSED_ROLES].flatMap((role) => PROVIDERS.map((provider) => [role, provider] as const)))("許可の無い agent の %s は %s で何も使えず、伏せたとも残さない", (role, provider) => {
  expect(webToolsOf(undefined, role, provider, DOMAINS)).toEqual(CLOSED);
});
