import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type Db, openDb } from "../src/db.js";
import { appendEvent, listEvents } from "../src/events.js";
import { GitHubAuth } from "../src/github-auth.js";
import { quarantineChecks } from "../src/human-verbs.js";
import { settledByObservation } from "../src/landing.js";
import { gonePlaceReason, namePickupPredicates, taskRoomPickupPredicates } from "../src/pickup-predicates.js";
import {
  cancelGateStops,
  openQuarantineQuestion,
  parseTableRowEffortValue,
  QUARANTINES,
  type QuarantineKind,
  quarantineUnlessClear,
  registerQuarantine,
  tableRowEffortValue,
} from "../src/quarantine.js";
import { pickupExclusions } from "../src/scheduler.js";
import { cancelTaskDirectly, completeTask, getTask, interviewRoomPath, listBoard, nextSlotTask, registerTask } from "../src/tasks.js";
import { issuedToken, startFakeBroker } from "./fake-broker.js";
import { FakeClock, FakeGitHubClient } from "./fakes.js";
import { GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WEBUI, makeRemoteBackedWorkspace, openTestInterviewCheckout, openTestInterviewRoom, poseAccepted, shimGit, WORK_COMPLETION } from "./harness.js";
import { tempDir } from "./temp-dir.js";

/** Quarantine の種類の表(ADR 0137 決定1・2)。行を総なめにするので、1行足せば
 *  このテストも足した行について同じことを述べる —— 足すのは下の見本の値だけである。 */

const NOW = new Date("2026-09-21T00:00:00.000Z");
/** 回答の検査が書く記録の時刻 —— 盤面のほかの記録と同じ NOW。 */
const boardClock = new FakeClock();
await boardClock.advance(NOW.getTime());
/** 消えた出題前の面接室の出口の句(spec #3273 text B12)。出題済みの面接室の項には出ない —— 選択肢の説明(本文、text B1)は面接室の名前に常に出る。 */
const GONE_ROOM_EMPTY_EXIT = "answer `run with an empty room` to have the board re-create it empty";

/** 値を持つ種類は別の値を2つ、持たない種類(盤面全体で資源の名が無い)は null だけ、値が鍵でない種類(取り分の停止)は値を1つだけ。 */
const SAMPLE: Record<QuarantineKind, readonly [string, string?] | readonly [null]> = {
  workspace: ["sandbox", "other"],
  agent: ["deckhand", "bosun"],
  providerAuth: ["anthropic", "openai"],
  harnessContainment: ["claude-code", "codex"],
  harnessContainmentUnobservable: ["claude-code", "codex"],
  workerMcpReachability: ["claude-code", "codex"],
  proxiedServer: ["blender", "docs"],
  workspaceContainment: ["claude-code/sandbox", "codex/sandbox"],
  skillInjection: ['["deckhand","sandbox"]', '["deckhand","other"]'],
  workspaceDeclaration: ['["deckhand","sandbox"]', '["bosun","sandbox"]'],
  containment: [null],
  failedTeardown: ["task-1", "task-2"],
  unclosedSession: ["7", "8"],
  registryUnreadable: [null],
  recordContainer: [null],
  workerAllotment: ['{"unit":"board_call","resource":"memory","amount":536870912}'],
  pollFailure: [null],
  issueExpansion: [null],
  prReadFailure: ["acme/sandbox", "acme/other"],
  ghVersion: [null],
  protectedBranchCi: [
    '{"workspace":"sandbox","repo":"acme/sandbox","branch":"main","commit":"c1","reason":"failure"}',
    '{"workspace":"other","repo":"acme/other","branch":"main","commit":"c1","reason":"failure"}',
  ],
  tableRow: ["anthropic/claude-opus-5", "moonshot/kimi-k3[1m]"],
  tableRowEffort: ["openai/gpt-5.5/max", "openai/gpt-5.5/xhigh"],
  interviewTarget: ["anthropic/claude-opus-4-6", "openai/gpt-5.4-mini"],
  interviewTargetEffort: ["openai/gpt-5.5/max", "openai/gpt-5.5/xhigh"],
};

