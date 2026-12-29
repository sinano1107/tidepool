import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { BOARD_ACTOR_ID } from "./actor-id.js";
import type { BoardRevision } from "./board-revision.js";
import type { Clock } from "./clock.js";
import { type Db, openDb } from "./db.js";
import { appendEvent } from "./events.js";
import type { TidepoolServer } from "./server.js";
import { resolveWorkspacesBaseDir, type WorkspacesBaseDirSource, workspacesBaseDirSource } from "./workspace.js";

/** 盤面の家の中に導く置き場(ADR 0436 決定1)。並びはここだけが持ち、ほかは名前で読む。 */
export interface BoardHomePlaces {
  home: string;
  dbPath: string;
  /** worker logs —— transcript、`/usage` の settings、task ごとの MCP / sandbox の設定。 */
  logDir: string;
  codexHome: string;
  /** ADR 0512 決定1: Codex の spawn ごとの `HOME`(解錠の列の写しの置き場)を作る dir。`codexHome` の下には置かない —— その root は
   *  `auth.json` を持ち、`CODEX_HOME/skills` は skill の root。`/tmp` にも置かない —— Linux では `:slash_tmp` の deny の下で read の行が効かない。 */
  codexHomesDir: string;
  /** 人間面の token file(ハッシュだけ、ADR 0036)。 */
  apiTokenFile: string;
  /** registry clone の固定のパス。dir が無い家は registry を持たない盤面(ADR 0140)。 */
  registryDir: string;
  /** 盤面の版の keep repo(ADR 0476 決定3)—— origin の main から辿れない版を `refs/keep-around/<sha>` で留める。 */
  revisionKeepRepo: string;
  /** VM の中の host relay の設定(ADR 0327 決定2)。在れば盤面が relay を子として起こす。 */
  hostRelayConfig: string;
  /** host relay の共有 secret(平文、mode 600)—— Mac の relay と VM の中の relay が同じものを照合する。 */
  hostRelaySecretFile: string;
  /** 代理 MCP の上流(ADR 0327 決定4): 1行に1つ、`名前: URL`。registry は盤面を跨ぐので、盤面ごとに違う URL はここに置く。 */
  proxiedMcpFile: string;
  /** 代理 MCP の上流の資格情報(平文、mode 600): 1行に1つ、`名前: token`。 */
  proxiedMcpTokensFile: string;
}

export interface BoardPlaces extends BoardHomePlaces {
  /** workspaces の基点は家の外に残る(ADR 0082)。 */
  workspacesDir: string;
  workspacesDirSource: WorkspacesBaseDirSource;
}

function boardHomePlaces(home: string): BoardHomePlaces {
  const at = resolve(home);
  return {
    home: at,
    dbPath: join(at, "board.sqlite"),
    logDir: join(at, "worker-logs"),
    codexHome: join(at, "codex"),
    codexHomesDir: join(at, "codex-homes"),
    apiTokenFile: join(at, "api-token"),
    registryDir: join(at, "registry"),
    revisionKeepRepo: join(at, "revision-keep.git"),
    hostRelayConfig: join(at, "host-relay.yaml"),
    hostRelaySecretFile: join(at, "host-relay-secret"),
    proxiedMcpFile: join(at, "proxied-mcp.yaml"),
    proxiedMcpTokensFile: join(at, "proxied-mcp-tokens.yaml"),
  };
}

/** 盤面・`npm run token`・registry の初期化が同じ家を解決する1つの口(ADR 0436 決定1・5)。 */
export function resolveBoardPlaces(env: NodeJS.ProcessEnv): BoardPlaces {
  // 空の値は cwd に解決される —— 起動した場所で別の家を開かないよう、既定にも cwd にも倒さず拒む
  if (env.TIDEPOOL_HOME === "") {
    throw new BoardHomeMissingError("", "TIDEPOOL_HOME is empty — unset it to use the default board home, or set it to the board home's path");
  }
  return {
    ...boardHomePlaces(env.TIDEPOOL_HOME ?? join(homedir(), ".tidepool", "board")),
    workspacesDir: resolveWorkspacesBaseDir(env.TIDEPOOL_WORKSPACES_DIR),
    workspacesDirSource: workspacesBaseDirSource(env.TIDEPOOL_WORKSPACES_DIR),
  };
}

const identifierFile = (home: string) => join(home, "home-id");

/** ADR 0436 決定5: 家が無いか識別子が読めない(または家を指す env が空)。盤面は家を自分で作らず起動を拒む。文は1行で、直し方を言う。 */
export class BoardHomeMissingError extends Error {
  constructor(
    public readonly home: string,
    message: string,
  ) {
    super(message);
    this.name = "BoardHomeMissingError";
  }
}

/** 家があり識別子が読めることを確かめ、識別子を返す。無ければ `BoardHomeMissingError` —— 盤面・`npm run token`・registry の初期化・
 *  印のコマンドが、家を作らずに拒む1つの口。 */
