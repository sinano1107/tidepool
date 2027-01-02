import type { Provider } from "./provider.js";
import { type Role, roleOpensWebTools } from "./role.js";
import type { WorkspaceConfig } from "./workspace.js";

/** その session が使える web の道具(GLOSSARY.md「web の道具」)。道具の一覧・許可の引数・行き先の外の取得を拒む hook・worker への説明文・init 行の
 *  照合・spawn の記録は、どれも `webToolsOf` のこの出力を読み、条件を組み直さない(ADR 0559)。 */
export interface WebTools {
  search: boolean;
  /** 検索の道具が、提供元の開けるページの閲覧も兼ねる(Codex、ADR 0559 決定4)。無ければ結果だけを返す。 */
  searchOpensPages?: true;
  /** 取得できるドメイン(`allowed_domains` の文法、小文字)か、任意のサイト。無ければ取得は使えない。 */
  fetch?: readonly string[] | "any";
  /** 許可と役が開くのに伏せた道具(ADR 0559 決定6)。無ければ欄ごと無い。 */
  hidden?: WebToolsHidden;
}

/** spawn の記録に残す、伏せた道具とその理由。`provider_unverified` は、その提供元で使えると確かめていない(Kimi —— 取得は使えないと提供元が明記している、ADR 0096 —— と、
 *  規則の知らない提供元)。`provider_has_no_fetch` は、その提供元に取得だけの道具が無く、検索の道具が開くのは提供元の
 *  開けるページだけである(Codex、ADR 0559 決定4)。`no_accepted_destination` は、workspace が取得の行き先を引き受けていない(ADR 0559 決定3)。 */
export interface WebToolsHidden {
  tools: ("search" | "fetch")[];
  reason: "provider_unverified" | "provider_has_no_fetch" | "no_accepted_destination";
}

/** workspace の登録のうち、取得の行き先の引き受けを言う2つの欄(ADR 0559 決定3)。 */
export type FetchAcceptance = Pick<WorkspaceConfig, "allowed_domains" | "web_fetch_any_site">;

/** 使える web の道具を決める1つの規則(ADR 0559 決定1・2・3・6): agent 定義の許可、役の上限、提供元、workspace の2つの欄。許可や役が
 *  閉じたものは伏せたと数えない。 */
export function webToolsOf(permitted: true | undefined, role: Role, provider: Provider, workspace: FetchAcceptance): WebTools {
  if (!permitted || !roleOpensWebTools(role)) return { search: false };
  // ADR 0559 決定4: 範囲は workspace の欄で変わらないので、欄を読まない
  if (provider === "openai") return { search: true, searchOpensPages: true, hidden: { tools: ["fetch"], reason: "provider_has_no_fetch" } };
  // 下の規則は Claude のもの —— 使えると確かめた提供元だけを通す
  if (provider !== "anthropic") return { search: false, hidden: { tools: ["search", "fetch"], reason: "provider_unverified" } };
  if (workspace.web_fetch_any_site) return { search: true, fetch: "any" };
  if (!workspace.allowed_domains?.length) return { search: true, hidden: { tools: ["fetch"], reason: "no_accepted_destination" } };
  // hook が照合する URL の host は小文字なので揃える。CLI の許可の規則は、小文字のドメインで大文字の URL にも当たる(2.1.355 の実測)
  return { search: true, fetch: workspace.allowed_domains.map((domain) => domain.toLowerCase()) };
}