const questions = (db: ReturnType<typeof openDb>) =>
  listBoard(db).filter((t) => t.type === "question");

describe.each(QUARANTINES.map((row) => row.kind))("Quarantine の種類 %s", (kind) => {
  const [value, other] = SAMPLE[kind];

  it("同じ (kind, value) の確認型 question は1枚で、開いている間の2度目の登録は何も足さない(ADR 0366 決定1)", () => {
    const db = openDb(":memory:");
    registerQuarantine(db, kind, value, "first cause", NOW);
    registerQuarantine(db, kind, value, "second cause", NOW);

    const [question, ...rest] = questions(db);
    expect(rest).toEqual([]);
    expect(question!.question_quarantine_kind).toBe(kind);
    expect(question!.question_quarantine_value).toBe(value);
    expect(openQuarantineQuestion(db, kind, value)?.id).toBe(question!.id);
    expect(listEvents(db, question!.id).map((e) => e.kind)).toEqual(["task_registered"]);
  });

  it.skipIf(other === undefined)("別の値は別の確認型 question になる", () => {
    const db = openDb(":memory:");
    registerQuarantine(db, kind, value, "cause", NOW);
    registerQuarantine(db, kind, other!, "cause", NOW);

    expect(questions(db).map((q) => q.question_quarantine_value)).toEqual([value, other]);
  });
});

it.each(["containment", "registryUnreadable"] as const)("%s は、開いていれば検査を撃たずに止まったと答え、開いていなければ検査が不成立のときだけ立てる", async (kind) => {
  const db = openDb(":memory:");
  let fired = 0;
  const passing = async () => (fired++, { available: true as const });
  const failing = async () => (fired++, { available: false as const, reason: "broken" });

  expect(await quarantineUnlessClear(db, kind, passing, () => NOW)).toBe(false);
  expect(questions(db)).toEqual([]);
  expect(await quarantineUnlessClear(db, kind, failing, () => NOW)).toBe(true);
  expect(questions(db)).toHaveLength(1);
  expect(await quarantineUnlessClear(db, kind, passing, () => NOW)).toBe(true);
  expect(fired).toBe(2);
});

/** 止まるタスクの写像(ADR 0137 決定6): 資源単位の行は、停止範囲の比べ方だけで直接 cancel の
 *  門に掛かる。assignee 群の値は resolver が agent 名へ写す(agent 名は自分自身)。 */
// 表の行(scope "row")はタスクを止めない —— selector が表から外す(ADR 0184 決定2、execution-setting の釘)
describe.each(QUARANTINES.filter((row) => row.scope === "workspace" || row.scope === "assignees"))("資源単位の種類 $kind", (row) => {
  /** 開いた確認の資源を使うタスクを1つ置き、表から導いた止める集合を返す。 */
  function openOverTask() {
    const db = openDb(":memory:");
    const value = SAMPLE[row.kind][0]!;
    const task = registerTask(
      db,
      {
        type: "work",
        title: "uses the quarantined resource",
        purpose: "p",
        completion_criteria: "c",
        ...(row.scope === "workspace" ? { workspace: value } : { assignee: "deckhand" }),
      },
      NOW,
      ...HUMAN_WEBUI,
    );
    registerQuarantine(db, row.kind, value, "cause", NOW);
    const stops = cancelGateStops(db, {
      providerAuth: () => ["deckhand"],
      harnessContainment: () => ["deckhand"],
      harnessContainmentUnobservable: () => ["deckhand"],
      workerMcpReachability: () => ["deckhand"],
      proxiedServer: () => ["deckhand"],
    });
    return { db, task, stops };
  }

  it("開いた確認が subtree のタスクの使う資源に立っている間、直接 cancel は拒まれる", () => {
    const { db, task, stops } = openOverTask();

    expect(() => cancelTaskDirectly(db, task, null, NOW, { quarantined: stops }, "webui")).toThrow(
      /open quarantine confirmation/,
    );
  });

  it("開いた確認が立っている間、その資源を使うタスクは pickup されない", () => {
    const { db, stops } = openOverTask();

    expect(nextSlotTask(db, "default-workspace", "deckhand", "auditor", stops)).toBeUndefined();
  });
});

