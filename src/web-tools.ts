import type { Provider } from "./provider.js";
import { type Role, roleOpensWebTools } from "./role.js";

/** その session が使える web の道具(GLOSSARY.md「web の道具」)。道具の一覧・許可の引数・worker への説明文・init 行の照合・spawn の記録は、どれも
 *  `webToolsOf` のこの出力を読み、条件を組み直さない(ADR 0559)。 */
export interface WebTools {
  search: boolean;
  /** 許可と役が開くのに伏せた道具(ADR 0559 決定6)。無ければ欄ごと無い。 */
  hidden?: WebToolsHidden;
}

/** spawn の記録に残す、伏せた道具とその理由。`provider_unverified` は、その提供元で使えると確かめていない。 */
export interface WebToolsHidden {
  tools: "search"[];
  reason: "provider_unverified";
}

/** 使える web の道具を決める1つの規則(ADR 0559 決定1・2・6): agent 定義の許可、役の上限、提供元。許可や役が閉じたものは伏せたと数えない。
 *  shortcut: Claude の取得と Codex の検索はまだ開かず、伏せたとも残さない —— 取得は #5873、Codex は #5875 がここに足す。 */
export function webToolsOf(permitted: true | undefined, role: Role, provider: Provider): WebTools {
  if (!permitted || !roleOpensWebTools(role)) return { search: false };
  if (provider === "moonshot") return { search: false, hidden: { tools: ["search"], reason: "provider_unverified" } };
  return { search: provider === "anthropic" };
}
