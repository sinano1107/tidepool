import { writeSync } from "node:fs";
import Database from "better-sqlite3";
import { SEED_EXECUTION_SETTINGS } from "./execution-setting.js";
import { liveTierId, SEED_BOARD_TIERS, SEED_TIERS } from "./tier.js";

export type Db = Database.Database;
type SqliteError = InstanceType<typeof Database.SqliteError>;
type TerminateOnBoardDbRefusal = (error: SqliteError, sql: string) => void;

/** ADR 0389 決定1 / ADR 0342 決定1: the six refusal families include extended codes. */
function isBoardDbRefusal(error: unknown): error is SqliteError {
  return error instanceof Database.SqliteError && /^SQLITE_(FULL|IOERR|READONLY|CANTOPEN|CORRUPT|NOTADB)(_|$)/.test(error.code);
}

/** ADR 0389 決定2・4 / ADR 0342 決定2: write the diagnostic before exiting with EX_IOERR. */
function terminateOnBoardDbRefusal(error: SqliteError, sql: string): never {
  const line = `tidepool: board db refused an operation | ${error.code} | sql=${sql.slice(0, 80)} | ${error.message}`;
  try {
    writeSync(2, `${line.replace(/[\r\n\u2028\u2029]/g, " ")}\n`);
  } finally {
    process.exit(74);
  }
}

/** Memory の FTS5 tokenizer と、TS 側の前処理(全角・半角形の畳み + NFC + CJK bigram + 語の先頭・末尾の . - _ 落とし)の版
 *  (spec #586 B、実測は #357 / #606、順序は #610 / #1192)。
 *  どちらかを変えたら、boot の ensureMemoryIndex が索引を作り直す。索引の列を変えたときも前処理の版を上げる。
 *  categories の M* は結合文字 M(Mc / Mn / Me)を直前の字と同じ語に入れ、前処理の字クラス MEMORY_FTS_TOKEN_CLASS の
 *  `\p{M}` と揃えるため(#1200 / #1205)。
 *  remove_diacritics 2 は、既定の 1 だと ệ(U+1EC7)のように付加記号が重なる合成済み文字が畳まれず Viet で Việt に当たらないため(#1193)。 */
export const MEMORY_FTS_TOKENIZER = "unicode61 remove_diacritics 2 categories 'L* N* Co M*' tokenchars '_-.'";
/** 前処理(memory.ts の ftsText と CJK の連なり)が token の字とみなす字クラス。この字は MEMORY_FTS_TOKENIZER でも語を切らない
 *  ことを tests/memory-schema.test.ts が全コードポイントで確かめる(#1638)。tokenizer の文字列をこの定数から組み立てないのは、
 *  V8 の `\p{…}` と同梱 SQLite の Unicode 表が同じ集合ではなく(#1573)、文字列を共有しても両側の一致は保証されないから。 */
export const MEMORY_FTS_TOKEN_CLASS = String.raw`[\p{L}\p{N}\p{M}\p{Co}._-]`;
export const MEMORY_PREPROCESS_VERSION = "cjk-bigram-10";
// Shared between the fresh-board CREATE and the memory index rebuild (memory.ts).
export const MEMORY_FTS_DDL = `CREATE VIRTUAL TABLE memory_fts USING fts5(text, title, path, tokenize = "${MEMORY_FTS_TOKENIZER}")`;

