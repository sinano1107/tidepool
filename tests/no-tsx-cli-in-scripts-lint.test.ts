import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..");

// a command segment whose program is tsx, after env assignments and an optional npx
const invokesTsxCli = (script: string) =>
  script.split(/&&|\|\||[;|&]/).some((command) => /^(?:\w+=\S*\s+)*(?:npx\s+)?tsx(?:\s|$)/.test(command.trim()));

// ADR 0517 決定2: tsx の CLI は IPC の pipe を listen し、worker の sandbox の中ではそれが EPERM で落ちる。
// `node --import tsx` は pipe を作らない
describe("package.json scripts", () => {
  it("検査は tsx の CLI の起こし方を拾い、`node --import tsx` は拾わない", () => {
    for (const caught of ["tsx x.ts", "FOO=1 tsx x.ts", "npx tsx x.ts", "true && tsx x.ts", "true; FOO=1 npx tsx x.ts"]) {
      expect(invokesTsxCli(caught), caught).toBe(true);
    }
    expect(invokesTsxCli("node --import tsx x.ts")).toBe(false);
  });

  it("tsx の CLI を起こさず、`node --import tsx` で起こす", () => {
    const { scripts } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> };
    expect(Object.entries(scripts).filter(([, script]) => invokesTsxCli(script))).toEqual([]);
  });
});