/** entry 経路の除外(ADR 0110 決定3 / issue #788): 資源単位の行のうち「その Provider では
 *  走れない」を意味する種類は、開いた値から外す Provider の集合を `pickupExclusions` へ出す。 */
describe("pickupExclusions の quarantine 由来の Provider", () => {
  const excludedProviders = (db: Db) => pickupExclusions(db).map(({ provider }) => provider);

  it("providerAuth の開いた値は、その Provider だけを外す", () => {
    const db = openDb(":memory:");
    registerQuarantine(db, "providerAuth", "moonshot", "cause", NOW);

    expect(excludedProviders(db)).toEqual(["moonshot"]);
  });

  it("harnessContainment の開いた値は、その Harness を正準経路に持つ Provider だけを外す", () => {
    const db = openDb(":memory:");
    registerQuarantine(db, "harnessContainment", "claude-code", "cause", NOW);

    expect(excludedProviders(db)).toEqual(["anthropic", "moonshot"]);
  });

  it("workerMcpReachability の開いた値も、その Harness を正準経路に持つ Provider だけを外す —— 別の Harness の行は流れる(ADR 0331 決定7)", () => {
    const db = openDb(":memory:");
    registerQuarantine(db, "workerMcpReachability", "claude-code", "cause", NOW);

    expect(excludedProviders(db)).toEqual(["anthropic", "moonshot"]);
  });

  it.each(QUARANTINES.filter((row) => "excludesProviders" in row))(
    "行が $kind の外す Provider を持てば、開いた値の Provider が除外に現れる",
    (row) => {
      const db = openDb(":memory:");
      const value = SAMPLE[row.kind][0]!;
      registerQuarantine(db, row.kind, value, "cause", NOW);

      const excluded = row.excludesProviders([value]);
      expect(excluded).not.toEqual([]);
      expect(excludedProviders(db)).toEqual(expect.arrayContaining([...excluded]));
    },
  );

  it.each(QUARANTINES.filter((row) => !("excludesProviders" in row)).map((row) => row.kind))(
    "%s の開いた quarantine は除外を変えない",
    (kind) => {
      const db = openDb(":memory:");
      registerQuarantine(db, kind, SAMPLE[kind][0], "cause", NOW);

      expect(pickupExclusions(db)).toEqual([]);
    },
  );
});

it("封じ込めの観測不能の文面は、答えを得られなかった理由と、合格すれば自動で閉じることを言い、破れたとは言わない(ADR 0537 決定1)", () => {
  const { title, purpose } = QUARANTINES.find((r) => r.kind === "harnessContainmentUnobservable")!.prose("codex", "`codex --version` was ended before it answered");

  expect(purpose).toContain("`codex --version` was ended before it answered");
  expect(purpose).toContain("closes without an answer");
  expect(title + purpose).not.toMatch(/broken|breach|not established|repair/i);
});

