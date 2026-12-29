import { constants } from "node:buffer";
import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, createWriteStream, openSync, readFileSync, rmSync, statSync, type WriteStream, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { currentIngestLimit, type RecordFile } from "./allotments.js";
import type { PromptPart } from "./board-prose.js";
import { FAILURE_FAMILY, type FailureFamily } from "./failure-family.js";
import type { ContainedProcess } from "./process-container.js";
import type { Harness } from "./registry.js";
import { settleFailure } from "./unattended-failure.js";

/** 盤面の記録の器(worker transcript を置く dir)への書き込みが fs の例外で落ちた(ADR 0266 決定3)。
 *  どの task の・どの path への書き込みが・どの例外で落ちたかを運ぶ —— 原因の所在は断言しない。 */
export class RecordContainerError extends Error {
  static readonly [FAILURE_FAMILY]: FailureFamily = "recordContainer";
  constructor(
    readonly taskId: string,
    readonly path: string,
    readonly reason: string,
  ) {
    super(`the board's record container could not be written for task ${taskId} at ${path}: ${reason}`);
  }
}

/** 器への書き込みを1つ撃ち、fs の例外を `RecordContainerError` に包む。event に残る path は盤面の cwd に依らない絶対 path
 *  (既定の器は相対の `worker-logs`)。 */
function writeRecord<T>(taskId: string, path: string, write: () => T): T {
  try {
    return write();
  } catch (err) {
    throw new RecordContainerError(taskId, resolve(path), err instanceof Error ? err.message : String(err));
  }
}

/** 記録の器の停止の解放の門(ADR 0266 決定3): 同じ dir へ一時ファイルを書いて消す。先行の検査は無く、書けるかは書いてみて知る。
 *  書けなければ fs の例外をそのまま投げる。 */
export function probeRecordContainer(dir: string): void {
  const probe = join(dir, `.write-check-${randomUUID()}`);
  writeFileSync(probe, "");
  rmSync(probe);
}

/** 走ってから書けなくなった transcript の観測(ADR 0149 決定4)。 */
export interface TranscriptFailure {
  sessionId: number;
  taskId: string;
  workerSpawnedEventId: number;
  error_code: string | null;
  message: string;
  file: "stream" | "stderr";
  /** 書けなくなったファイルの絶対 path —— 記録の器の停止の question が名指す。 */
  path: string;
}

/** ADR 0326 決定4: keep owned text and task text distinct, with their actual prompt placement. */
export interface PromptRecord {
  harness: Harness;
  board: PromptPart[];
  /** ADR 0448 決定6: the workspace-owned section sent after the board text in the Codex user turn, with its heading and whitespace. */
  workspaceInstructions?: string;
  task: string;
  placement: { board: "system" } | { board: "user"; separator: string };
}

/** Workers and the CLI conformance probes construct the same input. */
export function workerPromptRecord(harness: Harness, board: PromptPart[], task: string, workspaceInstructions?: string): PromptRecord {
  return harness === "codex"
    ? { harness, board, task, ...(workspaceInstructions !== undefined && { workspaceInstructions }), placement: { board: "user", separator: "\n\n--- Task ---\n\n" } }
    : { harness, board, task, placement: { board: "system" } };
}

/** Reconstruct exactly what the CLI receives, including the recorded separator. */
export function promptInput(prompt: PromptRecord): { system: string; user: string } {
  const board = prompt.board.map((part) => part.text).join("");
  return prompt.placement.board === "system"
    ? { system: board, user: prompt.task }
    : { system: "", user: board + (prompt.workspaceInstructions ?? "") + prompt.placement.separator + prompt.task };
}

/** 記録の file(transcript・stderr・台帳)の中身。読み手は全部ここを通る。無い file は null、他の fs の例外は投げる。1つの文字列に読めない大きさの
 *  file は中身を読まず、上限で切れた記録と同じ形(切れた印だけ)で返す(ADR 0477 決定3)—— 空きの大きいディスクの上限はこの大きさを越えうる。
 *  全部を見ていない読み手が「起きなかった」と言わず、読みの例外が session を閉じる手を落とさない。 */
