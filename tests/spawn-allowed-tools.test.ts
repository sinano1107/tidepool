import { describe, expect, it } from "vitest";
import { spawnAllowedTools } from "../src/claude-worker.js";

const NO_WEB = { search: false };

/** ADR 0035(issue #144)/ ADR 0038(issue #151): worker の床は permission
 *  モードの**残余の既定**であり、review は `manual`、work は `acceptEdits` で
 *  走る。どちらも「非許可は全部拒否」ではなく「ルールが何も言っていない操作は
 *  承認要求 → headless では誰も承認できないので拒否」という形なので、盤面が
 *  明示的に開ける必要があるものだけをこの関数が組み立てる。
 *  `reviewToolDenials` と同じ「組み立ては純関数、配線は session() 側」の分離。
 *  期待値はこのファイル側の独立した literal で書く(実装を import して
 *  組み立て直すとトートロジーになる)。 */
describe("spawnAllowedTools", () => {
  it("どの task type でも tidepool MCP サーバをサーバ単位で allow する", () => {
    // 盤面への唯一の channel。開けないと verb が全部承認待ちで詰まり、セッションは
    // 「モデルが何もせず終了した」ようにしか見えない(ADR 0035 事実2 が review で
    // 実測、ADR 0038 が work でも同じことを実測)。綴りは本番 mcp-config の server
    // キーと同名のサーバ単位 — verb 列挙ではない。
    expect(spawnAllowedTools("work", [], NO_WEB)).toEqual(["mcp__tidepool"]);
    expect(spawnAllowedTools("review", [], NO_WEB)).toEqual(["mcp__tidepool"]);
    expect(spawnAllowedTools("question", [], NO_WEB)).toEqual(["mcp__tidepool"]);
  });

  it("review は review_allowed_commands を Bash の接頭辞パターンに機械変換して足す", () => {
    // registry が持つのはホスト非依存のコマンド接頭辞で、CLI の綴りは盤面が
    // 与える。2語の接頭辞も接頭辞のまま(実測で `npm test -- <file>` と
    // `npm test 2>&1 | tail -5` が通り、`npx vitest` は承認要求になる)。
    expect(spawnAllowedTools("review", ["npm test", "npm run lint"], NO_WEB)).toEqual([
      "mcp__tidepool",
      "Bash(npm test*)",
      "Bash(npm run lint*)",
    ]);
  });

  it("その spawn が宣言した代理サーバも、どの task type でもサーバ単位で allow する —— tool を絞るのは代理の側(ADR 0327 決定1)", () => {
    expect(spawnAllowedTools("work", [], NO_WEB, ["blender", "docs"])).toEqual(["mcp__tidepool", "mcp__blender", "mcp__docs"]);
    expect(spawnAllowedTools("review", ["npm test"], NO_WEB, ["blender"])).toEqual(["mcp__tidepool", "mcp__blender", "Bash(npm test*)"]);
  });

  it("review_allowed_commands は review 専用 — 他の task type には畳まれない", () => {
    // work は元から書けるのでこの allow を必要とせず、開ければ registry のデータが
    // work の Bash 面を広げる経路になる。registry に入っていても work には効かない。
    expect(spawnAllowedTools("work", ["npm test"], NO_WEB)).toEqual(["mcp__tidepool"]);
    expect(spawnAllowedTools("question", ["npm test"], NO_WEB)).toEqual(["mcp__tidepool"]);
  });

  // 面に出しただけの WebSearch は承認待ちで拒まれる
  it("検索が使える session では、どの task type でも WebSearch を allow する(ADR 0559)", () => {
    expect(spawnAllowedTools("work", [], { search: true })).toEqual(["mcp__tidepool", "WebSearch"]);
    expect(spawnAllowedTools("review", ["npm test"], { search: true })).toEqual(["mcp__tidepool", "WebSearch", "Bash(npm test*)"]);
  });

  // hook が動かない時の歯止めなので、WebFetch を丸ごとは開けない
  it("取得できる session では、どの task type でも WebFetch を列挙したドメインごとに allow する(ADR 0559 決定3)", () => {
    const web = { search: true, fetch: ["docs.example.com", "*.example.org"] };
    const fetches = ["WebFetch(domain:docs.example.com)", "WebFetch(domain:*.example.org)"];
    expect(spawnAllowedTools("work", [], web)).toEqual(["mcp__tidepool", "WebSearch", ...fetches]);
    expect(spawnAllowedTools("review", ["npm test"], web)).toEqual(["mcp__tidepool", "WebSearch", ...fetches, "Bash(npm test*)"]);
  });

  it("任意のサイトを取得できる session では、どの task type でも WebFetch を行き先を絞らずに allow する(ADR 0559 決定3)", () => {
    const web = { search: true, fetch: "any" } as const;
    expect(spawnAllowedTools("work", [], web)).toEqual(["mcp__tidepool", "WebSearch", "WebFetch"]);
    expect(spawnAllowedTools("review", ["npm test"], web)).toEqual(["mcp__tidepool", "WebSearch", "WebFetch", "Bash(npm test*)"]);
  });
});