describe("封じ込めの破れと観測不能は、1つの Harness で両方は開かない(ADR 0537 決定5)", () => {
  const unobservable = (db: Db, harness = "codex") => openQuarantineQuestion(db, "harnessContainmentUnobservable", harness);
  const breach = (db: Db) => openQuarantineQuestion(db, "harnessContainment", "codex");

  it("破れの question は、同じ Harness の観測不能の question を閉じて立ち、閉じた記録は替わった先を名指して「解けた」と読めない", () => {
    const db = openDb(":memory:");
    for (const harness of ["codex", "claude-code"]) registerQuarantine(db, "harnessContainmentUnobservable", harness, "no answer", NOW);
    const closed = unobservable(db)!;

    registerQuarantine(db, "harnessContainment", "codex", "canary could write outside", NOW);

    expect(unobservable(db)).toBeUndefined();
    expect(unobservable(db, "claude-code")).toBeDefined();
    expect(listEvents(db, closed.id).at(-1)!.payload).toEqual({
      kind: "quarantine_replaced", quarantine: "harnessContainmentUnobservable", value: "codex", replacement_question_id: breach(db)!.id,
    });
    expect(settledByObservation(db, getTask(db, closed.id)!)).toBe("quarantine_replaced");
  });

  it("替わるのは1つの transaction —— 閉じた記録を書けなければ、破れの question も立たない", () => {
    const db = openDb(":memory:");
    registerQuarantine(db, "harnessContainmentUnobservable", "codex", "no answer", NOW);
    db.exec("CREATE TRIGGER fail_replaced BEFORE INSERT ON events WHEN NEW.kind = 'quarantine_replaced' BEGIN SELECT RAISE(ABORT, 'event write failed'); END");

    expect(() => registerQuarantine(db, "harnessContainment", "codex", "canary could write outside", NOW)).toThrow("event write failed");

    expect(breach(db)).toBeUndefined();
    expect(unobservable(db)).toBeDefined();
  });

  it("破れの question が開いている間は、観測不能の question は立たない", () => {
    const db = openDb(":memory:");
    registerQuarantine(db, "harnessContainment", "codex", "canary could write outside", NOW);

    registerQuarantine(db, "harnessContainmentUnobservable", "codex", "no answer", NOW);

    expect(unobservable(db)).toBeUndefined();
    expect(breach(db)).toBeDefined();
  });
});

it("行の Quarantine の文面は原因を断言しない —— 退役とは言わない(ADR 0184 決定1)", () => {
  const row = QUARANTINES.find((r) => r.kind === "tableRow")!;
  expect(row.prose("anthropic/claude-opus-5", "cause").purpose).not.toMatch(/retire/i);
});

const TABLE_ROW = QUARANTINES.find((r) => r.kind === "tableRow")!;

it("404 の行の Quarantine の文面は、証拠の種類を渡しても渡さなくても変わらない(ADR 0184 決定1)", () => {
  const purpose =
    "R. The anthropic provider refused the model id `claude-opus-5` on this board — with this CLI version and this " +
    "account. The board does not know why. This row is out of pickup and Board calls while this stands; " +
    "other rows keep running.\n\nRepair one of two ways:\n\n" +
    "1. Fix the table: in the settings tab, change this row's model or delete the row. This question then closes on its own.\n" +
    "2. If the model id is right, update tidepool or restore the account, then answer — the board checks this model id " +
    "again before it accepts the answer.";
  expect(TABLE_ROW.prose("anthropic/claude-opus-5", "R").purpose).toBe(purpose);
  expect(TABLE_ROW.prose("anthropic/claude-opus-5", "R", "api_404").purpose).toBe(purpose);
});

it.each(["anthropic/claude-opus-5", "openai/gpt-5.5", "moonshot/kimi-k2"])(
  "行の Quarantine の文面は Provider によらず CLI の手動更新を促さない —— 固定の版は盤面が持つ(ADR 0186 決定5): %s",
  (row) => {
    for (const evidence of [undefined, "api_404", "cli_version_too_old"] as const) {
      expect(TABLE_ROW.prose(row, "R", evidence).purpose).not.toMatch(/update the CLI|claude update/i);
    }
  },
);