export function readRecordFile(path: string): string | null {
  try {
    if (statSync(path).size > constants.MAX_STRING_LENGTH) return `${CUT_MARK}\n`;
    return readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

const readLines = (path: string): string[] | null => readRecordFile(path)?.split("\n") ?? null;

/** 開いた session の transcript。`stream` の path は fd から作った stream が持たないので別に運ぶ。`limit` はこの session の記録の file
 *  1つずつの上限(byte、ADR 0477 決定3・5)で、開いた時の空きから導く。 */
export interface Transcript {
  streamPath: string;
  stream: WriteStream;
  stderr: WriteStream;
  limit: number;
}

/** 記録の file が上限で切れた印(ADR 0477 決定3)—— 盤面が末尾に足す1行で、ここから後は記録に無い。transcript にも台帳にも同じ行を書く:
 *  どちらの読み手も知らない行を「読めた」に数えない。 */
const CUT_MARK = JSON.stringify({ type: "tidepool_record_cut", message: "The board stopped recording here: this session reached the limit on what the board records from it." });

export const isCutMark = (line: string): boolean => line === CUT_MARK;

/** 上限で切れた記録か —— 切れていれば、無いことは「起きなかった」を意味しない。 */
export const wasCut = (lines: readonly string[]): boolean => lines.some(isCutMark);

/** session の出力を transcript へ流し、記録の file を1つずつ `transcript.limit` で縛る(ADR 0477 決定3)。上限に届いた file は書き込みを止めて
 *  印を足し、`onLimit` で当たりを知らせる。台帳を書くのは hook で、止めるのも hook(同じ上限を渡してある)—— 盤面は大きさを観測して印を足す。
 *  返すのはその観測で、子の出力のたびにも撃つ。 */
export function recordSession(
  child: Pick<ContainedProcess, "stdout" | "stderr">,
  { stream, stderr, limit }: Transcript,
  ledgers: Partial<Record<RecordFile, string>>,
  onLimit: (file: RecordFile) => void,
): () => void {
  pipeUpTo(limit, child.stdout, stream, () => onLimit("transcript"));
  pipeUpTo(limit, child.stderr, stderr, () => onLimit("stderr"));
  const watched = new Map(Object.entries(ledgers) as [RecordFile, string][]);
  const checkLedgers = () => {
    for (const [file, path] of watched) {
      if ((statSync(path, { throwIfNoEntry: false })?.size ?? 0) < limit) continue;
      watched.delete(file);
      onLimit(file);
      try {
        appendFileSync(path, `${CUT_MARK}\n`);
      } catch (err) {
        // 印が書けなくても session は回収済み —— stream の listener から投げて盤面を落とさない
        settleFailure("ledgerCutMark", err, { log: () => console.error(`[transcript] could not mark ${path} as cut:`, err) });
      }
    }
  };
  child.stdout.on("data", checkLedgers);
  return checkLedgers;
}

/** `limit` に届くまで pipe する。届いた chunk までは書かれる —— pipe の listener が先に chunk を受け取る。届いた後も `source` は流し続ける:
 *  ほかの読み手と子の close が待っている。 */
function pipeUpTo(limit: number, source: NodeJS.ReadableStream, out: WriteStream, onReached: () => void): void {
  source.pipe(out);
  let size = 0;
  const count = (chunk: Buffer | string) => {
    size += Buffer.byteLength(chunk);
    if (size < limit) return;
    source.off("data", count);
    source.unpipe(out);
    out.end(`\n${CUT_MARK}\n`);
    source.resume();
    onReached();
  };
  source.on("data", count);
}

/** worker session ごとの transcript(GLOSSARY.md「Transcript」—— stream・stderr・prompt の3本で
 *  1単位、ADR 0313 決定1)を開く盤面側の器(ADR 0149 決定5)。容器(`ProcessContainers`)と同じ立て付けで、
 *  `WorkerSessions` は開いた stream と stderr へ pipe するだけである —— prompt は open が書き切って閉じる。記録の器への書き込み(この open・解放の検査)と
 *  その失敗方針はこの module 1箇所に住む —— 書けなければ `RecordContainerError`、走ってからなら `onFailed`。順序は
 *  データ依存で固定される —— open は `worker_spawned` の event id を要り、spawn は
 *  open が返した2本へ pipe する。
 *  dir は作らない —— 無ければ過去の transcript が失われた事実ごと表に出す(決定2)。 */
export class TranscriptStore {
  /** 走ってから書けなくなった観測の盤面側の一撃。盤面(`startServer`)が差し込む。 */
  onFailed: (failure: TranscriptFailure) => void = () => {};

  /** 盤面の記録の器(ADR 0266 決定3)—— 記録の器の停止の解放の門もこの dir を検査する。 */
  constructor(readonly dir: string) {}

  /** `worker_spawned` の後・spawn の前に同期で開く。開けなければ `RecordContainerError` が呼び手へ返り、
   *  盤面全体の停止になる(ADR 0266 決定4 / ADR 0149 追記1)。ファイル名は event id でセッションごとに一意
   *  (issue #379 / ADR 0083 追記2)。prompt は spawn の前にここで書き切って閉じるので、走ってから書けなくなる経路を持たない。 */
  open(
    taskId: string,
    sessionId: number,
    workerSpawnedEventId: number,
    prompt: PromptRecord,
  ): Transcript {
    const base = this.base(taskId, workerSpawnedEventId);
    const streamPath = `${base}.stream.jsonl`;
    const streamFd = writeRecord(taskId, streamPath, () => openSync(streamPath, "w"));
    let limit: number;
    const promptPath = `${base}.prompt.json`;
    const stderrPath = `${base}.stderr.log`;
    let stderrFd: number;
    try {
      // prompt は書き切って閉じるので、stderr より先に置けば落ちたとき閉じる fd は stream の1本だけ
      const promptJson = JSON.stringify(prompt);
      writeRecord(taskId, promptPath, () => writeFileSync(promptPath, promptJson));
      limit = writeRecord(taskId, streamPath, () => currentIngestLimit("transcript", this.dir));
      stderrFd = writeRecord(taskId, stderrPath, () => openSync(stderrPath, "w"));
    } catch (err) {
      closeSync(streamFd);
      throw err;
    }
    let reported = false;
    const watch = (file: TranscriptFailure["file"], path: string, out: WriteStream) =>
      out.on("error", (err: NodeJS.ErrnoException) =>
        settleFailure("transcriptLost", err, {
          reportOnce: () => {
            if (reported) return;
            this.onFailed({ taskId, sessionId, workerSpawnedEventId, error_code: err.code ?? null, message: err.message, file, path: resolve(path) });
            // ADR 0342 決定5・6: 印は一撃が返った後。盤面のバグで rollback した書き込みは落ちた後始末の question が持つ(受理が書き直す)ので、
            // 次の fd の error は2行目を書かない
            reported = true;
          },
        }));
    return {
      streamPath,
      stream: watch("stream", streamPath, createWriteStream("", { fd: streamFd })),
      stderr: watch("stderr", stderrPath, createWriteStream("", { fd: stderrFd })),
      limit,
    };
  }

  /** `open` が書いた spawn の prompt(ADR 0314 決定1)。無い・parse できない記録(記録の dir が後から失われた・書き込みの途中で
   *  落ちた)は null —— 読み手は欄を空にして進む(決定2)。他の fs の例外は投げる。 */
  readPrompt(taskId: string, workerSpawnedEventId: number): PromptRecord | null {
    try {
      return JSON.parse(readFileSync(`${this.base(taskId, workerSpawnedEventId)}.prompt.json`, "utf8")) as PromptRecord;
    } catch (err) {
      if (err instanceof SyntaxError || (err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }

  /** `open` が開いた stream の行(ADR 0325 決定5)—— 走行中なら書かれたところまで。無い記録は null、他の fs の例外は投げる。 */
  readStream(taskId: string, workerSpawnedEventId: number): string[] | null {
    return readLines(`${this.base(taskId, workerSpawnedEventId)}.stream.jsonl`);
  }

  /** Codex の session の Hook の台帳(ADR 0469 決定2)。transcript の隣に同じ鍵で置く —— 投影の読み手は記録の dir だけで揃い、記録の dir は
   *  worker の sandbox から見えない。Transcript の1単位には入らず、open は作らない(書くのは hook)。hook は worker の cwd で走るので絶対 path。 */
  hookLedgerPath(taskId: string, workerSpawnedEventId: number): string {
    return resolve(`${this.base(taskId, workerSpawnedEventId)}.hooks.jsonl`);
  }

  /** Hook の台帳の行。hook が1度も発火しなかった session には無いので null、他の fs の例外は投げる。 */
  readHookLedger(taskId: string, workerSpawnedEventId: number): string[] | null {
    return readLines(this.hookLedgerPath(taskId, workerSpawnedEventId));
  }

  /** 1 session の transcript の3本が共有する path の頭(issue #379 / ADR 0083 追記2)。 */
  private base(taskId: string, workerSpawnedEventId: number): string {
    return join(this.dir, `${taskId}.${workerSpawnedEventId}`);
  }
}
