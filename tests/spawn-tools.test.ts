import { describe, expect, it } from "vitest";
import { spawnTools } from "../src/claude-worker.js";

const NO_WEB = { search: false };

/** ADR 0039(issue #145): worker のツール面は `--tools` による**既定拒否の
 *  allowlist** である。ADR 0038 の「床 = 残余の既定」はファイル操作でない
 *  in-process ツールには届いておらず(`acceptEdits` + 本番フラグ一式で
 *  `CronCreate` が承認要求なしに実行された — 測定2)、その層は列挙 deny では
 *  なく向きを反転させた allowlist で閉じる。
 *
 *  `spawnAllowedTools` / `reviewToolDenials` と同じ「組み立ては純関数、配線は
 *  session() 側」の分離。**期待値はこのファイル側の独立した literal** で書く —
 *  実装を import して組み立て直すとコードが計算する通りに期待値も計算する
 *  トートロジーになる(tests/review-tool-denials.test.ts の線)。review の11本も
 *  「work から3本引いた」ではなく手で全量を綴る。 */
describe("spawnTools", () => {
  it("work は14本 — 検索ツールとバックグラウンドのタスクを止める口まで含む(ADR 0039 決定1)", () => {
    // `Glob` / `Grep` は 2.1.220 の既定の面には出ていない(測定7)。work セッションに
    // 本物の検索ツールを与えられるのは、この allowlist を書くからである。
    // `Task`(Agent)は boardDoctrine(board-prose.ts)が意図的に開いている既決事項(ADR 0010 追記)、
    // `TaskStop` はバックグラウンドのタスクを止める口(出力は `Read` で読む — ADR 0039 追記、#1269)。
    expect(spawnTools("work", false, NO_WEB)).toEqual([
      "Bash",
      "Read",
      "Write",
      "Edit",
      "NotebookEdit",
      "Glob",
      "Grep",
      "Skill",
      "Task",
      "TaskCreate",
      "TaskGet",
      "TaskList",
      "TaskUpdate",
      "TaskStop",
    ]);
  });

  it("review は11本 — 編集系3本が面から消える(深層防御・ADR 0039 決定2)", () => {
    // 床そのものは permission 層(`--permission-mode manual` + `autoAllowBashIfSandboxed:
    // false`)に残る。ここが2層目である理由は冗長性ではなく性質の違い: deny 層は
    // **黙って**効かなくなりうる(ADR 0037 追記)のに対し、`--tools` による除去は
    // init イベントの `tools` 配列を読めば**観測できる**。
    expect(spawnTools("review", false, NO_WEB)).toEqual([
      "Bash",
      "Read",
      "Glob",
      "Grep",
      "Skill",
      "Task",
      "TaskCreate",
      "TaskGet",
      "TaskList",
      "TaskUpdate",
      "TaskStop",
    ]);
  });

  // ADR 0185: 空の skill 許可リストには `--disable-slash-commands` が付き、CLI はその
  // フラグで面から `Skill` を外す。宣言を実際の面に合わせるので、ここでも外れる。
  it("skill 許可リストが空の agent の work は13本 — Skill だけが面から外れる(ADR 0185)", () => {
    expect(spawnTools("work", true, NO_WEB)).toEqual([
      "Bash",
      "Read",
      "Write",
      "Edit",
      "NotebookEdit",
      "Glob",
      "Grep",
      "Task",
      "TaskCreate",
      "TaskGet",
      "TaskList",
      "TaskUpdate",
      "TaskStop",
    ]);
  });

  it("skill 許可リストが空の agent の review は10本 — 編集系3本に加えて Skill も外れる(ADR 0185)", () => {
    expect(spawnTools("review", true, NO_WEB)).toEqual([
      "Bash",
      "Read",
      "Glob",
      "Grep",
      "Task",
      "TaskCreate",
      "TaskGet",
      "TaskList",
      "TaskUpdate",
      "TaskStop",
    ]);
  });

  it.each(["memory_repair", "routing_repair"] as const)("%s は review と同じ面 —— read-only 保証を運ぶ type(ADR 0272 決定3 / ADR 0279 決定4)", (type) => {
    for (const slashCommandsDisabled of [false, true]) {
      expect(spawnTools(type, slashCommandsDisabled, NO_WEB)).toEqual(spawnTools("review", slashCommandsDisabled, NO_WEB));
    }
  });

  it("read-only を運ばない type は work と同じ面 — read-only は task type の性質(ADR 0013)", () => {
    expect(spawnTools("question", false, NO_WEB)).toEqual(spawnTools("work", false, NO_WEB));
  });

  // ADR 0559: どの type でも規則の出力だけを読む
  it.each((["work", "review", "interview"] as const).flatMap((taskType) => [
    [taskType, { search: true }, ["WebSearch"]],
    [taskType, { search: true, fetch: ["docs.example.com"] }, ["WebFetch", "WebSearch"]],
    [taskType, { search: true, fetch: "any" }, ["WebFetch", "WebSearch"]],
  ] as const))("%s の面には、web の道具が %j の session で %j だけが加わる", (taskType, web, expected) => {
    const added = spawnTools(taskType, false, web).filter((tool) => !spawnTools(taskType, false, NO_WEB).includes(tool));
    expect(added).toEqual(expected);
  });

  it("落としたものは面に現れない: 人間のアカウント名義や人間の注意を直接触るツール", () => {
    // `RemoteTrigger` は claude.ai の API に**人間のアカウント名義の OAuth token を
    // プロセス内で自動付与**して routine を作る。`PushNotification` は Quiet hours と
    // Digest を素通りする。`EnterWorktree` はセッションの cwd を branch discipline の
    // 外へ移す。`CronCreate` は測定2 でそのまま実行できてしまったものである。
    for (const taskType of ["work", "review"] as const) {
      const tools = spawnTools(taskType, false, NO_WEB);
      expect(tools).not.toContain("RemoteTrigger");
      expect(tools).not.toContain("PushNotification");
      expect(tools).not.toContain("CronCreate");
      expect(tools).not.toContain("EnterWorktree");
      expect(tools).not.toContain("DesignSync");
      expect(tools).not.toContain("Monitor");
      expect(tools).not.toContain("ToolSearch");
      // 存在しない名前は警告なく不活性になる(測定8)ので、綴りの取り違えは
      // 面を1本削るだけで済んでしまう。`AskUserQuestion` は headless の面に
      // そもそも現れない(測定1)ので、挙げれば黙って不活性な1行になる。
      expect(tools).not.toContain("AskUserQuestion");
    }
  });
});