it("CLI の版の古さの行の Quarantine は原因を名指し、行の差し替えを先に、tidepool の更新を2番目に促す(ADR 0187 決定3)", () => {
  const { purpose, ...rest } = TABLE_ROW.prose("anthropic/claude-opus-5", "R", "cli_version_too_old");
  // タイトル・選択肢・推奨・completion criteria は 404 と同じ
  const { purpose: _, ...rest404 } = TABLE_ROW.prose("anthropic/claude-opus-5", "R", "api_404");
  expect(rest).toEqual(rest404);
  expect(purpose).toContain("This board's Claude Code CLI is older than this model requires");
  expect(purpose).toContain("1. Fix the table: in the settings tab");
  expect(purpose).toContain("2. To keep this row, update tidepool to a version that supports this model, then answer");
  // 運用者は固定の版を変えられない(ADR 0186 決定5)—— CLI の手動更新にも版の番号にも触れない
  expect(purpose).not.toMatch(/update the CLI|claude update/i);
  expect(purpose).not.toMatch(/\d+\.\d+\.\d+/);
});

it("行の effort の Quarantine の値は、model id に `/` があっても (provider, model, effort) に一意に戻る(ADR 0218 決定2)", () => {
  const row = { provider: "openai", model: "org/team/gpt-5.5", effort: "max" } as const;
  expect(tableRowEffortValue(row.provider, row.model, row.effort)).toBe("openai/org/team/gpt-5.5/max");
  expect(parseTableRowEffortValue(tableRowEffortValue(row.provider, row.model, row.effort))).toEqual(row);
  // effort「無い」の行(ADR 0218 決定5)も組が一意に戻る
  const noEffort = { provider: "anthropic", model: "claude-haiku-4-5-20251001", effort: null } as const;
  expect(parseTableRowEffortValue(tableRowEffortValue(noEffort.provider, noEffort.model, noEffort.effort))).toEqual(noEffort);
});

it("Quarantine の question は項目を0個で持てる(回答の道を持たない種類、ADR 0218 決定6)—— Quarantine でない question は持てない", () => {
  const db = openDb(":memory:");
  const zeroItems = { type: "question" as const, title: "t", purpose: "p", completion_criteria: "c", question: [] };
  const question = registerTask(db, { ...zeroItems, question_kind: { kind: "quarantine", quarantine: "tableRowEffort", value: "anthropic/claude-haiku-4-5/high" } }, NOW, ...HUMAN_WEBUI);
  expect(question.question_items).toEqual([]);
  expect(() => registerTask(db, zeroItems, NOW, ...HUMAN_WEBUI)).toThrow("a question carries 1 to 4 items");
});

