import { expect, it } from "vitest";
import type { Provider } from "../src/provider.js";
import type { Role } from "../src/role.js";
import { type FetchAcceptance, type WebTools, webToolsOf } from "../src/web-tools.js";

/** web の道具を決める1つの規則の表(ADR 0559 決定1・2・3・6): agent の許可 × 役 × 提供元 × workspace の2つの欄。 */

const OPEN_ROLES = ["work", "review", "probe_audit", "interview_root", "examinee"] as const satisfies readonly Role[];
const CLOSED_ROLES = ["memory_repair", "routing_repair"] as const satisfies readonly Role[];
const PROVIDERS = ["anthropic", "openai", "moonshot"] as const satisfies readonly Provider[];
const CLOSED: WebTools = { search: false };
const DOMAINS = ["docs.example.com", "*.Example.ORG"];
// 使えると確かめていないので両方を伏せる(ADR 0096)—— 行き先を引き受けた workspace でも、理由は提供元
const KIMI: WebTools = { search: false, hidden: { tools: ["search", "fetch"], reason: "provider_unverified" } };
const SEARCH_ONLY: WebTools = { search: true, hidden: { tools: ["fetch"], reason: "no_accepted_destination" } };

// Codex の道具は検索と閲覧が1つで、workspace の登録では範囲が変わらない(ADR 0559 決定4)—— 行き先を引き受けた workspace でも、取得は伏せた道具
const CODEX: WebTools = { search: true, searchOpensPages: true, hidden: { tools: ["fetch"], reason: "provider_has_no_fetch" } };

const LISTED = { allowed_domains: DOMAINS };
const ANY_SITE = { web_fetch_any_site: true };
it.each(OPEN_ROLES.flatMap((role) => [
  [role, "moonshot", {}, KIMI],
  [role, "moonshot", LISTED, KIMI],
  [role, "moonshot", ANY_SITE, KIMI],
  [role, "openai", {}, CODEX],
  [role, "openai", LISTED, CODEX],
  [role, "openai", ANY_SITE, CODEX],
  [role, "anthropic", {}, SEARCH_ONLY],
  [role, "anthropic", { allowed_domains: [] }, SEARCH_ONLY],
  [role, "anthropic", { web_fetch_any_site: false }, SEARCH_ONLY],
  // 大文字の綴りは、URL の host と同じ小文字に揃う
  [role, "anthropic", LISTED, { search: true, fetch: ["docs.example.com", "*.example.org"] }],
  [role, "anthropic", ANY_SITE, { search: true, fetch: "any" }],
  [role, "anthropic", { ...LISTED, ...ANY_SITE }, { search: true, fetch: "any" }],
] satisfies [Role, Provider, FetchAcceptance, WebTools][]))("許可のある agent の %s が %s で、登録が %j の workspace で走ると %j", (role, provider, workspace, expected) => {
  expect(webToolsOf(true, role, provider, workspace)).toEqual(expected);
});

it("規則の知らない提供元では、許可があっても両方を伏せる —— 足した提供元が Claude の規則で開いて始まらない", () => {
  expect(webToolsOf(true, "work", "unlisted" as Provider, ANY_SITE)).toEqual(KIMI);
});

const OPENED = { ...LISTED, ...ANY_SITE };
it.each(CLOSED_ROLES.flatMap((role) => PROVIDERS.map((provider) => [role, provider] as const)))("許可があっても役 %s は %s で何も使えず、伏せたとも残さない", (role, provider) => {
  expect(webToolsOf(true, role, provider, OPENED)).toEqual(CLOSED);
});

it.each([...OPEN_ROLES, ...CLOSED_ROLES].flatMap((role) => PROVIDERS.map((provider) => [role, provider] as const)))("許可の無い agent の %s は %s で何も使えず、伏せたとも残さない", (role, provider) => {
  expect(webToolsOf(undefined, role, provider, OPENED)).toEqual(CLOSED);
});
