import { constants } from "node:buffer";
import { once } from "node:events";
import { appendFileSync, chmodSync, readFileSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { claudeLedgerPath, claudeSubagents } from "../src/subagent-ledger.js";
import { type PromptRecord, recordSession, type TranscriptFailure, TranscriptStore, wasCut } from "../src/transcript-store.js";
import { tempDir } from "./temp-dir.js";

// 盤面の側のディスクの空きを決める口 —— 既定は素通し
const fsHook = vi.hoisted(() => ({ free: undefined as number | undefined }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const statfsSync = ((path: string, options?: object) => (fsHook.free === undefined ? fs.statfsSync(path, options) : { bavail: fsHook.free, bsize: 1 })) as typeof fs.statfsSync;
  return { ...fs, default: { ...fs, statfsSync }, statfsSync };
});

afterEach(() => {
  fsHook.free = undefined;
});

const PROMPT: PromptRecord = { harness: "claude-code", board: [{ part: "authority", text: "\n\n## Authority\n\nBe careful.", source: "reviewer" }], task: "go", placement: { board: "system" } };

it("readPrompt は open が書いた prompt をそのまま返し、無い・parse できない記録は null(ADR 0314 決定2)", async () => {
  const store = new TranscriptStore(await tempDir("tidepool-transcripts-"));
  const { stream, stderr } = store.open("t-1", 0, 7, PROMPT);
  stream.destroy();
  stderr.destroy();
  writeFileSync(join(store.dir, "t-1.8.prompt.json"), '{"harness":"claude-code","system":[{"part":"defin');

  expect([store.readPrompt("t-1", 7), store.readPrompt("t-1", 8), store.readPrompt("t-1", 9)]).toEqual([PROMPT, null, null]);
});

it("Hook の台帳は transcript の隣の絶対 path —— hook は worker の cwd(checkout)で走るので、相対の記録の dir でも checkout に落ちない(ADR 0469 決定2)", () => {
  expect(new TranscriptStore("worker-logs").hookLedgerPath("t-1", 7)).toBe(join(process.cwd(), "worker-logs", "t-1.7.hooks.jsonl"));
});

/** 記録の file の上限を 1 MiB にする空き。 */
const FREE_FOR_ONE_MIB = 200 * 1024 ** 2;
const MIB = 1024 ** 2;

/** 上限が 1 MiB の器で session の記録を始める。当たりは resource を順に、盤面の帳簿の代わりに受ける。 */
async function recording() {
  fsHook.free = FREE_FOR_ONE_MIB;
  const store = new TranscriptStore(await tempDir("tidepool-transcripts-"));
  const transcript = store.open("t-1", 0, 7, PROMPT);
  const child = { stdout: new PassThrough(), stderr: new PassThrough() };
  const hits: string[] = [];
  const ledger = join(store.dir, "t-1.0.subagents.jsonl");
  const checkLedgers = recordSession(child, transcript, { subagent_ledger: ledger }, (resource) => void hits.push(resource));
  const read = (name: string) => readFileSync(join(store.dir, `t-1.7.${name}`), "utf8");
  return { store, transcript, child, hits, ledger, checkLedgers, read };
}

it("上限に届いた transcript は書き込みが止まり、末尾の行が切れた印になる —— 子の出力は読み手へ流れ続ける(ADR 0477 決定3)", async () => {
  const { store, transcript, child, hits, read } = await recording();
  const seen: string[] = [];
  child.stdout.on("data", (chunk) => seen.push(String(chunk)));

  child.stdout.write("first\n");
  child.stdout.write(`${"x".repeat(MIB)}\n`);
  await once(transcript.stream, "close");
  child.stdout.end("after the cut\n");
  await vi.waitFor(() => expect(seen.join("")).toContain("after the cut"));

  expect(hits).toEqual(["transcript"]);
  expect(read("stream.jsonl")).not.toContain("after the cut");
  expect(wasCut(store.readStream("t-1", 7)!)).toBe(true);
  expect(read("stream.jsonl").trimEnd().split("\n").at(-1)).toContain("tidepool_record_cut");
  transcript.stderr.destroy();
});

it("上限に届かない transcript は印を持たず、stderr は同じ上限で別に縛られる", async () => {
  const { store, transcript, child, hits, read } = await recording();

  child.stdout.end("whole\n");
  child.stderr.write("e".repeat(MIB));
  await Promise.all([once(transcript.stream, "close"), once(transcript.stderr, "close")]);

  expect(hits).toEqual(["stderr"]);
  expect(store.readStream("t-1", 7)).toEqual(["whole", ""]);
  expect(wasCut(read("stderr.log").split("\n"))).toBe(true);
});

it("上限に届いた台帳は観測で当たりになり、印は1度だけ足される —— まだ無い台帳と届いていない台帳は当たらない", async () => {
  const { transcript, child, hits, ledger, checkLedgers } = await recording();
  checkLedgers();
  writeFileSync(ledger, `${"x".repeat(MIB - 2)}\n`);
  checkLedgers();
  expect(hits).toEqual([]);

  appendFileSync(ledger, "\n");
  child.stdout.write("a line\n"); // 子の出力のたびにも観測する
  await vi.waitFor(() => expect(hits).toEqual(["subagent_ledger"]));
  checkLedgers();

  expect(readFileSync(ledger, "utf8").split("\n").filter((line) => line.includes("tidepool_record_cut"))).toHaveLength(1);
  transcript.stream.destroy();
  transcript.stderr.destroy();
});

it("切れた印を台帳に足せなくても観測は投げず、当たりは1度だけ知らせ、落ちたことを log に残す", async () => {
  const { transcript, hits, ledger, checkLedgers } = await recording();
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => logged.mockRestore());
  writeFileSync(ledger, "x".repeat(MIB));
  chmodSync(ledger, 0o444);

  checkLedgers();
  checkLedgers();

  expect(hits).toEqual(["subagent_ledger"]);
  expect(logged.mock.calls).toEqual([[`[transcript] could not mark ${ledger} as cut:`, expect.objectContaining({ code: "EACCES" })]]);
  transcript.stream.destroy();
  transcript.stderr.destroy();
});

