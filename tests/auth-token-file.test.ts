import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import {
  bootstrapNotice,
  hashToken,
  openHumanCredential,
  readTokenHash,
  rotateToken,
} from "../src/auth.js";
import { createBoardHome, resolveBoardPlaces } from "../src/board-home.js";
import { openDb } from "../src/db.js";
import { startServer, type TidepoolServer } from "../src/server.js";
import { implicitTaskExecutionCandidates } from "../src/server-options.js";
import { TranscriptStore } from "../src/transcript-store.js";
import { FakeBoardSandboxes, FakeClock, FakeContainerRuntime, FakeWorkerArea, pinnedCliVersions, ScriptedWorker } from "./fakes.js";
import { tempDir } from "./temp-dir.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

let server: TidepoolServer | undefined;
afterEach(async () => {
  await server?.stop();
  server = undefined;
});

// #151: work プロファイルの worker は Read ツールで cwd 外の任意パスを読める。
// 平文はどこに置いても読まれるので、盤面側の複製は存在させない(ADR 0036)。
it("盤面はハッシュだけを保存し、平文はディスクに残さない(issue #153 / ADR 0036)", async () => {
  const dir = await tempDir("tidepool-token-");
  const tokenFile = join(dir, "api-token");
  const token = rotateToken(tokenFile);

  const stored = readTokenHash(tokenFile);
  expect(stored).toBe(hashToken(token));
  expect(stored).toMatch(/^[0-9a-f]{64}$/);
  // ファイルの中身に平文が現れないこと(ハッシュ以外は何も書かない)
  const { readFileSync } = await import("node:fs");
  expect(readFileSync(tokenFile, "utf8")).not.toContain(token);
  // ハッシュとはいえ、書くのは 600 — group/other に読ませる理由がない
  expect(statSync(tokenFile).mode & 0o077).toBe(0);
});

// 新規作成だけを測ると穴が残る: writeFileSync の mode は作成時にしか効かないので、
// ローテーション(既存ファイルへの上書き)は緩いモードを引き継ぎうる
it("ローテーションは既存ファイルのパーミッションも 600 に直す(issue #153)", async () => {
  const dir = await tempDir("tidepool-token-");
  const tokenFile = join(dir, "api-token");
  await writeFile(tokenFile, "stale\n", { mode: 0o644 });
  expect(statSync(tokenFile).mode & 0o077).not.toBe(0);

  rotateToken(tokenFile);
  expect(statSync(tokenFile).mode & 0o077).toBe(0);
});

// ADR 0436 決定1: `npm run token` は盤面と同じ家を解決する —— ローテーションしたのに盤面に効かない、を起こさない
const runToken = (home: string) =>
  spawnSync("npm", ["run", "-s", "token"], { cwd: ROOT, env: { ...process.env, TIDEPOOL_HOME: home }, encoding: "utf8" });

it("npm run token は TIDEPOOL_HOME の盤面の家にある、盤面が読むのと同じ token file をローテーションする", async () => {
  const home = join(await tempDir("tidepool-token-home-"), "board");
  createBoardHome(home);
  const { apiTokenFile } = resolveBoardPlaces({ TIDEPOOL_HOME: home });

  const result = runToken(home);

  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain(apiTokenFile);
  expect(readTokenHash(apiTokenFile)).toMatch(/^[0-9a-f]{64}$/);
});

it("npm run token は盤面の家が無ければ拒み、家を作らない", async () => {
  const home = join(await tempDir("tidepool-token-home-"), "board");

  const result = runToken(home);

  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain(`no board home at ${home}`);
  expect(existsSync(home)).toBe(false);
});

it("壊れた/欠けたハッシュファイルは undefined(issue #153)", async () => {
  const dir = await tempDir("tidepool-token-");
  expect(readTokenHash(join(dir, "does-not-exist"))).toBeUndefined();

  const empty = join(dir, "empty");
  await writeFile(empty, "");
  expect(readTokenHash(empty)).toBeUndefined();

  // hex 64 桁でないものを「ハッシュ」として受けると、timingSafeEqual が長さ
  // 不一致で投げて全リクエストが 500 になる
  const garbage = join(dir, "garbage");
  await writeFile(garbage, "not a hash\n");
  expect(readTokenHash(garbage)).toBeUndefined();
});

// ローテーションは管理MCP の設定も壊す(issue #153 のコメント): token を得る唯一の
// 手段がローテーションになったので、そのたびに `~/.claude.json` に保存された bearer
// ヘッダが無効になり `claude mcp add --header` の再実行が要る。初回のローテーションで
// 人間がそれを発見する前に、出力で知らせる。
it("ローテーションの出力は管理MCP の bearer 再設定を促す(issue #153)", () => {
  const rotated = bootstrapNotice({
    token: "TOKEN-XYZ",
    tokenFile: "/home/masaki/.tidepool/api-token",
    origins: ["http://127.0.0.1:4589", "https://raspberrypi.tailc0084f.ts.net:8443"],
    rotated: true,
  });

  expect(rotated).toContain("TOKEN-XYZ");
  // 書いた先を必ず印字する — HOME の違う実行(sudo 越し)で別ファイルに書いて
  // 「ローテーションしたのに通らない」になったとき、これが唯一の手がかりになる
  expect(rotated).toContain("/home/masaki/.tidepool/api-token");
  // 盤面が知る全オリジンぶんの bootstrap URL(cookie はオリジン単位)
  expect(rotated).toContain("http://127.0.0.1:4589/auth?token=TOKEN-XYZ");
  expect(rotated).toContain("https://raspberrypi.tailc0084f.ts.net:8443/auth?token=TOKEN-XYZ");
  expect(rotated).toContain("claude mcp add");
  // 平文は二度と読めない = 保管を促す
  expect(rotated.toLowerCase()).toContain("cannot be shown again");

  // 初回起動の表示には管理MCP の再設定は要らない(まだ何も設定されていない)
  const first = bootstrapNotice({
    token: "TOKEN-XYZ",
    tokenFile: "/home/masaki/.tidepool/api-token",
    origins: ["http://127.0.0.1:4589"],
    rotated: false,
  });
  expect(first).not.toContain("claude mcp add");
});