describe("workspace の Quarantine の本文が予告する受理の検査", () => {
  const purposeFor = (db: ReturnType<typeof openDb>, name: string) => {
    registerQuarantine(db, "workspace", name, "the place broke", NOW);
    return getTask(db, openQuarantineQuestion(db, "workspace", name)!.id)!.purpose;
  };
  const interviewRoot = (db: ReturnType<typeof openDb>) =>
    registerTask(db, { type: "interview", title: "interview", hypothesis: "the targets write the parser", tier: "standard", interview_targets: [{ provider: "anthropic", model: "claude-opus-5-5", effort: "high" }] as never }, NOW, ...HUMAN_WEBUI);

  it("registry の workspace は、名前の解決と git の検査を予告する", () => {
    const purpose = purposeFor(openDb(":memory:"), "sandbox");
    expect(purpose).toContain('a workspace named "sandbox" is still configured');
    expect(purpose).toContain("git status --porcelain");
    expect(purpose).toContain("can be fetched");
    expect(purpose).toContain("can be checked out");
  });

  it("設定を持たない予告は main やローカル ref を決めつけず、実際の一覧は custom な保護ブランチと remote ref を名指す", () => {
    const db = openDb(":memory:");
    const purpose = purposeFor(db, "sandbox");
    const own = namePickupPredicates(db, "sandbox", { name: "sandbox", path: "/unused", branch: "trunk", repo: "https://github.com/acme/sandbox.git" }, "");
    expect(own.filter((p) => p.phase === "after-open").map((p) => p.describe)).toEqual([
      expect.stringContaining("`trunk` can be fetched"), expect.stringContaining("`refs/remotes/origin/trunk`"),
      expect.stringContaining("worker-withheld sections declared in `.tidepool/worker-instructions.yaml` on the protected branch `trunk`"),
      expect.stringContaining("no skill in `.tidepool/skills/` on the protected branch `trunk` has the same name as a checkout skill"),
    ]);
    const unknown = namePickupPredicates(db, "sandbox", { name: "sandbox", path: "" }, "");
    for (const predicate of unknown) expect(purpose).toContain(predicate.describe);
    expect(purpose).toContain("configured protected branch");
    expect(purpose).toContain("its remote-tracking ref");
    expect(purpose).not.toContain("`main`");
    db.close();
  });

  it("開いた event が無い面接室は、空の番地を作れることを予告し、repo の clean は予告しない(ADR 0329 決定4・5)", () => {
    const db = openDb(":memory:");
    const purpose = purposeFor(db, interviewRoot(db).id);
    expect(purpose).toContain("the board can create this interview room");
    expect(purpose).not.toContain("is still configured");
    expect(purpose).toContain("that directory is empty");
    expect(purpose).not.toContain("git status --porcelain");
  });

  it("repo のある面接室は、registry の名前の解決を除いた git の検査を予告する(ADR 0277 決定1)", () => {
    const db = openDb(":memory:");
    const root = interviewRoot(db);
    openTestInterviewRoom(db, root);
    const purpose = purposeFor(db, root.id);
    expect(purpose).not.toContain("is still configured");
    expect(purpose).not.toContain("the board can create this interview room");
    expect(purpose).toContain("git status --porcelain");
  }, GIT_FIXTURE_TEST_TIMEOUT);

  it("開いた event が残るのに在り処のディレクトリが無い面接室は、盤面が作り直さないことと出口を予告し、mkdir と git の検査を出さない(ADR 0277 追記 決定2)", () => {
    const db = openDb(":memory:");
    const root = interviewRoot(db);
    openTestInterviewRoom(db, root);
    const room = interviewRoomPath(db, root.id)!;
    rmSync(room, { recursive: true });
    const purpose = purposeFor(db, root.id);
    expect(purpose).toContain(`a git repository exists at the recorded room ${room}`);
    expect(purpose).toContain("the board does not recreate it");
    expect(purpose).not.toContain("the board can create this interview room");
    expect(purpose).not.toContain("git status --porcelain");
  }, GIT_FIXTURE_TEST_TIMEOUT);

  // 旧: 出口の1つは手で `git init` することだった(ADR 0329 決定5)。ADR 0373 決定11 の後は `run with an empty room` への回答
  it("開いた event が残り repo が無い面接室は、復元か開く task の cancel か `run with an empty room` で盤面に作り直させる出口を予告する(ADR 0329 決定5 / ADR 0373 決定11)", () => {
    const db = openDb(":memory:");
    const root = interviewRoot(db);
    openTestInterviewRoom(db, root);
    const room = interviewRoomPath(db, root.id)!;
    rmSync(join(room, ".git"), { recursive: true });
    const purpose = purposeFor(db, root.id);
    expect(purpose).not.toContain("the board can create this interview room");
    expect(purpose).toContain(
      `a git repository exists at the recorded room ${room} — the board does not recreate it: ` +
        `restore it there, cancel the Interview ${root.id}, or answer \`run with an empty room\` to have the board re-create it empty.`,
    );
  }, GIT_FIXTURE_TEST_TIMEOUT);
  // 旧: 受験者の checkout も記録された場所として「番地を作れる / repo がある」を予告した(ADR 0329 決定4)。ADR 0356 決定1・2 の後は受験者は
  // 面接室から作り直す task の checkout で走るので、受験者ごとに残る項は面接室から fetch するもの(タスクブランチ、無ければ出題の head)だけ
  // (ADR 0329 決定4 の Status 追記)。
  // 旧: 受験者が決着すると出題 head の検査を外し、空 repo の出口を戻した。ADR 0361 決定1 の後は読み手が出題の head を fetch するので、面接室の項として残る
  it("出題済みの名前は出題 head の検査を予告し、空 repo の出口は出さない —— 受験者の決着後も面接室の項として残り、受験者の項だけ外れる(ADR 0329 決定4・5 / ADR 0356 決定1 / ADR 0361 決定1)", () => {
    const db = openDb(":memory:");
    const root = interviewRoot(db);
    openTestInterviewRoom(db, root);
    const head = git(interviewRoomPath(db, root.id)!, "rev-parse", "HEAD");
    const [examinee] = poseAccepted(db, root, { title: "probe", probe: "solve it", completion_criteria: "solved", rubric: "correct" }, "auditor", NOW, "worker", head);

    const purpose = purposeFor(db, root.id);
    expect(purpose).toContain(examinee!.id);
    expect(purpose).not.toContain("examinee checkout");
    expect(purpose).toContain(head);
    expect(purpose).toContain("resolves in the interview room");
    expect(purpose).not.toContain(GONE_ROOM_EMPTY_EXIT);

    completeTask(db, examinee!, WORK_COMPLETION, "tako", NOW, "worker");
    const settled = QUARANTINES.find((row) => row.kind === "workspace")!.prose(root.id, "the place broke", undefined, db).purpose;
    expect(settled).not.toContain(examinee!.id);
    expect(settled).toContain(`the posed head ${head} resolves in the interview room`);
    expect(settled).not.toContain(GONE_ROOM_EMPTY_EXIT);
  }, GIT_FIXTURE_TEST_TIMEOUT);

  it("予告の項と解除の門の検査は名前の pickup の述語の一覧から導かれ、落ちた項が拒否の理由に入る(ADR 0329 追記 決定6)", async () => {
    const db = openDb(":memory:");
    const root = interviewRoot(db);
    openTestInterviewRoom(db, root);
    const room = interviewRoomPath(db, root.id)!;
    // 旧: 受験者の checkout の `.git` を gitfile にして落とした。ADR 0356 決定1 の後は受験者の項は面接室から fetch するもの
    // (ブランチが無ければ出題の head、ADR 0329 決定4 の Status 追記)だけなので、引けない head で落とす
    poseAccepted(db, root, { title: "probe", probe: "solve it", completion_criteria: "solved", rubric: "correct" }, "auditor", NOW, "worker", "0123456789abcdef0123456789abcdef01234567");

    const predicates = namePickupPredicates(db, root.id, { name: root.id, path: room }, "/never-created");
    const [own, openers] = [predicates.filter((p) => p.own), predicates.filter((p) => !p.own)];
    const describes = predicates.map((predicate) => predicate.describe);
    expect(own.filter((p) => p.phase === "after-open").map((p) => p.describe)).toEqual([
      expect.stringContaining("can be fetched"), expect.stringContaining("can be checked out"),
    ]);
    expect(openers.filter((p) => p.phase === "after-open")).toEqual([]);
    const items = purposeFor(db, root.id).split("\n").filter((line) => /^\d+\. /.test(line)).map((line) => line.replace(/^\d+\. /, ""));
    expect(items.filter((item) => describes.includes(item))).toEqual(describes);
    const failed = predicates.filter((predicate) => {
      if (predicate.phase !== "before-open") return false;
      const { check } = predicate;
      try {
        check();
        return false;
      } catch {
        return true;
      }
    });
    // 引けない head は受験者の項と面接室の項(ADR 0361 決定1)の両方で落ち、先に撃つ受験者の項が理由になる
    // (旧: 面接室の項が先だった。ADR 0386 決定4 の後は受験者を含む項が面接室の項より先)
    expect(failed.map((predicate) => predicate.describe)).toEqual([expect.stringContaining("posed head"), expect.stringContaining("posed head")]);
    await expect(quarantineChecks({ quarantineResolvers: {}, db, clock: boardClock }).workspace!(root.id, undefined, "webui")).rejects.toThrow(failed[0]!.describe);
  }, GIT_FIXTURE_TEST_TIMEOUT);

  it("受験者の (task, 面接室) の項は、面接室の repo が無ければ git の生のエラーでなく面接室が消えた理由で止まる", () => {
    const db = openDb(":memory:");
    const root = interviewRoot(db);
    openTestInterviewRoom(db, root);
    const room = interviewRoomPath(db, root.id)!;
    const [examinee] = poseAccepted(db, root, { title: "probe", probe: "solve it", completion_criteria: "solved", rubric: "correct" }, "auditor", NOW, "worker", git(room, "rev-parse", "HEAD"));
    rmSync(join(room, ".git"), { recursive: true });

    const posedHead = taskRoomPickupPredicates(db, [examinee!], root.id, "/never-created").find((p) => p.describe.includes("posed head"))!;
    expect(() => { if (posedHead.phase === "before-open") posedHead.check(); }).toThrow(gonePlaceReason(root.id, room));
  }, GIT_FIXTURE_TEST_TIMEOUT);

  // 旧: 受験者の記録済み checkout は解除の名前に掛かり、clean tree だけを外していた(ADR 0329 追記 決定6)。ADR 0356 決定1 の後は名前に掛かるのは面接室だけ
  it("解除の門は未決着の受験者の task の checkout を読まず、WIP が残っていても回答を受理する(ADR 0356 決定1)", async () => {
    const db = openDb(":memory:");
    const root = interviewRoot(db);
    openTestInterviewRoom(db, root);
    const [examinee] = poseAccepted(db, root, { title: "probe", probe: "solve it", completion_criteria: "solved", rubric: "correct" }, "auditor", NOW, "worker", git(interviewRoomPath(db, root.id)!, "rev-parse", "HEAD"));
    // 盤面の pickup は checkout を開く前に刻む —— 受理がやり直す解放の取り置きの鍵(ADR 0481 決定4)
    appendEvent(db, { taskId: examinee!.id, actorId: "deckhand", origin: "board", payload: { kind: "task_picked_up" }, at: NOW });
    const checkout = openTestInterviewCheckout(db, examinee!);
    writeFileSync(join(checkout, "wip.txt"), "uncommitted answer\n");

    await expect(quarantineChecks({ quarantineResolvers: {}, db, clock: boardClock }).workspace!(root.id, undefined, "webui")).resolves.toBeUndefined();
  }, GIT_FIXTURE_TEST_TIMEOUT);

});