export function openDb(path: string, { terminate = terminateOnBoardDbRefusal }: { terminate?: TerminateOnBoardDbRefusal } = {}): Db {
  let guardDepth = 0;
  let reportedRefusals: WeakSet<SqliteError> | undefined;
  // ADR 0389 決定2: terminate at the native operation before a caller can catch the refusal.
  const guard = <T>(sql: string | (() => string), operation: () => T): T => {
    guardDepth++;
    try {
      return operation();
    } catch (error) {
      // A returning test terminator allows a refusal to unwind through several guards.
      if (isBoardDbRefusal(error) && !reportedRefusals?.has(error)) {
        (reportedRefusals ??= new WeakSet()).add(error);
        terminate(error, typeof sql === "string" ? sql : sql());
      }
      throw error;
    } finally {
      if (--guardDepth === 0) reportedRefusals = undefined;
    }
  };
  const db = guard("", () => new Database(path));
  const prepare = db.prepare.bind(db);
  db.prepare = ((sql: string) => {
    const statement = guard(sql, () => prepare(sql));
    const get = statement.get.bind(statement);
    const all = statement.all.bind(statement);
    const run = statement.run.bind(statement);
    const iterate = statement.iterate.bind(statement);
    statement.get = (...args) => guard(statement.source, () => get(...args));
    statement.all = (...args) => guard(statement.source, () => all(...args));
    statement.run = (...args) => guard(statement.source, () => run(...args));
    statement.iterate = (...args) => {
      const iterator = guard(statement.source, () => iterate(...args));
      const next = iterator.next.bind(iterator);
      iterator.next = (...nextArgs) => guard(statement.source, () => next(...nextArgs));
      return iterator;
    };
    return statement;
  }) as Db["prepare"];

  const exec = db.exec.bind(db);
  db.exec = (sql) => guard(sql, () => exec(sql));
  const pragma = db.pragma.bind(db);
  db.pragma = (sql, options) => guard(sql, () => pragma(sql, options));

  const transaction = db.transaction.bind(db);
  db.transaction = ((body: (this: unknown, ...args: unknown[]) => unknown) => {
    type Phase = "begin" | "body" | "commit";
    let phase: Phase = "begin";
    const native = guard("", () => transaction(typeof body !== "function" ? body : function (this: unknown, ...args: unknown[]) {
      phase = "body";
      const result = Reflect.apply(body, this, args);
      phase = "commit";
      return result;
    }));
    const wrapTransactionVariant = (invoke: typeof body, beginSql: string) => function (this: unknown, ...args: unknown[]) {
      const nested = db.inTransaction;
      const previousPhase = phase;
      phase = "begin";
      // better-sqlite3's transaction controller prepares these fixed savepoint statements internally.
      const controlSql = () => {
        if (phase === "begin") return nested ? "SAVEPOINT `\t_bs3.\t`" : beginSql;
        if (phase === "commit") return nested ? "RELEASE `\t_bs3.\t`" : "COMMIT";
        return "";
      };
      try {
        return guard(controlSql, () => Reflect.apply(invoke, this, args));
      } finally {
        phase = previousPhase;
      }
    };
    const wrapped = wrapTransactionVariant(native, "BEGIN");
    const variants = {
      default: { value: wrapped },
      deferred: { value: wrapTransactionVariant(native.deferred, "BEGIN DEFERRED") },
      immediate: { value: wrapTransactionVariant(native.immediate, "BEGIN IMMEDIATE") },
      exclusive: { value: wrapTransactionVariant(native.exclusive, "BEGIN EXCLUSIVE") },
    };
    for (const { value } of Object.values(variants)) {
      Object.defineProperties(value, { ...variants, database: { value: db, enumerable: true } });
    }
    return wrapped;
  }) as Db["transaction"];

  try {
    db.pragma("journal_mode = WAL");
    checkBoardSchema(db);
    initializeDb(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function initializeDb(db: Db): void {
  // 種の段・表・盤面設定で初期化するのは表を作ったときだけ —— 空かどうかで判定すると、運用者が
  // settings から全行を消した表が再オープンで生え直す(#545)
  const seedExecutionSettings = !db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'execution_settings'")
    .get();
  db.exec(`
    -- ADR 0200 決定1・2: ティアは盤面が持つ順序付きの段の一覧。表の行・task の要求・盤面設定は内部の id で段を指し、
    -- 名前・説明・位置は編集できる(HTTP・MCP・agent.md は名前で喋り、書き込みの入口で id に解決する)。
    -- 種(tier.ts の SEED_TIERS)から一度だけ初期化し、以後は DB が正本。
    -- 削除は論理削除(position を NULL に)—— 決着した task の要求が id で指したまま残る(task の行が要求の唯一の記録)。
    -- 名前の一意は生きている段の中だけで、消した段の名前は使い直せる。
    CREATE TABLE IF NOT EXISTS tiers (
      id          INTEGER PRIMARY KEY,
      name        TEXT NOT NULL CHECK (name <> ''),
      description TEXT NOT NULL CHECK (description <> ''),
      position    INTEGER UNIQUE
    );
    CREATE UNIQUE INDEX IF NOT EXISTS tiers_live_name ON tiers (name) WHERE position IS NOT NULL;

    -- ADR 0410 決定1・5: agent の既定ティア。agent 名で引き、解除は行を消す。registry から消えた agent の行は孤児として残る
    -- (同じ名前で作り直した agent が引き継ぐ)。段の削除は、孤児を含めてここに指されている段を断る。
    CREATE TABLE IF NOT EXISTS agent_tiers (
      agent   TEXT PRIMARY KEY,
      tier_id INTEGER NOT NULL REFERENCES tiers(id)
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id                  TEXT PRIMARY KEY,
      type                TEXT NOT NULL CHECK (type IN ('work', 'question', 'review', 'memory_repair', 'routing_repair', 'interview')),
      -- 'blocked' is not a stored status: it is derived from unfinished children
      status              TEXT NOT NULL CHECK (status IN ('todo', 'in_progress', 'done', 'cancelled')),
      assignee            TEXT,
      -- where this task runs (issue #11): a registry workspace name, or null
      -- to inherit the board's default. First-class per GLOSSARY.md; resolved
      -- against the registry fresh at every use — pickup, release, watchdog,
      -- restart (issue #26 / ADR 0009) — never pinned to a path.
      workspace           TEXT,
      -- null only for an issue-backed task (issue #49, ADR 0016): its content
      -- is never snapshotted at registration, only resolved live from the
      -- referenced GitHub issue at each use. The CHECK below enforces the
      -- exclusive-or with github_issue_number below.
      title               TEXT,
      purpose             TEXT,
      completion_criteria TEXT,
      risk_flag           INTEGER NOT NULL DEFAULT 0,
      review_flag         INTEGER NOT NULL DEFAULT 0,
      -- ADR 0516 決定8: 1 on a root whose PR's red CI the board leaves alone. NULL (the default) is pursued; a child is always NULL.
      leave_ci_red        INTEGER,
      review_by           TEXT,
      review_tier_id      INTEGER REFERENCES tiers(id),
      parent_id           TEXT REFERENCES tasks(id),
      -- Immutable provenance: the decision-log event this decomposed child
      -- rests on. Null for tasks outside a decomposition decision.
      based_on_decision   INTEGER,
      -- ADR 0384 決定3: 別の workspace に置かれた根の分解元 —— 分解した task とその分解の判断(decision_logged の event id)。
      -- 対で書かれ、parent_id・based_on_decision とは同居しない。それ以外の task は null。
      origin_task_id      TEXT REFERENCES tasks(id),
      origin_decision     INTEGER,
      -- 前提の破綻の射影(ADR 0121 / issue #631): 宣言が開いている間だけ、破綻した分解判断の
      -- event id を持つ。閉じたら null。
      premise_breach_decision INTEGER,
      sort_key            REAL NOT NULL,
      completion_report   TEXT,
      -- ADR 0466 決定9: 報告の後に盤面が戻した指示の file({ commit, paths } の JSON)—— task が完了した側で instruction_reverted から写す。無ければ null。
      instruction_files_reverted_by_board TEXT,
      -- ADR 0453 決定6: the landing root's declared PR body (#4151 writes it); null when none was written.
      pr_body             TEXT,
      -- the PR opened for this task's completed work (issue #11), or null —
      -- no workspace/github configured, or nothing to hand off. Set once by
      -- recordPrOpened, never by the MCP layer directly.
      pr_number           INTEGER,
      -- ADR 0399 決定1: the declared repo this task's content goes to, written once when its pickup first reached it.
      -- SQL NULL is no record (a disagreement), JSON null a purely-local record, a JSON string the repo as compared (ADR 0378 決定4).
      declared_repo       TEXT,
      -- ADR 0435 決定2: with a purely-local declared_repo (JSON null), the protected-branch commit the task stood on when it was recorded;
      -- NULL otherwise, or when git could not answer (which matches nothing). It stays when recordPublishedDeclaredRepo later replaces
      -- the purely-local record with the published repo —— the repo is compared from then on.
      declared_commit     TEXT,
      -- ADR 0399 決定1: the head repo this root first pushed task/<id> to (or found its PR on), as compared (ADR 0378 決定4), written once after that push.
      -- NULL is no record —— a disagreement only for a root with a recorded PR under a declared repo (決定3, Status 追記).
      head_repo           TEXT,
      -- question-only fields (issue #30): 1-4 question items (JSON array of
      -- {title, detail?, options, recommendation} — the common context lives
      -- on purpose), and the human's answers once given, one per item, in
      -- item order. A single-item question is the degenerate case of the
      -- same shape, not a second one.
      question_items           TEXT,
      question_answer          TEXT,
      -- the reject-reason steering channel (issue #40): optional, one per
      -- submission (not per item) — recorded alongside question_answer so a
      -- resumed parent's get_current_task can carry both
      question_answer_comment  TEXT,
      -- system-internal only (ADR 0006 / 0048): the sole item's option that
      -- triggers decision-scoped abandon instead of ordinary unblock-to-head
      -- (an Interview pin child's failure abandon stops at itself, ADR 0245 決定5).
      -- Never set via MCP or JSON API; only failure-question registration does.
      question_cancel_option  TEXT,
      -- system-internal only (ADR 0121 / ADR 0245 決定2・5): the decision a premise-breach
      -- question stands in for. Its abandon keeps the decision-wide scope even for an
      -- Interview pin child, whose failure question's scope stops at itself.
      question_breached_decision INTEGER,
      -- system-internal only (ADR 0251): the reason an Interview root gave when it reported its
      -- probe broken. A retry answer shows it to the new root.
      question_broken_probe_reason TEXT,
      -- Approval payload (issue #11, ADR 0384 決定2・3): the work or issue reference
      -- materialized when the human answers "approve". The domain sets this field.
      question_pending_child  TEXT,
      -- Recipient question (ADR 0459 決定5): why the pending child's assignee could not be used — the name (copied from the
      -- lineage, or at approval time an explicitly named one, #4300) and the gate's message, or that the lineage ancestor has not run. JSON.
      question_recipient_reason TEXT,
      -- system-internal only (issue #11): the PR number a merge-decision
      -- question stands in for. Only the board sets this via registerMergeQuestion.
      question_pending_merge_pr INTEGER,
      -- ADR 0399 決定2: the root a merge-decision question asks about. The PR number above is what it asked, never the key to the root.
      question_pending_merge_task_id TEXT,
      -- system-internal only (ADR 0053): the completed work task whose
      -- purely-local task branch awaits a human merge/hold decision.
      question_pending_local_merge_task_id TEXT,
      -- system-internal only (issue #66): the completed work task whose PR
      -- promotion failed. submitAnswer retries it synchronously on
      -- "retry"; never set through MCP or the JSON API.
      question_pending_pr_promotion_task_id TEXT,
      -- ADR 0456 決定3: the PR promotion failure question was raised by a repo mismatch (ADR 0399 決定5); 1 or NULL.
      -- 1-or-NULL, not NOT NULL DEFAULT 0: questionKindOf derives the question kind from which columns are non-null.
      question_pr_promotion_repo_mismatch INTEGER CHECK (question_pr_promotion_repo_mismatch = 1),
      -- ADR 0492 決定4: the PR promotion failure question says content was left behind (ADR 0241 決定7); 1 or NULL, like the column above.
      question_pr_promotion_left_behind INTEGER CHECK (question_pr_promotion_left_behind = 1),
      -- ADR 0555 決定1: the PR promotion failure question asks about the work left under a root whose PR was closed; 1 or NULL, like the columns above.
      question_pr_promotion_pr_closed INTEGER CHECK (question_pr_promotion_pr_closed = 1),
      -- ADR 0394 決定1: 着地の question を立てた時点に問うた内容。
      question_landing_tip TEXT,
      question_pr_merge_outside_sha TEXT,
      question_pr_merge_outside_kind TEXT CHECK (question_pr_merge_outside_kind IN ('not_pushed', 'rewritten')),
      question_pr_merge_missing_branches TEXT,
      question_pr_merge_reason TEXT,
      -- board-internal only (ADR 0120 決定4 / issue #620): 提案を運ぶ question の種別つき提案(JSON)と pin。
      -- 盤面の提案 verb だけが書き、この列を持つ question は親を塞がない付帯子。
      question_proposal TEXT,
      -- system-internal only (ADR 0137 決定2): the Quarantine kind a
      -- Confirmation question stands in for, and the value it is keyed on — a
      -- workspace name, agent name, Provider, Harness, a harness/workspace
      -- pair (ADR 0259), or the id of the task whose teardown threw; NULL for a
      -- board-wide kind that names nothing.
      -- Set only by the Quarantine module's registration; never via MCP or the
      -- JSON API.
      question_quarantine_kind TEXT,
      question_quarantine_value TEXT,
      -- system-internal only (ADR 0371 決定6): the workspace whose protected
      -- branch an \`intake\` question takes a human's commits into. Set only by
      -- open_workbench; never via MCP or the JSON API.
      question_intake_workspace TEXT,
      -- system-internal only (ADR 0075): the configured expiry epoch in ms for
      -- which this advance warning was created. It never halts pickup.
      question_cli_auth_expiry INTEGER,
      -- ADR 0305: independent root asking why this task was stopped.
      question_stop_reason_task_id TEXT,
      -- system-internal only (ADR 0448 決定4): the stop an instruction approval question stands in for (JSON) —— the stopped
      -- task, the judged tip and the untrusted (path, blob) entries.
      question_instruction_stop TEXT,
      -- system-internal only (ADR 0451 決定6): the issue version (JSON IssueVersion) an issue version approval question showed ——
      -- "proceed with this version" approves exactly it.
      question_issue_version TEXT,
      -- system-internal only (ADR 0481 決定5): the pickup event id whose release kept the work a kept-work question names
      -- (refs/board/kept/<task>/<pickup>/).
      question_kept_pickup INTEGER,
      -- system-internal only (ADR 0492 決定6 / ADR 0382 決定1): the write target (\`task/<id>\`) and the carried side (\`task/<id>\`) of a
      -- merge-back workbench question —— the workbench is a live receiver for that write target while this question is open.
      question_merge_back_target TEXT,
      question_merge_back_carried TEXT,
      -- system-internal only (ADR 0492 決定9): the write target and the carried side (both \`task/<id>\`) of a question that stopped the board's
      -- delivery to that write target on an untyped failure —— never a live receiver, so the owner is not blocked.
      question_merge_back_failure_target TEXT,
      question_merge_back_failure_carried TEXT,
      -- issue-backed task reference (issue #49, ADR 0016): the GitHub issue
      -- number of the live reference, or null for an ordinary task. Its workspace
      -- is derived from the fixed tree for a child (ADR 0384 決定2). The number
      -- alone does not name the issue: a workspace name can be re-registered to
      -- another repo (ADR 0430), so the repo half is issue_repo.
      github_issue_number INTEGER,
      -- ADR 0430 決定1: the repo the registration door read this task's issue from, as compared (ADR 0378 決定4),
      -- written once in the registration's transaction and never overwritten. NULL is no record —— the issue is never read (決定2).
      issue_repo          TEXT,
      -- ADR 0451 決定6: the title and body versions a human approved (JSON IssueVersion, issue-trust.ts), written by registration and by
      -- "proceed with this version". NULL is no marker —— counted as unapproved.
      approved_issue_version TEXT,
      -- ADR 0451 決定10: the title the PR takes —— the title a human approved at registration, then the title the worker received at
      -- its last spawn. NULL for an ordinary task.
      pr_title            TEXT,
      -- the task's execution request (ADR 0110 決定2, GLOSSARY.md「要求」): the
      -- required quality tier and the priority that orders that tier's candidates (ADR 0114),
      -- either null for "unstated". Null is the *absence* of a request, and
      -- is distinguished in the record from "the board default was chosen" —
      -- the latter shows up as worker_spawned.source.tier, never here.
      -- The tier points at the board's tier list by id (ADR 0200 決定2); the
      -- name is checked once in the domain (registerTask / decomposeTask throw
      -- DomainError listing the current names, ADR 0110 決定2).
      -- Constraints (provider限定・予算) are deliberately NOT columns
      -- here: those live on the workspace and the board settings.
      tier_id             INTEGER REFERENCES tiers(id),
      priority            TEXT,
      -- board-internal only (ADR 0120 決定2 / issue #618): この task が主題 X の周期 meta-review であること。
      -- 盤面の登録関数だけが書き、MCP / JSON API からは書けない。
      meta_review_subject TEXT CHECK (meta_review_subject IN ('memory', 'routing')),
      -- Interview の子の pin(ADR 0199 決定3): root の対象の1つ。pin を持つ子は selector を通らず対象で走り、着地しない。
      interview_target_id INTEGER REFERENCES interview_targets(id),
      created_at          TEXT NOT NULL,
      -- ADR 0109 決定5: 後始末の未了は再起動をまたぐ事実である。最終 verb が着地した
      -- 時刻を持ち、後始末が完走した時点で null に戻る —— in-memory の callback は
      -- 盤面の crash を越えないので、起動時に拾うにはこの1列が要る。
      teardown_started_at TEXT,
      -- exactly one content source, exclusively (issue #49, ADR 0016): an
      -- ordinary task carries all three content fields and no
      -- github_issue_number; an issue-backed task carries a
      -- github_issue_number and none of the three — content is never
      -- snapshotted alongside a live reference. Domain code
      -- (assertGithubRef) rejects the same cases before they'd ever reach
      -- this CHECK, but it stays as the DB's own backstop.
      CHECK (
        (github_issue_number IS NOT NULL AND title IS NULL AND purpose IS NULL AND completion_criteria IS NULL)
        OR (github_issue_number IS NULL AND title IS NOT NULL AND purpose IS NOT NULL AND completion_criteria IS NOT NULL)
      ),
      -- a human task never enters the slot (issue #972): only pickupTask writes
      -- in_progress, and its CAS skips human rows. An invariant across two
      -- columns the types can't hold, so the row holds it.
      CHECK (NOT (assignee = 'human' AND status = 'in_progress'))
    );

    -- The database is the audit record's final backstop, so its route vocabulary is
    -- constrained here as well as by EventOrigin in TypeScript.
    -- task_id is NULL for board-scoped events (BOARD_SCOPED_KINDS in events.ts) — a settings change
    -- or a memory entry belongs to no task but still carries its route.
    CREATE TABLE IF NOT EXISTS events (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id    TEXT REFERENCES tasks(id),
      actor_id   TEXT NOT NULL, -- 登場人物の id(agent 名・human・tidepool)
      origin     TEXT NOT NULL DEFAULT 'webui' CHECK (origin IN ('webui', 'mcp', 'worker', 'board')),
      kind       TEXT NOT NULL,
      payload    TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS events_task_kind_id ON events (task_id, kind, id);

    -- the morning triage session (issue #6): while one is open (committed_at
    -- IS NULL) pickup pauses and queue application is staged until commit
    CREATE TABLE IF NOT EXISTS triage_sessions (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      started_at       TEXT NOT NULL,
      -- refreshed on every answer/objection/scratchpad touch; the watchdog
      -- closes a session left alone past the timeout
      last_activity_at TEXT NOT NULL,
      committed_at     TEXT,
      closed_by        TEXT CHECK (closed_by IN ('commit', 'timeout')),
      timeout_notified INTEGER NOT NULL DEFAULT 0 CHECK (timeout_notified IN (0, 1))
    );

    -- queue applications staged by an open triage session: tasks this session
    -- will move to the queue head when it commits (e.g. parents unblocked by
    -- an answer). id preserves answer order for the commit-time application.
    CREATE TABLE IF NOT EXISTS triage_front_inserts (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER NOT NULL REFERENCES triage_sessions(id),
      task_id    TEXT NOT NULL REFERENCES tasks(id)
    );

    -- the triage scratchpad: irritation lines jotted anywhere in the flow,
    -- durable at once, dispositioned (meta-review / task / discard) at commit
    CREATE TABLE IF NOT EXISTS triage_scratchpad (
      id   INTEGER PRIMARY KEY AUTOINCREMENT,
      line TEXT NOT NULL
    );

    -- pending dumps (issue #61): scratchpad lines dispositioned \`register\`
    -- land here — the Register screen's pending dump (仕上げ待ち) queue, 1
    -- line = 1 row, no auto-merge. Consumed by either a successful
    -- registration built from the line or an explicit discard; until then
    -- the line is never lost. Durable across restart, same as
    -- triage_scratchpad — no session linkage, just a plain table.
    CREATE TABLE IF NOT EXISTS pending_dumps (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      line       TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    -- ADR 0064 決定6: ref_snapshot は pickup の瞬間に撮った全 ref の写像
    -- (for-each-ref のソート済み出力に HEAD の行を足したもの —— ADR 0345 決定2 —— = refname 順の "値 refname"。値は
    -- objectname だが、symref の行だけは指し先 "symref=<refname>" である ——
    -- ADR 0081)。slot 解放時にこれと現在を比べ、
    -- タスクブランチ以外が1つでも動いていれば quarantine する。worker が書けない
    -- 場所であることが要件なので git の ref ではなくここに置く。name は名前の場所の
    -- 名前(面接室は root id —— 基準は名前の場所だけが持つ、ADR 0356 決定4)。
    CREATE TABLE IF NOT EXISTS workspace_state (
      name            TEXT PRIMARY KEY,
      ref_snapshot    TEXT,
      remembered_repo TEXT,
      -- ADR 0395 決定2: 扉が書いた出元 repo。NULL は「覚えていない」で、宣言があれば Quarantine(覚えた repo と違い学ばない)
      remembered_head_repo TEXT,
      -- ADR 0422 決定4: 扉が GitHub から読んだその fork の repo id。remembered_head_repo と同じ形(1値、予告中は [前, 次])
      remembered_head_repo_id TEXT
    );

    -- ADR 0356 決定3: the board's read policy is pinned before workers can edit it.
    -- JSON null means the checkout has no approved sparse omissions.
    CREATE TABLE IF NOT EXISTS workspace_sparse_policies (
      name   TEXT PRIMARY KEY,
      policy TEXT NOT NULL
    );

    -- ADR 0098: a Provider probe is one observation with zero or more
    -- account/model windows.  model is stored as the empty string so the
    -- compound key stays unique for the account-wide window in SQLite.
    -- ADR 0530 決定1: only observed facts are stored; whether a window is
    -- closed is derived at each read.
    CREATE TABLE IF NOT EXISTS provider_usage_observations (
      provider     TEXT PRIMARY KEY CHECK (provider IN ('anthropic', 'moonshot', 'openai')),
      status       TEXT NOT NULL CHECK (status IN ('observed', 'unauthorized', 'unobservable', 'absent')),
      plan         TEXT,
      cli_version  TEXT,
      reason       TEXT,
      observed_at  TEXT
    );
    CREATE TABLE IF NOT EXISTS provider_usage_windows (
      provider       TEXT NOT NULL REFERENCES provider_usage_observations(provider) ON DELETE CASCADE,
      window         TEXT NOT NULL,
      model          TEXT NOT NULL DEFAULT '',
      used_percent   INTEGER,
      duration_ms    INTEGER,
      resets_at      TEXT,
      PRIMARY KEY (provider, window, model)
    );
    -- ADR 0110 決定3 / ADR 0114 決定2: 実行設定の表 —— モデル分類の行(この model は
    -- この provider のこのティアの品質を満たす)と、既定 effort・価格(USD per MTok)。
    -- 同じ provider × ティアに複数行を許す。行は (model, effort) の組の分類で、鍵は
    -- (provider, model, effort)、1つの段に同じ model は1行まで(ADR 0200 決定5)。配布物の種(execution-setting.ts の
    -- SEED_EXECUTION_SETTINGS)から**一度だけ**初期化し、以後は DB が正本で、
    -- 消した行も再オープンで戻らない(settings タブと管理MCP が編集する、#545)。
    -- model は具体 id だけ —— alias は行を書く扉が anthropic の adapter の拒否一覧で
    -- 拒む(ADR 0182 決定1)。effort の NULL は「無い」—— CLI が effort を捨てる model の行(ADR 0218 決定5)。
    -- 主キーの列の NULL は互いに別の値なので、(provider, model, 無い) が1行までは部分 index が保つ。
    CREATE TABLE IF NOT EXISTS execution_settings (
      provider  TEXT NOT NULL CHECK (provider IN ('anthropic', 'moonshot', 'openai')),
      model     TEXT NOT NULL,
      tier_id   INTEGER NOT NULL REFERENCES tiers(id),
      effort    TEXT,
      price_in  REAL NOT NULL CHECK (price_in >= 0),
      price_out REAL NOT NULL CHECK (price_out >= 0),
      PRIMARY KEY (provider, model, effort),
      UNIQUE (provider, model, tier_id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS execution_settings_no_effort ON execution_settings (provider, model) WHERE effort IS NULL;

    -- ADR 0110 決定3 / 決定5 の盤面設定側(1行): Provider
    -- 順位(JSON 配列、PROVIDER_VALUES の順列)、優先順位の既定(ADR 0114 決定1)。
    -- 行は種で作り、列が NULL = 未設定 = コードの既定(宣言順 / quality)。
    -- settings タブと管理MCP が書く(#545)。
    CREATE TABLE IF NOT EXISTS execution_defaults (
      id               INTEGER PRIMARY KEY CHECK (id = 1),
      provider_rank    TEXT,
      priority         TEXT CHECK (priority IN ('quality', 'cost')),
      -- review task の並べ方(ADR 0111 追記10)。work 用の priority とは別の値で、未設定は priority と同じく BOARD_DEFAULT_PRIORITY に倒れる
      review_priority  TEXT CHECK (review_priority IN ('quality', 'cost')),
      -- 学習器の昇格(ADR 0150 決定4)
      learner_promoted INTEGER NOT NULL DEFAULT 0 CHECK (learner_promoted IN (0, 1)),
      -- 盤面既定の段(要求の無い task と下書き)と、盤面自身の判断の段(振り返り Board call と周期 meta-review、
      -- ADR 0200 決定4)。どちらも「未設定」を持たない —— 行は種で作る。Provider は anthropic 固定のまま(#456 まで)。
      default_tier_id       INTEGER NOT NULL REFERENCES tiers(id),
      judgement_tier_id     INTEGER NOT NULL REFERENCES tiers(id)
    );

    CREATE TABLE IF NOT EXISTS provider_pace_offsets (
      provider TEXT NOT NULL CHECK (provider IN ('anthropic', 'moonshot', 'openai')),
      window   TEXT NOT NULL,
      offset   INTEGER NOT NULL,
      PRIMARY KEY (provider, window)
    );

    -- When the human's share of a short window is kept (ADR 0532): one row per
    -- window a human has set. No row means always. Its own table, not a column
    -- above, so an existing board DB needs no conversion.
    CREATE TABLE IF NOT EXISTS provider_human_shares (
      provider TEXT NOT NULL,
      window   TEXT NOT NULL,
      kept     TEXT NOT NULL,
      PRIMARY KEY (provider, window)
    );

    -- Pause (issue #34): a single, board-wide, human-only toggle for new-task
    -- pickup — one row, with no auto-resume (GLOSSARY.md's Pause: clearing it
    -- is purely manual). No row means never paused.
    CREATE TABLE IF NOT EXISTS pause_state (
      id     INTEGER PRIMARY KEY CHECK (id = 1),
      paused INTEGER NOT NULL
    );

    -- Spend-down (ADR 0091 / 0143 / 0260): one independently expiring row per armed
    -- Provider window. No row for a window means its pace line remains in force.
    -- resets_at identifies the window the arm is bound to; NULL = the next window
    -- to appear in an observation. The known (provider, window) pairs live in src/spend-down.ts.
    CREATE TABLE IF NOT EXISTS spend_down_state (
      provider     TEXT NOT NULL,
      window       TEXT NOT NULL,
      activated_at TEXT NOT NULL,
      resets_at    TEXT,
      PRIMARY KEY (provider, window)
    );

    -- Web Push subscriptions (issue #14): one row per installed PWA that
    -- opted into push. endpoint is the browser's own dedup key (a fresh
    -- subscribe from the same install replaces its old keys).
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      endpoint TEXT PRIMARY KEY,
      p256dh   TEXT NOT NULL,
      auth     TEXT NOT NULL
    );

    -- which question tasks have already reached the human via push (issue
    -- #14), individually or folded into a morning digest — a row here means
    -- "no longer pending notification", regardless of how it was delivered.
    CREATE TABLE IF NOT EXISTS question_notifications (
      task_id     TEXT PRIMARY KEY REFERENCES tasks(id),
      notified_at TEXT NOT NULL
    );

    -- which agent-registered human-assignee tasks have already reached the
    -- human via push (issue #116) — the exact twin of question_notifications
    -- above: a human child registered by an agent's decompose blocks its
    -- parent the same way a question does, so it is a notification target of
    -- equal urgency (GLOSSARY.md's Quiet hours / Digest). A row here means "no
    -- longer pending notification", however delivered (individual or digest).
    -- Kept a separate table from question_notifications, not a shared one,
    -- because the two notification streams are counted separately in the
    -- morning digest ("N questions · K your tasks · M conversations with new messages").
    CREATE TABLE IF NOT EXISTS human_task_notifications (
      task_id     TEXT PRIMARY KEY REFERENCES tasks(id),
      notified_at TEXT NOT NULL
    );

    -- the last event the morning digest has reported (issue #14) — what the human
    -- has read is not here: conversations.ts derives it from log_entry_displayed
    CREATE TABLE IF NOT EXISTS digest_cursor (
      id            INTEGER PRIMARY KEY CHECK (id = 1),
      last_reported INTEGER NOT NULL
    );
    INSERT OR IGNORE INTO digest_cursor (id, last_reported) VALUES (1, 0);

    -- quiet hours config (issue #14): one row, "HH:MM" bounds read against
    -- tz's wall clock (issue #63 / ADR 0022) — tz is the one board timezone
    -- (GLOSSARY.md's Timezone), not a quiet-hours-specific setting; it lives
    -- here because quiet hours is the one feature that reads it today.
    -- No row means never configured — callers fall back to the 23:00–07:00
    -- Asia/Tokyo default rather than reading this table directly.
    CREATE TABLE IF NOT EXISTS quiet_hours (
      id    INTEGER PRIMARY KEY CHECK (id = 1),
      start TEXT NOT NULL,
      end   TEXT NOT NULL,
      tz    TEXT NOT NULL DEFAULT 'Asia/Tokyo'
    );

    -- the one board display language (issue #46): read by two consumers —
    -- the draft prompt's language instruction (this issue) and, later, a
    -- separate display-time-translation feature (not implemented here).
    -- Named after that shared role, not after either consumer, so neither
    -- reads a name that implies it belongs to the other.
    -- No row means never configured — callers fall back to the Japanese
    -- default rather than reading this table directly.
    CREATE TABLE IF NOT EXISTS display_language (
      id       INTEGER PRIMARY KEY CHECK (id = 1),
      language TEXT NOT NULL DEFAULT 'Japanese'
    );

    -- what the texts of a conversation are made with (ADR 0552 決定5): JSON null is "do not make them". No row means never configured —
    -- conversation-text-setting.ts falls back to the seed.
    CREATE TABLE IF NOT EXISTS conversation_text_setting (
      id      INTEGER PRIMARY KEY CHECK (id = 1),
      setting TEXT NOT NULL
    );

    -- the text a human reads in place of one prose field of a worker's record (ADR 0552 決定4): keyed by the record, because the same words read
    -- differently after different ones. Written once, all of a session's in one transaction, and never changed.
    CREATE TABLE IF NOT EXISTS conversation_texts (
      event_id INTEGER NOT NULL REFERENCES events(id),
      field    TEXT NOT NULL,
      text     TEXT NOT NULL,
      PRIMARY KEY (event_id, field)
    );

    -- display-time translation cache (issue #47 / ADR 0015): keyed by a hash
    -- of the source fragment (not an event id) so every translation target —
    -- question purpose/item, memory entry, the wording a human types — shares one
    -- lookup shape. The hash is of the text itself, so a cache hit never needs
    -- invalidating.
    -- It holds text only: usage belongs to the call, not to a fragment (ADR 0296 決定5).
    CREATE TABLE IF NOT EXISTS translation_cache (
      source_hash TEXT NOT NULL,
      language    TEXT NOT NULL,
      translated  TEXT NOT NULL,
      created_at  TEXT NOT NULL,
      PRIMARY KEY (source_hash, language)
    );

    -- one row per Board call whose CLI reported usage, success or not
    -- (ADR 0299 決定2 / 決定3): a batched translation call's fragments carry
    -- no usage of their own, so only translation rows hold a fragment count.
    -- model / effort are the pin's spelling (alias haiku / low), not the
    -- concrete id that answered; a null effort is "none", a null cost is
    -- "not measurable" (Codex on ChatGPT auth returns none), never 0.
    CREATE TABLE IF NOT EXISTS board_calls (
      use                   TEXT NOT NULL CHECK (use IN ('translation', 'conversation_text', 'task_draft', 'child_draft', 'completion_draft',
                              'issue_inspection', 'allocation_review', 'attribution', 'behavior_draft',
                              'cli_auth_probe', 'model_probe', 'nested_discovery_probe')),
      provider              TEXT NOT NULL CHECK (provider IN ('anthropic', 'openai', 'moonshot')),
      model                 TEXT NOT NULL,
      effort                TEXT,
      fragments             INTEGER CHECK ((use = 'translation') = (fragments IS NOT NULL)),
      input_tokens          INTEGER NOT NULL,
      output_tokens         INTEGER NOT NULL,
      cache_read_tokens     INTEGER NOT NULL,
      cache_creation_tokens INTEGER NOT NULL,
      estimated_cost_usd    REAL,
      model_swaps           TEXT NOT NULL,
      refusals              TEXT NOT NULL,
      created_at            TEXT NOT NULL
    );

    -- the merge dial's auto_if_ci_green queue (issue #11): a completed
    -- low-risk task's just-opened PR, awaiting the CI poll to merge it
    -- unattended. Removed once resolved (merged or closed, the landing
    -- surface changed, or converted to a merge question such as on CI
    -- failure). A row stays while the landing gate is closed, while a
    -- catch-up with the protected branch is pending (ADR 0482), and while a
    -- PR-promotion question is open on the root — a risky task never lands
    -- here at all (it asks immediately instead, same as the escalate dial).
    CREATE TABLE IF NOT EXISTS pending_auto_merges (
      task_id   TEXT PRIMARY KEY REFERENCES tasks(id),
      pr_number INTEGER NOT NULL
    );

    -- worker の GitHub の verb の1呼び出し1行(ADR 0450 決定3)。events の外に置く —— get_current_task の history は
    -- events から組むので、ここに書いた呼び出しが history の行と二重に出ない。session_id はその session の
    -- task_picked_up の event id(slot の主、ADR 0353 決定1)で、session の worker_spawned はその後ろの1件。
    -- arguments は verb が受けた引数の JSON、detail は refused / failed の文(ok は NULL)。書き込みが届いた行だけが、書いた先の
    -- issue_repo(ADR 0378 決定4 の形)、作った・コメントした・直した issue の issue_number、コメントの comment_id、その url を持つ
    -- —— 読み手は今の宣言から導き直さずに引く(ADR 0430 決定1 の形: 書いた時点の repo を記録し、引き直さない)。gh の出力が読めなかった
    -- 書き込みは issue_repo(コメントなら issue_number も)だけを持つ。
    CREATE TABLE IF NOT EXISTS github_verb_calls (
      id           INTEGER PRIMARY KEY,
      task_id      TEXT NOT NULL REFERENCES tasks(id),
      session_id   INTEGER NOT NULL REFERENCES events(id),
      verb         TEXT NOT NULL,
      arguments    TEXT NOT NULL,
      outcome      TEXT NOT NULL CHECK (outcome IN ('ok', 'refused', 'failed')),
      detail       TEXT CHECK ((outcome = 'ok') = (detail IS NULL)),
      issue_repo   TEXT CHECK ((issue_repo IS NOT NULL) = (outcome = 'ok' AND verb IN ('gh_issue_create', 'gh_issue_comment', 'gh_issue_edit'))),
      issue_number INTEGER CHECK (issue_number IS NULL OR issue_repo IS NOT NULL),
      comment_id   INTEGER CHECK (comment_id IS NULL OR verb = 'gh_issue_comment'),
      url          TEXT CHECK (url IS NULL OR issue_repo IS NOT NULL),
      created_at   TEXT NOT NULL,
      CHECK (verb = 'gh_issue_create' OR issue_repo IS NULL OR issue_number IS NOT NULL)
    );
    -- 代理 MCP の1呼び出し1行(ADR 0327 決定5)。session_id は github_verb_calls と同じくその session の task_picked_up の event id。
    -- 照合の後、上流へ送る前に書き、応答(response、上流の result の JSON の全文)か、応答の無い失敗の文(failure)を後から足す ——
    -- どちらも NULL の行は、送ったが結果を受け取っていない。
    CREATE TABLE IF NOT EXISTS proxied_mcp_calls (
      id         INTEGER PRIMARY KEY,
      task_id    TEXT NOT NULL REFERENCES tasks(id),
      session_id INTEGER NOT NULL REFERENCES events(id),
      server     TEXT NOT NULL,
      tool       TEXT NOT NULL,
      arguments  TEXT NOT NULL,
      response   TEXT,
      failure    TEXT CHECK (failure IS NULL OR response IS NULL),
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS proxied_mcp_calls_task ON proxied_mcp_calls (task_id);
    -- 盤面の sandbox の verb の1呼び出し1行(ADR 0556、spec #5841「記録」)。session_id と detail は github_verb_calls と同じ。created_at は
    -- 呼ばれた時刻で、duration_ms はそこから答えが決まるまで。
    CREATE TABLE IF NOT EXISTS board_sandbox_calls (
      id          INTEGER PRIMARY KEY,
      task_id     TEXT NOT NULL REFERENCES tasks(id),
      session_id  INTEGER NOT NULL REFERENCES events(id),
      verb        TEXT NOT NULL,
      arguments   TEXT NOT NULL,
      outcome     TEXT NOT NULL CHECK (outcome IN ('ok', 'refused', 'failed')),
      detail      TEXT CHECK ((outcome = 'ok') = (detail IS NULL)),
      duration_ms INTEGER NOT NULL,
      created_at  TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS board_sandbox_calls_task ON board_sandbox_calls (task_id);
    -- ブラウザの verb が答えた時に見えていたページ(行き先)。ページを見せない呼び出しには行が無い。
    CREATE TABLE IF NOT EXISTS board_sandbox_pages (
      call_id INTEGER PRIMARY KEY REFERENCES board_sandbox_calls(id),
      url     TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS github_comment_edits (
      call_id INTEGER PRIMARY KEY REFERENCES github_verb_calls(id),
      edited_at TEXT NOT NULL,
      body_hash TEXT NOT NULL
    );
    -- gh_issue_edit が直した欄の1つ1行(ADR 0495 決定3・7)。タイトルと本文は GitHub の編集の時刻と文の hash、label は小文字の名前と、直す前に
    -- 見えていたその label の最後の event の id(無ければ NULL)で、GitHub の今の版の書き手と合わせる。failure は、同じ呼び出しの別の欄が
    -- 届いた後にこの欄が書けなかった理由。label の欄は書けなかったものも label 1つ1行。
    CREATE TABLE IF NOT EXISTS github_issue_edits (
      id                INTEGER PRIMARY KEY,
      call_id           INTEGER NOT NULL REFERENCES github_verb_calls(id),
      field             TEXT NOT NULL CHECK (field IN ('title', 'body', 'add_label', 'remove_label')),
      label             TEXT,
      previous_event_id INTEGER,
      edited_at         TEXT,
      text_hash         TEXT,
      failure           TEXT,
      CHECK (failure IS NOT NULL OR (field IN ('title', 'body')) = (label IS NULL)),
      CHECK (failure IS NOT NULL OR (field IN ('title', 'body')) = (edited_at IS NOT NULL AND text_hash IS NOT NULL))
    );
    CREATE INDEX IF NOT EXISTS github_issue_edits_call ON github_issue_edits (call_id);
    CREATE INDEX IF NOT EXISTS github_verb_calls_task ON github_verb_calls (task_id);
    CREATE INDEX IF NOT EXISTS github_verb_calls_issue_writes ON github_verb_calls (issue_repo, issue_number) WHERE issue_number IS NOT NULL;

    -- 呼び出しが触れた依存の edge の1本1行(ADR 0495 決定6)。waiting_issue が blocking_issue を待ち、どちらも呼び出しの行の issue_repo の
    -- issue。failure は盤面が edge を確かめられなかった理由で、timeout も含む(その edge は GitHub に
    -- 届いていることがある)。確かめられた edge は NULL。起票の番号が読めなかった呼び出しでは、その側が NULL。
    CREATE TABLE IF NOT EXISTS github_verb_dependencies (
      addition_event_id TEXT,
      removal_attempted INTEGER NOT NULL DEFAULT 0,
      id             INTEGER PRIMARY KEY,
      call_id        INTEGER NOT NULL REFERENCES github_verb_calls(id),
      waiting_issue  INTEGER,
      blocking_issue INTEGER,
      action         TEXT NOT NULL CHECK (action IN ('add', 'remove')),
      failure        TEXT,
      CHECK (waiting_issue IS NOT NULL OR blocking_issue IS NOT NULL),
      CHECK (failure IS NOT NULL OR (waiting_issue IS NOT NULL AND blocking_issue IS NOT NULL))
    );

    CREATE INDEX IF NOT EXISTS github_verb_dependencies_call ON github_verb_dependencies (call_id);
    CREATE INDEX IF NOT EXISTS github_dependency_pair ON github_verb_dependencies(waiting_issue, blocking_issue, id);

    -- Precedent(前例)の派生索引 — 盤面の記録(events + worker transcript)から
    -- 投影した Episode(ADR 0083 決定8 / 追記 2、issue #356)。記録が正本なので
    -- この3表は何度でも作り直せ、削除・修正は投影のやり直しでしかない。
    -- 同一性キーは worker session を開いた worker_spawned の event id で、
    -- 投影器の版と対で一意 — 版を上げれば同じ session を読み直せる。
    CREATE TABLE IF NOT EXISTS episodes (
      id                      INTEGER PRIMARY KEY,
      worker_spawned_event_id INTEGER NOT NULL,
      extractor_version       TEXT NOT NULL,
      task_id                 TEXT NOT NULL REFERENCES tasks(id),
      -- 引き口 (workspace, agent) の2列。workspace は tasks 行、agent は
      -- worker_spawned の actor_id(実際に起こされた agent — ADR 0012)。
      workspace               TEXT,
      agent                   TEXT NOT NULL,
      registry_commit         TEXT,
      definition_version      TEXT,
      -- transcript を書いた CLI の版(Claude は init 行、Codex は worker_spawned.cli_version)。未知行の増減が投影器の変更か
      -- CLI の変更かを分ける唯一の手がかり(ADR 0083 追記 2 決定7)。
      cli_version             TEXT,
      exit_code               INTEGER,
      signal                  TEXT,
      -- session 単位の消費の正本への参照。トークンは写さない(ADR 0083 追記 2)。
      worker_exited_event_id  INTEGER,
      -- 欠測統計3値 + 未知の内訳(JSON)。内訳は可変キーの集計なので1列。
      lines                   TEXT NOT NULL,
      unrecognized_format     INTEGER NOT NULL DEFAULT 0 CHECK (unrecognized_format IN (0, 1)),
      -- worker が見た skill の集合(JSON の名前の列。Claude は init 行 —— ADR 0325 決定2、Codex は spawn 記録の permitted —— ADR 0337 決定4)
      skills_seen             TEXT NOT NULL DEFAULT '[]',
      UNIQUE (worker_spawned_event_id, extractor_version)
    );

    -- skill の呼び出し1回 = 1行(ADR 0325 決定3)。届いた文は写さず、それを持つ行を参照する —— Claude は文を渡した合成 user 行の uuid、
    -- Codex は許した path を command に含む完了・exit 0 の command_execution の item id(ADR 0340 決定1・4)。
    -- transcript_ref が null = その行が stream に無い呼び出し(Claude の subagent の呼び出しなど)。
    CREATE TABLE IF NOT EXISTS episode_skill_calls (
      episode_id      INTEGER NOT NULL REFERENCES episodes(id),
      seq             INTEGER NOT NULL,
      position        INTEGER NOT NULL,
      name            TEXT NOT NULL,
      transcript_ref  TEXT,
      subagent        INTEGER NOT NULL CHECK (subagent IN (0, 1)),
      PRIMARY KEY (episode_id, seq)
    );

    -- 行動列: tool 呼び出し1回 = 1行。トークン欄を持たないのは、assistant 行の
    -- usage が message 開始時のスナップショットであって行動単位の消費ではない
    -- ため(ADR 0083 追記 2、実測)。本文は写さず transcript 行を参照する。
    CREATE TABLE IF NOT EXISTS episode_actions (
      episode_id      INTEGER NOT NULL REFERENCES episodes(id),
      idx             INTEGER NOT NULL,
      tool            TEXT NOT NULL,
      -- 抽出表に載っていない tool は null = 「引数を抽出しない」であって欠測ではない
      args            TEXT,
      failed          INTEGER NOT NULL CHECK (failed IN (0, 1)),
      transcript_ref  TEXT NOT NULL,
      tool_use_id     TEXT NOT NULL,
      subagent        INTEGER NOT NULL CHECK (subagent IN (0, 1)),
      -- subagent 起動行にだけ付く、その subagent 自身の消費(合算外の観測)
      subagent_usage  TEXT,
      PRIMARY KEY (episode_id, idx)
    );

    -- 行動列の中に位置を持つ注釈。decision は軸ではなくマーカーで(ADR 0083 追記)、
    -- 構造マーカーは compaction / commit の2つ(追記 2 決定5 / ADR 0514 決定1)。memory は
    -- pull event の id を完全一致で結ぶ記憶の機械記録(決定10 / spec #586 D)。note はメモ(ADR 0551)。
    -- position が null = 結べなかった decision — 消さずに欠測理由を持って残る。
    CREATE TABLE IF NOT EXISTS episode_markers (
      episode_id      INTEGER NOT NULL REFERENCES episodes(id),
      seq             INTEGER NOT NULL,
      kind            TEXT NOT NULL CHECK (kind IN ('decision', 'compaction', 'commit', 'memory', 'memory_write', 'note')),
      position        INTEGER,
      event_id        INTEGER,
      missing_reason  TEXT CHECK (missing_reason IN ('no_event_id', 'unmatched')),
      transcript_ref  TEXT,
      PRIMARY KEY (episode_id, seq)
    );

    -- 学習器の shadow 行(ADR 0110 決定4 / spec #541): work task の pickup ごとに
    -- 「学習器ならこう選ぶ / selector が実際に選んだ / 出所」を1行。選択には
    -- 介入せず、routing meta-review が乖離を読むための記録である。セルは
    -- 実行設定の形 (provider, model, effort) の JSON —— spawn 前に書く
    -- ので worker_spawned の id は持てず、task_id と時刻で session に並ぶ。
    -- source: selector の出所 {tier, provider}(worker_spawned.source と同じ綴り ——
    -- spawn に辿り着かなかった pickup でも読めるようここにも持つ)。
    -- basis: prior = 候補のどれにも観測も種も無く表そのまま / data = 本番の観測か種のある候補がある(推薦が表と同じでもよい)。
    -- record_recommended / record_actual: 推薦したセル / 走ったセルの、その pickup の推薦が数えた実績の JSON
    -- {board: {accepted, rejected}, workspace: {accepted, rejected}, seed: {kind, event_id} | null}(本番の観測だけで疑似観測を
    -- 含まない、書いた時点の値で数え直さない。seed はそのセル・その段の種 —— ADR 0273 決定7)。
    -- candidates: 除外を当てた後の候補の行数 —— 1 なら推薦は必ず表と一致する(ADR 0181 決定5)。
    -- event_watermark: この行が乗る pickup の task_picked_up の id(書き手が結ぶ、ADR 0319 決定1)。同じ task の、この id より後で次の task_picked_up より前の
    -- 最初の worker_spawned がこの pickup の session(次の pickup が無ければ上限無し、ADR 0316 決定4 Status 追記)。meta-review の watermark とも同じ軸で比べられる(時刻は Clock の同時刻で並ばない)。
    -- Interview の対象(GLOSSARY.md「Interview」/ ADR 0199 決定2・3 / ADR 0273 決定6): interview root が持つ (provider, model, effort) の一覧。
    -- 表の行でなくてよく、価格を持たない。effort の NULL は「無い」という値(ADR 0218 決定5)。段は root の tier_id(測る段)。
    CREATE TABLE IF NOT EXISTS interview_targets (
      id       INTEGER PRIMARY KEY,
      task_id  TEXT NOT NULL REFERENCES tasks(id),
      provider TEXT NOT NULL,
      model    TEXT NOT NULL,
      effort   TEXT
    );
    -- ADR 0451 決定2: 盤面の扉が issue に投稿したコメントの id —— App の名義の文を人間の文と引く記録。issue_repo は tasks.issue_repo と同じ形
    CREATE TABLE IF NOT EXISTS door_issue_comments (
      issue_repo   TEXT NOT NULL,
      issue_number INTEGER NOT NULL,
      comment_id   INTEGER NOT NULL,
      at           TEXT NOT NULL,
      PRIMARY KEY (issue_repo, issue_number, comment_id)
    );
    -- ADR 0546 決定5: 盤面が issue に付けた状態の label の記録。付ける前に書き、外した後に消す。applied は GitHub が受けたと確かめた印 ——
    -- 付けた直後に落ちた盤面にも、付けたかもしれない label の行が残る。issue_repo は tasks.issue_repo と同じ形
    CREATE TABLE IF NOT EXISTS issue_state_labels (
      issue_repo   TEXT NOT NULL,
      issue_number INTEGER NOT NULL,
      label        TEXT NOT NULL,
      workspace    TEXT NOT NULL,
      applied      INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (issue_repo, issue_number, label)
    );
    -- ADR 0454 決定1・2: 指示の file の版を書いた commit の信頼。保守役の記録はその task と祖先の門、および purely-local の取り込みで効く。
    CREATE TABLE IF NOT EXISTS instruction_trust (
      workspace TEXT NOT NULL,
      path      TEXT NOT NULL,
      writer_commit TEXT NOT NULL,
      kind      TEXT NOT NULL CHECK (kind IN ('approved', 'human', 'maintainer')),
      source_id TEXT NOT NULL REFERENCES tasks(id),
      at        TEXT NOT NULL,
      PRIMARY KEY (workspace, path, writer_commit, kind, source_id)
    );
    -- ADR 0454 決定4: 親の書き手を運べる merge は盤面が作ったものだけ。
    CREATE TABLE IF NOT EXISTS board_merges (
      workspace TEXT NOT NULL,
      sha       TEXT NOT NULL,
      PRIMARY KEY (workspace, sha)
    );
    -- ADR 0448 決定4: 同じ tree に戻す commit でも、指定した path の版は盤面が書いたと記録する。
    CREATE TABLE IF NOT EXISTS board_instruction_reverts (
      workspace TEXT NOT NULL,
      path      TEXT NOT NULL,
      sha       TEXT NOT NULL,
      PRIMARY KEY (workspace, path, sha)
    );
    -- Interview の登録の欄(ADR 0273 決定9): 仮説(必須)・測る仕事(任意)・根拠の task の id の JSON 配列。root の envelope が構造で読む。
    CREATE TABLE IF NOT EXISTS interviews (
      task_id       TEXT PRIMARY KEY REFERENCES tasks(id),
      hypothesis    TEXT NOT NULL CHECK (hypothesis <> ''),
      measured_work TEXT,
      evidence_task_ids TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS learner_shadow (
      id               INTEGER PRIMARY KEY,
      task_id          TEXT NOT NULL REFERENCES tasks(id),
      derivation_version INTEGER NOT NULL,
      cell_recommended TEXT NOT NULL,
      cell_actual      TEXT NOT NULL,
      source           TEXT NOT NULL,
      basis            TEXT NOT NULL CHECK (basis IN ('prior', 'data')),
      record_recommended TEXT NOT NULL,
      record_actual    TEXT NOT NULL,
      candidates       INTEGER NOT NULL,
      event_watermark  INTEGER NOT NULL,
      created_at       TEXT NOT NULL
    );

    -- Memory のエントリ(ADR 0083 / spec #586 A)。正本は memory_entry_created /
    -- memory_entry_invalidated の events で、この表はそれと同じ transaction で
    -- 維持する投影(memory.ts)。id = 作成 event の id。削除は無く、無効化は
    -- 理由コード(cause.ts の語彙の3つ + superseded / path_moved)と後継 id の列。
    -- version = 承認 event の id(Knowledge は作成 event の id、candidate は NULL)。
    -- 時刻・回数・重みの列は持たない(時刻は events)。
    CREATE TABLE IF NOT EXISTS memory_entries (
      id                  INTEGER PRIMARY KEY,
      kind                TEXT NOT NULL CHECK (kind IN ('knowledge', 'behavior', 'definition', 'exemplar')),
      state               TEXT NOT NULL CHECK (state IN ('candidate', 'approved')),
      scope               TEXT,
      path                TEXT NOT NULL,
      title               TEXT NOT NULL,
      text                TEXT NOT NULL,
      original_title      TEXT,
      original_text       TEXT,
      original_language   TEXT,
      addressee           TEXT,
      -- Exemplar の注釈 list(JSON、ADR 0153)。他の種別は NULL
      annotations         TEXT,
      -- 出所の参照の型。source_kind は誰が保証しているかの3値で、書いた時点で決めて変えない(ADR 0449 決定2)
      source_type         TEXT NOT NULL CHECK (source_type IN ('event', 'commit', 'decision')),
      source_ref          TEXT NOT NULL,
      -- ADR 0484 決定2・5: commit 出所を解いた宣言の記録。旧い出所と commit 以外の出所は NULL。
      source_declared_repo   TEXT,
      source_declared_commit TEXT,
      source_kind         TEXT NOT NULL CHECK (source_kind IN ('human', 'record', 'inference')),
      author_activity     TEXT NOT NULL CHECK (author_activity IN ('worker_verb', 'human', 'rca', 'meta_review', 'board')),
      author              TEXT NOT NULL,
      version             INTEGER,
      invalidation_reason TEXT CHECK (invalidation_reason IN ('superseded', 'path_moved', 'capability', 'environment', 'requirement_change', 'rejected')),
      successor_id        INTEGER REFERENCES memory_entries(id),
      -- ADR 0435 決定1: the repo of the declaration a workspace entry was written for (recordedForm), never rewritten but by a carry-over.
      -- NULL is a whole-board entry (never compared), a row written before the record, or a repo-less declaration's row, which
      -- carries declared_commit instead. A workspace row with neither has no record and disagrees with every declaration.
      declared_repo       TEXT,
      -- ADR 0435 決定2: under a repo-less declaration, the protected-branch commit the entry was written at, instead of declared_repo.
      declared_commit     TEXT
    );

    -- Memory の全文索引(spec #586 B)。rowid = エントリ id。CJK bigram の前処理を
    -- 通した文字列を持つので external-content にはできず、エントリ表と同じ
    -- transaction で書く投影(memory.ts)。
    ${MEMORY_FTS_DDL.replace("CREATE VIRTUAL TABLE", "CREATE VIRTUAL TABLE IF NOT EXISTS")};

    -- 索引の版(tokenizer id + 前処理の版)。1行。boot で今の版と照合し、違えば
    -- events から索引を作り直す(memory.ts の ensureMemoryIndex)。
    CREATE TABLE IF NOT EXISTS memory_index_version (
      id                 INTEGER PRIMARY KEY CHECK (id = 1),
      tokenizer          TEXT NOT NULL,
      preprocess_version TEXT NOT NULL
    );
    INSERT OR IGNORE INTO memory_index_version (id, tokenizer, preprocess_version)
      VALUES (1, '${MEMORY_FTS_TOKENIZER.replaceAll("'", "''")}', '${MEMORY_PREPROCESS_VERSION}');

    -- Memory の盤面設定(1行、spec #586 C / issue #592): spawn 注入のトークン上限。
    -- 行が無い / NULL = 未設定 = コードの既定(2,000)。settings タブと管理MCP が書く。
    CREATE TABLE IF NOT EXISTS memory_defaults (
      id                  INTEGER PRIMARY KEY CHECK (id = 1),
      injection_token_cap INTEGER CHECK (injection_token_cap > 0)
    );

    -- 周期 meta-review の盤面設定(1行、issue #618 / #924): 全主題に共通の間隔の下限(日)。
    -- 行が無い / NULL = 未設定 = コードの既定(7)。settings タブと管理MCP が書く。
    CREATE TABLE IF NOT EXISTS meta_review_defaults (
      id          INTEGER PRIMARY KEY CHECK (id = 1),
      period_days INTEGER CHECK (period_days > 0)
    );

    -- append-only is enforced by structure, not convention
    CREATE TRIGGER IF NOT EXISTS events_no_update BEFORE UPDATE ON events
      BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
    CREATE TRIGGER IF NOT EXISTS events_no_delete BEFORE DELETE ON events
      BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
    -- ADR 0304: no writer moves a settled task to another status. Hitting this is a bug of the board, so it stays a plain SQLite error
    CREATE TRIGGER IF NOT EXISTS tasks_settled_status_kept BEFORE UPDATE OF status ON tasks
      WHEN OLD.status IN ('done', 'cancelled') AND NEW.status <> OLD.status
      BEGIN SELECT RAISE(ABORT, 'a settled task never changes its status'); END;
  `);
  // 種の表からの初期化は**一度だけ**(ADR 0110 決定3: 以後は DB が正本)。
  // 行ごとの INSERT OR IGNORE にしないのは、運用者が消した行が再オープンの
  // たびに生え直すのが「正本は DB」と矛盾するためである。
  if (seedExecutionSettings) {
    const tierId = liveTierId("?");
    const insertTier = db.prepare("INSERT INTO tiers (name, description, position) VALUES (?, ?, ?)");
    SEED_TIERS.forEach((tier, position) => insertTier.run(tier.name, tier.description, position));
    const insert = db.prepare(
      `INSERT INTO execution_settings (provider, tier_id, model, effort, price_in, price_out) VALUES (?, ${tierId}, ?, ?, ?, ?)`,
    );
    for (const row of SEED_EXECUTION_SETTINGS) {
      insert.run(row.provider, row.tier, row.model, row.effort, row.price_in, row.price_out);
    }
    db.prepare(`INSERT INTO execution_defaults (id, default_tier_id, judgement_tier_id) VALUES (1, ${tierId}, ${tierId})`).run(
      SEED_BOARD_TIERS.default_tier,
      SEED_BOARD_TIERS.judgement_tier,
    );
  }
}

export class BoardSchemaMismatchError extends Error {
  constructor(differences: string[]) {
    super([
      "Board DB schema differs from the code.",
      ...differences,
      "Keep the board stopped and convert the DB manually, or move it aside and start fresh. A fresh DB loses board records and settings.",
    ].join("\n"));
    this.name = "BoardSchemaMismatchError";
  }
}

type SchemaObject = { type: string; name: string; tbl_name: string; sql: string };

function schemaObjects(db: Db): SchemaObject[] {
  return db.prepare(`
    SELECT type, name, tbl_name, sql FROM sqlite_master
    WHERE type IN ('table', 'trigger', 'index') AND sql IS NOT NULL
      AND name NOT GLOB 'sqlite_*'
      AND tbl_name NOT IN ('memory_fts', 'memory_fts_data', 'memory_fts_idx', 'memory_fts_content', 'memory_fts_docsize', 'memory_fts_config')
  `).all() as SchemaObject[];
}

// ADR 0533 決定2: split only at table-level commas, keeping literals and nested CHECKs intact.
function definitions(object: SchemaObject): Set<string> {
  const tokens = object.sql.match(/'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?\*\/|\w+|[^\s\w]/g)!
    .filter(token => !token.startsWith("--") && !token.startsWith("/*"))
    .map(token => token.replace(/^(?:"(\w+)"|`(\w+)`|\[(\w+)\])$/, "$1$2$3"));
  if (object.type !== "table") return new Set([tokens.join(" ")]);

  const parts = new Set<string>();
  const close = tokens.lastIndexOf(")");
  let start = tokens.indexOf("(") + 1;
  let depth = 0;
  for (let i = start; i <= close; i++) {
    const token = tokens[i];
    if (i === close || (token === "," && depth === 0)) {
      parts.add(tokens.slice(start, i).join(" "));
      start = i + 1;
    } else if (token === "(") depth++;
    else if (token === ")") depth--;
  }
  if (close + 1 < tokens.length) parts.add(tokens.slice(close + 1).join(" "));
  return parts;
}

function currentSchema(): SchemaObject[] {
  const fresh = new Database(":memory:");
  try {
    initializeDb(fresh);
    return schemaObjects(fresh);
  } finally {
    fresh.close();
  }
}

function checkBoardSchema(db: Db): void {
  const kept = schemaObjects(db);
  if (!kept.length) return;
  const expected = currentSchema();
  const tables = new Set(expected.filter(o => o.type === "table").map(o => o.name));
  const differences: string[] = [];
  for (const object of kept) {
    const match = expected.find(o => o.type === object.type && o.name.toLowerCase() === object.name.toLowerCase());
    // ADR 0533 決定2: IF NOT EXISTS skips a name taken on any table, so a match counts wherever it is attached.
    if (!match && !tables.has(object.tbl_name.toLowerCase())) continue;
    const code = match ? definitions(match) : new Set<string>();
    const actual = definitions(object);
    for (const part of code) {
      if (!actual.has(part)) differences.push(`${match!.tbl_name}: code only ${part}`);
    }
    for (const part of actual) {
      if (!code.has(part)) differences.push(`${object.tbl_name}: DB only ${part}`);
    }
  }
  if (differences.length) throw new BoardSchemaMismatchError(differences);
}