/** 盤面を1台、**本番と同じ配線**(main.ts が呼ぶ `openHumanCredential`)で起こす。
 *  ここでハッシュ源を手で組むと、production が通らない経路を測ることになる。 */
async function bootWithTokenFile(tokenFile: string): Promise<TidepoolServer> {
  const dir = await tempDir("tidepool-token-");
  const clock = new FakeClock();
  const { credential } = openHumanCredential({ tokenFile, origins: ["http://127.0.0.1:4589"] });
  const db = openDb(join(dir, "board.sqlite"));
  return startServer({
    db,
    taskExecutionCandidates: implicitTaskExecutionCandidates(db),
    port: 0,
    mcpPort: 0,
    clock,
    credential,
    worker: () => new ScriptedWorker(clock),
    containerRuntime: new FakeContainerRuntime(),
    workerArea: new FakeWorkerArea(),
    boardSandbox: new FakeBoardSandboxes().make,
    credentialFiles: {},
    transcripts: new TranscriptStore(dir),
    // 家を通らない盤面 —— 在らない置き場は復旧が読み飛ばす
    codexHomesDir: "/nonexistent/codex-homes",
    checkHarnessCliVersion: pinnedCliVersions,
  });
}

const board = (s: TidepoolServer, token: string) =>
  fetch(`http://127.0.0.1:${s.port}/api/tasks`, {
    headers: { authorization: `Bearer ${token}` },
  });

// `npm run token` は再表示ではなくローテーション(ADR 0036)。盤面を再起動せずに
// 効かなければ、ローテーション手順が「盤面を落として上げる」を含むことになる。
it("ローテーションは再起動なしに効き、古い token を失効させる(issue #153)", async () => {
  const dir = await tempDir("tidepool-token-");
  const tokenFile = join(dir, "api-token");
  const first = rotateToken(tokenFile);
  server = await bootWithTokenFile(tokenFile);

  expect((await board(server, first)).status).toBe(200);

  const second = rotateToken(tokenFile);
  expect((await board(server, second)).status).toBe(200);
  expect((await board(server, first)).status).toBe(401);
});

// 初回起動: ハッシュファイルが無ければその場で発行して表示する(以後、平文を
// 得る手段はローテーションだけ)
it("ハッシュファイルが無い盤面は起動時に発行して表示する(issue #153)", async () => {
  const dir = await tempDir("tidepool-token-");
  const tokenFile = join(dir, "api-token");
  const { messages } = openHumanCredential({ tokenFile, origins: ["http://127.0.0.1:4589"] });

  expect(messages.map((m) => m.level)).toEqual(["log"]);
  const issued = /\n  token: (\S+)\n/.exec(messages[0]?.text ?? "")?.[1];
  expect(issued).toBeTruthy();
  expect(readTokenHash(tokenFile)).toBe(hashToken(issued!));
});

// **壊れたハッシュでは発行し直さない。** 読めないだけかもしれないファイルを上書き
// すると、生きている端末の cookie を黙って捨てることになる
it("壊れたハッシュを持つ盤面は発行し直さず、認証が立たないことを知らせる(issue #153)", async () => {
  const dir = await tempDir("tidepool-token-");
  const tokenFile = join(dir, "api-token");
  await writeFile(tokenFile, "not a hash\n");

  const { credential, messages } = openHumanCredential({
    tokenFile,
    origins: ["http://127.0.0.1:4589"],
  });
  expect(messages.map((m) => m.level)).toEqual(["error"]);
  expect(credential.tokenHash()).toBeUndefined();
  // 上書きされていない
  const { readFileSync } = await import("node:fs");
  expect(readFileSync(tokenFile, "utf8")).toBe("not a hash\n");
});

// 発行に失敗しても**起動そのものは拒まない** — Pi で起動を拒むと ssh するしか
// なくなる(ADR 0036)。直したら `npm run token` で認証が立つ
it("ハッシュを書けない盤面も起動する(issue #153)", async () => {
  const dir = await tempDir("tidepool-token-");
  const blocker = join(dir, "not-a-dir");
  await writeFile(blocker, "");
  const { credential, messages } = openHumanCredential({
    tokenFile: join(blocker, "api-token"),
    origins: ["http://127.0.0.1:4589"],
  });
  expect(messages.map((m) => m.level)).toEqual(["error"]);
  expect(credential.tokenHash()).toBeUndefined();
});

// ADR 0036 の「人間面は fail-open」を composition root の実配線ごと確かめる
// (harness の合成 credential ではなく、壊れたハッシュファイルから起こした盤面)。
// 対になる pickup ゲート(#154)が worker を1枚も走らせないので、開いた面に敵は
// おらず、開いていること自体が人間の復旧経路になる。
it("使えるハッシュを持たない盤面は人間面を開ける(issue #154 / ADR 0036 の fail-open)", async () => {
  const dir = await tempDir("tidepool-token-");
  const tokenFile = join(dir, "api-token");
  await writeFile(tokenFile, "not a hash\n");
  server = await bootWithTokenFile(tokenFile);
  expect((await board(server, "anything")).status).toBe(200);
  const page = await fetch(`http://127.0.0.1:${server.port}/`);
  await page.text();
  expect(page.status).toBe(200);
});