it("GitHub workspace の解除は cached token を fresh に取り直して fetch し、通れば repo-access の修復を撃たない(ADR 0329 決定14)", async () => {
  const db = openDb(":memory:");
  const { workspace } = await makeRemoteBackedWorkspace("reef");
  git(workspace.path, "remote", "set-url", "origin", "https://github.com/acme/reef.git");
  await shimGit({ route: ["https://github.com/acme/reef.git", workspace.repo!] });
  workspace.repo = "https://github.com/acme/reef.git";
  const file = join(await tempDir("release-token-"), "token");
  writeFileSync(file, "test-user-token\n", { mode: 0o600 });
  const broker = await startFakeBroker(() => issuedToken("test-installation-token"));
  const auth = new GitHubAuth(file, broker.url);
  const github = new FakeGitHubClient();
  try {
    await auth.ensureToken("acme/reef");
    await quarantineChecks({ quarantineResolvers: {}, db, clock: boardClock, workspace, github, githubAuth: auth }).workspace!(workspace.name, undefined, "webui");

    expect(broker.requests.map((r) => r.repo)).toEqual(["acme/reef", "acme/reef"]);
    expect(github.repoAccessCalls).toBe(0);
  } finally {
    await broker.close();
    db.close();
  }
}, GIT_FIXTURE_TEST_TIMEOUT);