it("走ってから書けなくなった transcript は盤面の一撃へ1度だけ渡り、一撃が投げた失敗は知らせたことに数えない(ADR 0149 決定4 / ADR 0342 決定5・6)", async () => {
  const store = new TranscriptStore(await tempDir("tidepool-transcripts-"));
  const failures: TranscriptFailure[] = [];
  store.onFailed = (failure) => {
    failures.push(failure);
    if (failures.length === 1) throw new Error("the record rolled back");
  };
  const { stream, stderr } = store.open("t-1", 3, 7, PROMPT);
  const enospc = () => Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
  const observed = (file: TranscriptFailure["file"], name: string) => ({
    taskId: "t-1", sessionId: 3, workerSpawnedEventId: 7, error_code: "ENOSPC", message: "ENOSPC: no space left on device, write", file, path: join(store.dir, name),
  });

  expect(() => stream.emit("error", enospc())).toThrow("the record rolled back");
  stderr.emit("error", enospc());
  stream.emit("error", enospc());

  expect(failures).toEqual([observed("stream", "t-1.7.stream.jsonl"), observed("stderr", "t-1.7.stderr.log")]);
  stream.destroy();
  stderr.destroy();
});

it("1つの文字列に読めない大きさの記録は、どの読み口でも上限で切れた記録に読まれ、投げない(ADR 0477 決定3)", async () => {
  const store = new TranscriptStore(await tempDir("tidepool-transcripts-"));
  const tooLong = (path: string) => {
    writeFileSync(path, '{"type":"result"}\n');
    truncateSync(path, constants.MAX_STRING_LENGTH + 1); // sparse —— disk には書かない
  };
  tooLong(join(store.dir, "t-1.7.stream.jsonl"));
  tooLong(store.hookLedgerPath("t-1", 7));
  tooLong(claudeLedgerPath(store.dir, "t-1", 3));

  expect(wasCut(store.readStream("t-1", 7)!)).toBe(true);
  expect(wasCut(store.readHookLedger("t-1", 7)!)).toBe(true);
  expect(claudeSubagents(store.dir)("t-1", 3)).toEqual({ closed: expect.any(String) });
});