export function requireBoardHome(home: string): string {
  const at = resolve(home);
  let identifier: string;
  try {
    identifier = readFileSync(identifierFile(at), "utf8").trim();
  } catch (err) {
    const cause = err instanceof Error ? err.message : String(err);
    throw new BoardHomeMissingError(at, `no board home at ${at} (${cause}) — create it with \`npm run create-home\` before starting the board`);
  }
  // 作るコマンドが識別子を書き切る前に落ちた家 —— 作り直しは識別子の file を消してから
  if (!identifier) {
    throw new BoardHomeMissingError(at, `the board home at ${at} has an empty identifier file — delete ${identifierFile(at)} and rerun \`npm run create-home\``);
  }
  return identifier;
}

/** 家を作るコマンドの本体(ADR 0436 決定5)。識別子を持つ家は作り直さず、その識別子を返す。 */
export function createBoardHome(home: string): { identifier: string; created: boolean } {
  const at = resolve(home);
  mkdirSync(at, { recursive: true, mode: 0o700 });
  try {
    // flag "wx": 既にある識別子は上書きしない
    const identifier = randomUUID();
    writeFileSync(identifierFile(at), `${identifier}\n`, { flag: "wx", mode: 0o600 });
    return { identifier, created: true };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    return { identifier: requireBoardHome(at), created: false };
  }
}

/** ADR 0436 決定2: 家の lock が取れない —— 別の盤面がこの家を使っている。待たずに起動を拒む。 */
export class BoardHomeLockedError extends Error {
  constructor(public readonly home: string) {
    super(`another board is using the board home at ${home} — stop that board, or start this one on a different home (TIDEPOOL_HOME)`);
    this.name = "BoardHomeLockedError";
  }
}

/** 家の中の lock file を SQLite の排他 lock で持つ(ADR 0436 決定2)。process の死では OS が外す。返すのは外す手。 */
function takeHomeLock(home: string): () => void {
  // timeout 0: 待たない(better-sqlite3 の既定は 5 秒待つ)
  const lock = new Database(join(home, "lock"), { timeout: 0 });
  try {
    lock.pragma("locking_mode = EXCLUSIVE");
    lock.exec("BEGIN EXCLUSIVE");
  } catch (err) {
    lock.close();
    if (err instanceof Database.SqliteError && err.code === "SQLITE_BUSY") throw new BoardHomeLockedError(home);
    throw err;
  }
  return () => lock.close();
}

export interface OpenedBoardHome {
  places: BoardHomePlaces;
  /** 家の識別子 —— 名前の場所の所属の印に照らす(ADR 0436 決定3)。 */
  identifier: string;
  /** 盤面の唯一の接続。ADR 0436 の退けた形: `openDb` 自体は lock を掛けない —— db を排他で開くと、走っている盤面の db を
   *  外から読む運用(人間の `sqlite3`、テストの直接の接続)を塞ぐ。 */
  db: Db;
  /** 家の lock を外す。盤面の停止と起動の途中の失敗は `startBoardOnHome` が撃つ。 */
  release: () => void;
}

/** 家を開く1つの口(ADR 0436 決定2・5): 家と識別子を確かめ、最初の書き込み(`openDb` の DDL と seed)より前に lock を取る。 */
export function openBoardHome(home: string, dbOptions?: Parameters<typeof openDb>[1]): OpenedBoardHome {
  const places = boardHomePlaces(home);
  const identifier = requireBoardHome(places.home);
  const release = takeHomeLock(places.home);
  try {
    return { places, identifier, db: openDb(places.dbPath, dbOptions), release };
  } catch (err) {
    release();
    throw err;
  }
}

/** ADR 0476 決定1: 起動の最初に `board_started` へ書く盤面の版の読みと、その時刻。 */
export interface BoardStart {
  revision: () => BoardRevision;
  clock: Clock;
}

/** 盤面を家の上で起動する。起動が途中で失敗すれば db を閉じてから lock を外して投げ直し、盤面の停止(db を閉じる時点)の後にも外す。
 *  `boardStart` があれば `start` より前に盤面の版を書く —— この起動が書く行(合成の時点の行を含む)は直前の `board_started` から版を導く
 *  (ADR 0476 決定1)。版が読めなければ起動の途中の失敗と同じく拒む(決定4)。Absent → 書かない(checkout を読まないテスト盤面)。 */
export async function startBoardOnHome(opened: OpenedBoardHome, start: () => Promise<TidepoolServer>, boardStart?: BoardStart): Promise<TidepoolServer> {
  let server: TidepoolServer;
  try {
    if (boardStart) {
      const revision = boardStart.revision();
      appendEvent(opened.db, { taskId: null, actorId: BOARD_ACTOR_ID, origin: "board", at: boardStart.clock.now(), payload: { kind: "board_started", ...revision, node: process.version } });
    }
    server = await start();
  } catch (err) {
    // lock を外した瞬間に次の盤面が開けるので、この process の接続を先に閉じる
    try {
      opened.db.close();
    } finally {
      opened.release();
    }
    throw err;
  }
  return { ...server, stop: () => server.stop().finally(opened.release) };
}
