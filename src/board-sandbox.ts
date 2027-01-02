/** 盤面の sandbox(GLOSSARY.md「盤面の sandbox」、ADR 0556): session ごとの帳簿と、worker がその中でプログラムを起こす verb。ブラウザの verb は
 *  src/browser-verbs.ts、隔離そのものは `MakeBoardSandbox` の実装(src/board-sandbox-runtime.ts)が作る。 */

import { existsSync, mkdtempSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { Clock } from "./clock.js";
import type { Db } from "./db.js";
import { DomainError } from "./domain-error.js";
import type { AllowlistRefusals } from "./events.js";
import type { ProcessContainer, ProcessContainers } from "./process-container.js";
import { allowedDomainFault } from "./registry.js";
import { nextInText, packText, readPosition } from "./response-budget.js";
import { roleOfTask, roleOpensBoardSandbox } from "./role.js";
import { boardSandboxRange } from "./sandbox.js";
import { removeSessionDir, taskTempPrefix } from "./session-close.js";
import type { Task } from "./tasks.js";

const PROGRAM_VERBS = ["program_start", "program_output", "program_stop"] as const;
const BROWSER_VERBS = ["browser_open", "browser_read", "browser_act", "browser_screenshot"] as const;
export type ProgramVerb = (typeof PROGRAM_VERBS)[number];
export type BrowserVerb = (typeof BROWSER_VERBS)[number];
export type BoardSandboxVerb = ProgramVerb | BrowserVerb;
export const isProgramVerb = (name: unknown): name is ProgramVerb => (PROGRAM_VERBS as readonly unknown[]).includes(name);
export const isBrowserVerb = (name: unknown): name is BrowserVerb => (BROWSER_VERBS as readonly unknown[]).includes(name);
export const isBoardSandboxVerb = (name: unknown): name is BoardSandboxVerb => isProgramVerb(name) || isBrowserVerb(name);

/** task に開く盤面の sandbox の verb(ADR 0556 決定6): agent 定義の許可と、役が許すこと。面に出るのは、そのうち pickup の検査が使えると答えたもの
 *  (決定3)—— `worker_spawned` が記録し、MCP の登録と床、Harness の設定、stub の用意はどれもその1つの答えに従う。 */
export function boardSandboxVerbsOf(db: Db, task: Task, permitted: true | undefined): readonly BoardSandboxVerb[] {
  return permitted && roleOpensBoardSandbox(roleOfTask(db, task)) ? [...PROGRAM_VERBS, ...BROWSER_VERBS] : [];
}

/** プログラムの出力のうち、終わりから数えて残しておく文字数。 */
export const KEPT_OUTPUT_CHARS = 200_000;
/** 止めるとき、SIGTERM の後にプログラムの process が終わるのを待つ上限。 */
export const STOP_GRACE_MS = 5_000;

/** 呼び出しが帰属する session。`floor` は sandbox を作るときだけ読む。 */
export interface BoardSandboxSession {
  id: number;
  taskId: string;
  floor(): WorkerFloor;
}

/** 盤面の sandbox の材料になる、その session の worker の床(ADR 0556 決定2)。path は実体の綴り。 */
export interface WorkerFloor {
  taskType: Task["type"];
  /** 見せる checkout。プログラムの verb が面に出ない session(ADR 0556 決定6)には無い —— ブラウザは checkout を要らない。 */
  checkout?: string;
  readPaths: readonly string[];
  allowedDomains: readonly string[];
}

/** 作る盤面の sandbox の形。床からの導き方は `boardSandboxSpec` の1つだけ。 */
export interface BoardSandboxSpec {
  /** 起こす場所で、プログラムの cwd。見せる checkout から起こす —— 専用の一時領域から起こすと、checkout の `.gitconfig` などに書けてしまう(#5842 の
   *  実測)。checkout を見せないなら、専用の一時領域。 */
  cwd: string;
  /** この sandbox だけの一時領域。worker の task temp は見せない(ADR 0556 決定2)。 */
  temp: string;
  range: ReturnType<typeof boardSandboxRange>;
  allowedDomains: readonly string[];
}

/** 床 `floor` と専用の一時領域から決まる形(ADR 0556 決定2)。session のものと、閉じているかの検査のもの(src/board-sandbox-check.ts)が、同じこれで作る。 */
export const boardSandboxSpec = ({ taskType, checkout, readPaths, allowedDomains }: WorkerFloor, temp: string): BoardSandboxSpec => ({
  cwd: checkout ?? temp,
  temp,
  range: boardSandboxRange({ taskType, workspacePath: checkout, temp, lib64: existsSync("/lib64"), readPaths }),
  allowedDomains,
});

export type ProgramExit = { code: number | null; signal: string | null };
/** プログラムの出力の、`from` 文字目からの1切れ。`end` は今までの出力の長さ、`exit` は動いている間 null。 */
export interface ProgramOutput {
  text: string;
  from: number;
  end: number;
  exit: ProgramExit | null;
}

/** 終わりまで動かすコマンド1つ。`argv` は shell を通らない。 */
export interface BoardSandboxCommand {
  argv: readonly string[];
  env: Readonly<Record<string, string>>;
  limitMs: number;
  /** 受け取る出力の上限(文字)。 */
  maxOutput: number;
}
/** `cut` は、どちらの上限に届いて殺したか。 */
export interface CommandResult {
  stdout: string;
  /** 末尾だけ。 */
  stderr: string;
  exit: ProgramExit;
  cut?: "time" | "output";
}

/** 作った盤面の sandbox の口。プログラムの番号は呼び手が決める。 */
export interface BoardSandbox {
  /** 中でプログラムを起こせるようになった。起きる前に終われば、解決しないまま `ended` が言う。 */
  readonly ready: Promise<void>;
  /** sandbox が終わった理由。消したときも解決する。 */
  readonly ended: Promise<string>;
  start(program: number, command: string): Promise<void>;
  output(program: number, from: number): Promise<ProgramOutput>;
  stop(program: number): Promise<ProgramExit>;
  /** コマンドを1つ、終わりまで動かす。 */
  run(command: BoardSandboxCommand): Promise<CommandResult>;
  /** 許可リストに無い通信先への要求が断られたことの観測。host は綴りのまま。null は、短い間に多すぎて名前を言えなかった host。消えた後に届くこともある。 */
  onRefusal(listener: (host: string | null, count: number) => void): void;
  /** 中のものごと消す。解決は、中の process が居なくなったことの観測。 */
  remove(): Promise<void>;
}

/** 盤面の sandbox を、session の容器 `container` の中に作る(ADR 0556 決定1)。盤面の起動時に差し替えられる。 */
export type MakeBoardSandbox = (container: ProcessContainer, spec: BoardSandboxSpec) => BoardSandbox;

/** 盤面の sandbox が答えられなかったこと。worker は続けられるので拒否と同じく返し、記録では `failed` と分ける。 */
export class BoardSandboxError extends DomainError {}

/** 起きるのを待つ上限。大きい checkout では sandbox-runtime の走査に数秒かかる。 */
const MAKE_LIMIT_MS = 30_000;
/** 中の1つの答えを待つ上限。`program_stop` の答えは `STOP_GRACE_MS` を待ってから来る。 */
const ANSWER_LIMIT_MS = STOP_GRACE_MS + 10_000;
/** 消して空になるのを待つ上限。 */
export const REMOVE_LIMIT_MS = 20_000;

/** `work` の答えか、上限までに来なければ `late` の答え。 */
export async function within<T>(clock: Clock, work: Promise<T>, limitMs: number, late: () => T | Promise<T>): Promise<T> {
  let cancel!: () => void;
  const reached = new Promise<void>((resolve) => {
    cancel = clock.setTimeout(resolve, limitMs);
  });
  try {
    return await Promise.race([work, reached.then(late)]);
  } finally {
    cancel();
  }
}

/** 盤面の sandbox の中のブラウザ1つ。名前は worker が決め、`engineName` は盤面が振る —— 名前は engine の使う file の名前になる。 */
export interface Browser {
  readonly engineName: string;
  /** sandbox だけの一時領域。 */
  readonly temp: string;
  /** sandbox を作った時の許可リスト。 */
  readonly allowedDomains: readonly string[];
  run(command: BoardSandboxCommand): Promise<CommandResult>;
  /** 最後の読み。続きはここから返す —— ページは読む間に変わる。 */
  reading?: { id: number; text: string };
  /** 選んだ見せ方(スマホとしての表示か、窓の大きさ)と、それを当てたタブ。 */
  view?: "phone" | { width: number; height: number };
  viewedTab?: string;
  /** 前の呼び出しの終わり。同じブラウザへの呼び出しは、1つずつ順に行う。 */
  turn?: Promise<void>;
}

/** 作った盤面の sandbox。`gone` は、終わったか消し始めた理由で、`end` はその後から同じものを読む。 */
interface Held {
  box: BoardSandbox;
  temp: string;
  allowedDomains: readonly string[];
  browsers: Map<string, Browser>;
  gone: Promise<string>;
  end?: string;
  markGone(reason: string): void;
}

interface Session {
  held?: Held;
  /** 最後に終わった sandbox。中に在ったブラウザを、なぜ無いかと共に言う。 */
  lost?: Held;
  /** 前の sandbox を消し始めてから、空になるまで。上限までに空にならなければ false に解決し、空になるまで残る。 */
  removing?: Promise<boolean>;
  /** session を終える verb が消してから、その verb が拒まれるまで。着地すれば戻らない。 */
  ending?: true;
  /** 起こしたプログラムと、それが居る(居た)sandbox。 */
  programs: Map<number, Held>;
  /** 最後に使ったプログラムの番号。sandbox を作り直しても続ける —— 前の sandbox のプログラムと取り違えさせない。 */
  lastProgram: number;
}

/** 1つの session が記録する、拒まれた host の数の上限。中のプログラムは、違う宛先をいくらでも拒ませられる。 */
const KEPT_REFUSED_HOSTS = 100;
/** session の盤面の sandbox が拒んだ通信先(host → 回数)。`cut` は、ほかにも在ったが残さなかった。 */
interface Refused {
  counts: Map<string, number>;
  cut?: true;
}

const NOT_EMPTY = `the board sandbox was still not empty ${REMOVE_LIMIT_MS / 1000} seconds after the board removed it`;
const SESSION_ENDING = "this session is ending, so nothing can run in its board sandbox";

/** session ごとの盤面の sandbox の帳簿(ADR 0556 決定1)。最初の呼び出しで作り、終わっていれば次の呼び出しで作り直す。 */
export class BoardSandboxes {
  private readonly sessions = new Map<number, Session>();
  /** `sessions` と分けて持つ —— session の記録を閉じるのは、容器が空になった後でもありうる。 */
  private readonly refused = new Map<number, Refused>();

  constructor(
    private readonly make: MakeBoardSandbox,
    private readonly containers: ProcessContainers,
    private readonly clock: Clock,
  ) {}

  async start(caller: BoardSandboxSession, command: string): Promise<number> {
    const session = this.sessionOf(caller.id);
    const held = await this.open(session, caller);
    const program = ++session.lastProgram;
    await this.answer(session, held, ANSWER_LIMIT_MS, held.box.start(program, command));
    session.programs.set(program, held);
    return program;
  }

  async output(sessionId: number, program: number, from: number): Promise<ProgramOutput> {
    const { session, held } = this.holding(sessionId, program);
    return this.answer(session, held, ANSWER_LIMIT_MS, held.box.output(program, from));
  }

  async stop(sessionId: number, program: number): Promise<ProgramExit> {
    const { session, held } = this.holding(sessionId, program);
    return this.answer(session, held, ANSWER_LIMIT_MS, held.box.stop(program));
  }

  /** ブラウザ `name`。無ければ、盤面の sandbox ごと作る。 */
  async openBrowser(caller: BoardSandboxSession, name: string): Promise<Browser> {
    const session = this.sessionOf(caller.id);
    const held = await this.open(session, caller);
    let browser = held.browsers.get(name);
    if (!browser) {
      const run = (command: BoardSandboxCommand) => this.answer(session, held, command.limitMs + ANSWER_LIMIT_MS, held.box.run(command));
      browser = { engineName: `b${held.browsers.size + 1}`, temp: held.temp, allowedDomains: held.allowedDomains, run };
      held.browsers.set(name, browser);
    }
    return browser;
  }

  /** `openBrowser` が今の盤面の sandbox に作ったブラウザ。 */
  browser(sessionId: number, name: string): Browser {
    const { held, lost } = this.sessionOf(sessionId);
    const browser = held?.browsers.get(name);
    if (browser) return browser;
    const ended = lost?.browsers.has(name) ? `: the board sandbox it was in has ended (${lost.end})` : "";
    throw new DomainError(`no page is open in the browser ${JSON.stringify(name)}${ended}. browser_open opens one`);
  }

  /** 成果を取り込む前に消し、以後の呼び出しを拒む(ADR 0556 決定1)。消すものが無ければ undefined —— 呼び手は待たずに進める。返す関数は、
   *  session が続くとき(終える verb が拒まれたとき)に呼び出しを再び受ける。 */
  end(sessionId: number): Promise<() => void> | undefined {
    const session = this.sessions.get(sessionId);
    if (!session?.held && !session?.removing) return undefined;
    session.ending = true;
    return this.discard(session, session.held, "the board removed it for a call that ends the session").then((gone) => {
      // worker には直せないので拒否にしない —— どの終える verb も同じ所で拒まれる。呼び手が session を回収する(ADR 0424 決定2)
      if (!gone) throw new Error(NOT_EMPTY);
      return () => {
        session.ending = undefined;
      };
    });
  }

  /** session の盤面の sandbox の全部で拒まれた通信先(ADR 0490 決定3)を、session の記録を閉じる1度だけ渡して忘れる。盤面の sandbox を作らなかった
   *  session には鍵が無い。
   *  shortcut: 終わる直前(0.1秒ほど)の断りは、回数や、worker が答えを受け取っていない host が落ちうる。落ちた host が実際に困りものになれば、盤面の
   *  sandbox の伝え口が閉じるのを待ってから渡す。 */
  takeRefusals(sessionId: number): Pick<AllowlistRefusals, "board_sandbox" | "board_sandbox_cut"> {
    const refused = this.refused.get(sessionId);
    if (!refused) return {};
    this.refused.delete(sessionId);
    return { board_sandbox: [...refused.counts].map(([subject, count]) => ({ subject, count })), ...(refused.cut && { board_sandbox_cut: true }) };
  }

  /** 数えるのは、許可リストに足せば開く host だけ(ADR 0490 決定3)。loopback の名前は足せても、指すのは外ではない。 */
  private keepRefusals(sessionId: number, box: BoardSandbox): void {
    const refused: Refused = this.refused.get(sessionId) ?? { counts: new Map() };
    this.refused.set(sessionId, refused);
    box.onRefusal((spelled, count) => {
      if (spelled === null) {
        refused.cut = true;
        return;
      }
      const host = spelled.toLowerCase().replace(/\.$/, "");
      if (allowedDomainFault(host) !== undefined || /(^|\.)localhost$/.test(host)) return;
      const before = refused.counts.get(host);
      if (before === undefined && refused.counts.size >= KEPT_REFUSED_HOSTS) refused.cut = true;
      else refused.counts.set(host, (before ?? 0) + count);
    });
  }

  private sessionOf(sessionId: number): Session {
    let session = this.sessions.get(sessionId);
    if (!session) this.sessions.set(sessionId, (session = { lastProgram: 0, programs: new Map() }));
    return session;
  }

  private holding(sessionId: number, program: number): { session: Session; held: Held } {
    const session = this.sessionOf(sessionId);
    const held = session.programs.get(program);
    if (held && held === session.held) return { session, held };
    if (program > session.lastProgram) throw new DomainError(`no program in this session has the program_id ${program}`);
    throw new DomainError(`program ${program} no longer exists: the board sandbox it ran in has ended (${held?.end ?? "the program did not start"}). program_start makes a new one`);
  }

  /** 今の sandbox。無ければ作る —— 同時の最初の呼び出しも、最初の1つが起こしたものを待つ。 */
  private async open(session: Session, caller: BoardSandboxSession): Promise<Held> {
    // 待つ間に session が終わりうるので、読み直してから作る。読みから spawn までは await を挟まない
    while (!session.held && session.removing && !session.ending) {
      if (!(await session.removing)) throw new BoardSandboxError(NOT_EMPTY);
    }
    // 強制回収を撃った後の容器には、空になるまでの間も何も起こさない
    const container = this.containers.running(String(caller.id));
    if (session.ending || !container) throw new DomainError(SESSION_ENDING);
    session.held ??= this.makeIn(container, session, caller);
    const { held } = session;
    await this.answer(session, held, MAKE_LIMIT_MS, held.box.ready);
    return held;
  }

  private makeIn(container: ProcessContainer, session: Session, caller: BoardSandboxSession): Held {
    const floor = caller.floor();
    const containerId = String(caller.id);
    // 名前は task temp と同じ —— 盤面が落ちた後は起動時の復旧が掃き、path の長さも unix socket の上限に収まる(`taskTempPrefix`)
    const temp = realpathSync(mkdtempSync(join(this.containers.areaPath, taskTempPrefix(caller.taskId))));
    void container.reclaimed.then(() => {
      this.sessions.delete(caller.id);
      removeSessionDir(temp);
    });
    const spec = boardSandboxSpec(floor, temp);
    let box: BoardSandbox;
    try {
      box = this.make(container, spec);
    } catch (err) {
      removeSessionDir(temp); // session は続きうるので、やり直すたびに溜めない
      throw err;
    }
    this.keepRefusals(caller.id, box);
    let markGone!: (reason: string) => void;
    const gone = new Promise<string>((resolve) => {
      markGone = resolve;
    });
    const held: Held = { box, temp, allowedDomains: spec.allowedDomains, browsers: new Map(), gone, markGone };
    void box.ended.then((reason) => this.discard(session, held, reason));
    // 容器に入る前の process は、その時に届いた強制回収をすり抜ける —— 起き終えた時に撃ち直す
    void box.ready.then(() => {
      if (!this.containers.running(containerId)) this.containers.forceReclaim(containerId);
    });
    return held;
  }

  /** `held` を消す。もう消し始めていれば、その完了を待つ。上限までに空にならなければ false で、空になるまでは作り直さない。 */
  private discard(session: Session, held: Held | undefined, reason: string): Promise<boolean> {
    if (!held || session.held !== held) return session.removing ?? Promise.resolve(true);
    session.held = undefined;
    session.lost = held;
    held.end = reason;
    held.markGone(reason);
    const removed = held.box.remove().then(() => {
      removeSessionDir(held.temp);
      session.removing = undefined;
      return true;
    });
    return (session.removing = within(this.clock, removed, REMOVE_LIMIT_MS, () => false));
  }

  /** 中の答えを待つ。sandbox が先に終われば、その理由で失敗にする。上限までに答えなければ消す —— 答えない sandbox を残しても使えない。 */
  private answer<T>(session: Session, held: Held, limitMs: number, asked: Promise<T>): Promise<T> {
    const ended = held.gone.then((reason) => {
      throw new BoardSandboxError(`the board sandbox ended, with everything in it: ${reason}. The board makes a new one when something is next started in it`);
    });
    return within(this.clock, Promise.race([asked, ended]), limitMs, () => {
      void this.discard(session, held, `it did not answer within ${limitMs / 1000} seconds, so the board removed it`);
      return ended;
    });
  }
}

export type ProgramVerbInput =
  | { verb: "program_start"; args: { command: string } }
  | { verb: "program_output"; args: { program_id?: number; next?: string } }
  | { verb: "program_stop"; args: { program_id: number } };

const exitFields = (exit: ProgramExit | null) => ({ running: exit === null, ...(exit && { exit_code: exit.code, signal: exit.signal }) });

export async function answerProgramVerb(sandboxes: BoardSandboxes, caller: BoardSandboxSession, { verb, args }: ProgramVerbInput): Promise<object> {
  if (verb === "program_start") return { program_id: await sandboxes.start(caller, args.command) };
  if (verb === "program_stop") return { program_id: args.program_id, ...exitFields(await sandboxes.stop(caller.id, args.program_id)) };
  const read = readPosition<{ program_id?: number }>(verb, args);
  const program = read.args.program_id;
  if (program === undefined) throw new DomainError("pass program_id, or next alone");
  const from = typeof read.at === "number" ? read.at : 0;
  const piece = await sandboxes.output(caller.id, program, from);
  return packText(piece.text, (output) => {
    const end = piece.from + output.length;
    const remaining = piece.end - end;
    return {
      program_id: program,
      ...exitFields(piece.exit),
      ...(piece.from > from && { skipped: piece.from - from }),
      output,
      ...((remaining > 0 || piece.exit === null) && { next: nextInText(verb, { program_id: program }, end) }),
      ...(remaining > 0 && { remaining }),
    };
  });
}

/** 開いていたのに伏せた verb と、その理由(ADR 0556 決定3)。 */
export interface BoardSandboxVerbsHidden {
  verbs: readonly BoardSandboxVerb[];
  reason: string;
}

/** 盤面の sandbox の verb の1呼び出し。`answer` が verb の中身で、`pageUrl` はブラウザが見せているページ。記録の1行は、起きたことの記録で盤面の状態の
 *  変化に依らず真なので、他の記録の transaction に入れない(ADR 0405 決定3(a))。`surfaced`(今この session の面に出る verb)は呼ぶたびに読み直す
 *  (床)—— 読めなかった呼び出しも1行を残す。 */
export async function runBoardSandboxVerb<A extends { pageUrl?: string }>({
  db, task, sessionId, surfaced, call, answer, now,
}: {
  db: Db;
  task: Task;
  sessionId: number;
  surfaced: () => readonly BoardSandboxVerb[];
  call: { verb: BoardSandboxVerb; args: object };
  answer: () => Promise<A>;
  now: () => Date;
}): Promise<A> {
  const startedAt = now();
  const record = (outcome: "ok" | "refused" | "failed", detail: string | null, pageUrl?: string) =>
    db.transaction(() => {
      const { lastInsertRowid } = db
        .prepare("INSERT INTO board_sandbox_calls (task_id, session_id, verb, arguments, outcome, detail, duration_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(task.id, sessionId, call.verb, JSON.stringify(call.args), outcome, detail, now().getTime() - startedAt.getTime(), startedAt.toISOString());
      if (pageUrl !== undefined) db.prepare("INSERT INTO board_sandbox_pages (call_id, url) VALUES (?, ?)").run(lastInsertRowid, pageUrl);
    })();
  try {
    if (!surfaced().includes(call.verb)) throw new DomainError(`${call.verb} is not available in this session`);
    const answered = await answer();
    record("ok", null, answered.pageUrl);
    return answered;
  } catch (err) {
    record(err instanceof DomainError && !(err instanceof BoardSandboxError) ? "refused" : "failed", err instanceof Error ? err.message : String(err));
    throw err;
  }
}

/** task の盤面の sandbox の verb の呼び出しの記録を、呼んだ順に。`session_id` はその session の `task_picked_up` の event id、`page_url` は答えた時に
 *  ブラウザが見せていたページ(ブラウザの verb だけ)。 */
export function boardSandboxCalls(db: Db, taskId: string) {
  const rows = db
    .prepare(
      `SELECT session_id, verb, arguments, outcome, detail, duration_ms, created_at, url AS page_url
       FROM board_sandbox_calls LEFT JOIN board_sandbox_pages ON call_id = id WHERE task_id = ? ORDER BY id`,
    )
    .all(taskId) as Array<{ session_id: number; verb: BoardSandboxVerb; arguments: string; outcome: "ok" | "refused" | "failed"; detail: string | null; duration_ms: number; created_at: string; page_url: string | null }>;
  return rows.map(({ page_url, ...row }) => ({ ...row, arguments: JSON.parse(row.arguments) as Record<string, unknown>, ...(page_url !== null && { page_url }) }));
}
