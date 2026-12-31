import { readFileSync } from "node:fs";
import { expect } from "vitest";

/** 最終 verb の登録口: 完了などの1つと、完了のほかに作業記録を書いて終える verb のもの(ADR 0551 決定3)と、そのうち分解の2つのもの。 */
export const finalVerbNames = () => ["registerFinalVerb", "registerEndingVerb", "registerSplitVerb"].flatMap((registrar) => registeredNames("mcp.ts", registrar));

/** source の登録名 —— 描画と独立した分母(テスト3)。最終 verb の登録口が受けた名前を次の口へ渡す箇所を除き、名前は literal で書く。 */
export function registeredNames(file: string, registrar = "registerTool"): string[] {
  let source = readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
  if (file === "mcp.ts") source = source.replace(/\b(registerTool|registerFinalVerb|registerEndingVerb)\(\s*name,/g, "");
  const names = [...source.matchAll(new RegExp(`\\b${registrar}\\(\\s*"([a-z_]+)"`, "g"))].map((m) => m[1]!);
  expect(names).toHaveLength(source.match(new RegExp(`\\b${registrar}\\(`, "g"))?.length ?? 0);
  return names;
}
