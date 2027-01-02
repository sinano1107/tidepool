import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { BelongingMarkMismatchError } from "../src/belonging-mark.js";
import { BUNDLES, FAILED_READS, FAILURE_TABLE } from "../src/failure-table.js";
import { GhVersionError } from "../src/gh-cli-version.js";
import { CheckoutHostError, CheckoutUnreadableError, CopyOverLimitError, GitOutOfSpaceError, GitToolError, UnreadableRefError, WorktreeStatusError } from "../src/git.js";
import { RemoteLacksObjectError, RemoteSideError } from "../src/github-auth.js";
import { RemoteRepositoryMismatchError } from "../src/pickup-predicates.js";
import { InvalidAgentDefinitionError, UnknownAgentError } from "../src/registry.js";
import { RegistryUnreadableError } from "../src/registry-unreadable-error.js";
import type { NoReturnAncestor } from "../src/tasks.js";
import { RecordContainerError } from "../src/transcript-store.js";
import { failureFamilyOf, PickupGateError, settleFailure, tryRead, tryReadAsync } from "../src/unattended-failure.js";
import { WorkbenchGitError } from "../src/workbench.js";
import { WorkerGitCopyTimeoutError, WorkerTreeGitTimeoutError } from "../src/worker-tree-git-timeout.js";
import {
  DeclaredRepoMismatchError,
  FirstCaptureRefusedError,
  FirstCaptureRegistryReadError,
  NamedPlaceFetchError,
  NamedPlaceSideError,
  NoReturnLineageError,
  RefsMovedError,
  UnknownWorkspaceError,
  WorkspaceRepoMismatchError,
} from "../src/workspace.js";

const reef = { name: "reef", path: "/reef" };
const stop = { quarantine: "registryUnreadable" as const, value: null, reason: "the registry does not parse" };

/** A real instance per family, under its name in GLOSSARY.md「失敗の族」. */
const FAMILIES: Record<string, Error> = {
  "名前の場所の側の失敗": new NamedPlaceSideError("diverged"),
  "git の道具の失敗": new GitToolError("git failed"),
  "remote の側の失敗": new RemoteSideError("unreachable"),
  "host の失敗": new CheckoutHostError("no checkout"),
  "上限を超える写し": new CopyOverLimitError(1),
  "止まりを立て済みの失敗": new RegistryUnreadableError(stop),
  "動いた ref": new RefsMovedError("moved"),
  "drift": new UnknownWorkspaceError("reef"),
  "repo の食い違い": new DeclaredRepoMismatchError("another repo"),
  "宣言が覚えた repo と違う失敗": new WorkspaceRepoMismatchError("remembered another"),
  "gh の版の不一致": new GhVersionError("another gh"),
  "最初の撮りの確認に落ちた失敗": new FirstCaptureRefusedError(stop),
  "最初の撮りの確認で名前を引けなかった失敗": new FirstCaptureRegistryReadError(new Error("x")),
  "解決できない agent": new UnknownAgentError("tako"),
  "記録の器が書けない失敗": new RecordContainerError("task", "/logs", "EACCES"),
  "帰り先の無い系譜": new NoReturnLineageError({ id: "task" }, { ancestor: { id: "parent", title: "parent" }, kind: "deleted" } as NoReturnAncestor),
  "宣言と実態のずれ": new RemoteRepositoryMismatchError("origin points elsewhere"),
  "所属の印の食い違い": new BelongingMarkMismatchError("/reef", "home-b", "home-a"),
  "読めない checkout": new CheckoutUnreadableError("no repo"),
  "どの族にも属さない失敗": new TypeError("a board bug"),
};

type Stage = keyof typeof FAILURE_TABLE;

/** Where the entry the catches call sends `error`: the name of the hand it runs, or `passOn` when it rethrows the failure itself. */
function destination(stage: Stage, error: Error): string {
  const hands = new Proxy({}, { get: (_, name) => () => name }) as Parameters<typeof settleFailure<Stage, string>>[2];
  try {
    return settleFailure(stage, error, hands);
  } catch (thrown) {
    expect(thrown).toBe(error);
    return "passOn";
  }
}

function provenance(from: (typeof FAILURE_TABLE)["pickupGate"]["unclassified"]["from"]): string {
  switch (from.kind) {
    case "decided": return `決定 ${from.adr}`;
    case "copied": return `写し #${from.issue}`;
    case "lagging": return `遅れ ${from.adr} #${from.issue}`;
    case "unreached": return "届かない";
  }
}

const column = (stage: Stage) =>
  Object.entries(FAMILIES).map(([name, error]) => `${name}: ${destination(stage, error)}(${provenance(FAILURE_TABLE[stage][failureFamilyOf(error)].from)})`);

it("slot を握った後の pickup の門が受けた失敗の行き先と出所", () => {
  expect(column("pickupGate")).toEqual([
    "名前の場所の側の失敗: placeQuarantine(決定 0433 決定4)",
    "git の道具の失敗: guidedPlaceQuarantine(決定 0433 決定3)",
    "remote の側の失敗: waitForRemote(決定 0553 決定2)",
    "host の失敗: passOn(決定 0433 決定5)",
    "上限を超える写し: passOn(決定 0477 決定3)",
    "止まりを立て済みの失敗: passOn(決定 0444 決定3)",
    "動いた ref: placeQuarantine(決定 0443 決定3)",
    "drift: guidedPlaceQuarantine(写し #5099)",
    "repo の食い違い: passOn(届かない)",
    "宣言が覚えた repo と違う失敗: placeQuarantine(決定 0378 決定8)",
    "gh の版の不一致: passOn(届かない)",
    "最初の撮りの確認に落ちた失敗: passOn(届かない)",
    "最初の撮りの確認で名前を引けなかった失敗: passOn(届かない)",
    "解決できない agent: passOn(届かない)",
    "記録の器が書けない失敗: passOn(届かない)",
    "帰り先の無い系譜: passOn(届かない)",
    "宣言と実態のずれ: placeQuarantine(決定 0378 決定3)",
    "所属の印の食い違い: placeQuarantine(決定 0436 決定4)",
    "読めない checkout: passOn(届かない)",
    "どの族にも属さない失敗: passOn(決定 0433 決定2)",
  ]);
});

it("面接室を開く段は、名前の場所の側の失敗と git の道具の失敗だけで面接室を止める", () => {
  expectColumn("pickupRoom", "passOn", {
    "名前の場所の側の失敗": "placeQuarantine(決定 0433 決定4)",
    "git の道具の失敗": "placeQuarantine(決定 0433 決定3)",
    "host の失敗": "passOn(決定 0433 決定5)",
    "どの族にも属さない失敗": "passOn(決定 0433 決定2)",
  });
});

it("準備が受けた失敗の行き先と出所", () => {
  expect(column("pickupPreparation")).toEqual([
    "名前の場所の側の失敗: placeQuarantine(決定 0443)",
    "git の道具の失敗: guidedPlaceQuarantine(決定 0433 決定3)",
    "remote の側の失敗: waitForRemote(決定 0553 決定2)",
    "host の失敗: passOn(決定 0433 決定5)",
    "上限を超える写し: passOn(決定 0477 決定3)",
    "止まりを立て済みの失敗: passOn(決定 0444 決定3)",
    "動いた ref: placeQuarantine(決定 0351 決定2)",
    "drift: guidedPlaceQuarantine(写し #5099)",
    "repo の食い違い: passOn(決定 0419 決定2)",
    "宣言が覚えた repo と違う失敗: placeQuarantine(決定 0378 決定8)",
    "gh の版の不一致: passOn(届かない)",
    "最初の撮りの確認に落ちた失敗: raisedStop(決定 0373 決定13)",
    "最初の撮りの確認で名前を引けなかった失敗: passOn(写し #5099)",
    "解決できない agent: passOn(届かない)",
    "記録の器が書けない失敗: passOn(届かない)",
    "帰り先の無い系譜: passOn(決定 0421 決定3)",
    "宣言と実態のずれ: placeQuarantine(決定 0378 決定3)",
    "所属の印の食い違い: placeQuarantine(決定 0436 決定4)",
    "読めない checkout: passOn(届かない)",
    "どの族にも属さない失敗: passOn(決定 0433 決定2)",
  ]);
});

it("worker が走らなかった pickup の外側の catch が受けた失敗の行き先と出所", () => {
  expect(column("pickupNeverRan")).toEqual([
    "名前の場所の側の失敗: spawnFailed(写し #5099)",
    "git の道具の失敗: spawnFailed(写し #5099)",
    "remote の側の失敗: spawnFailed(届かない)",
    "host の失敗: spawnFailed(決定 0433 決定5)",
    "上限を超える写し: spawnFailed(決定 0477 決定3)",
    "止まりを立て済みの失敗: raisedStop(決定 0444 決定3)",
    "動いた ref: spawnFailed(届かない)",
    "drift: spawnFailed(写し #5099)",
    "repo の食い違い: repoDisagreement(決定 0419 決定2)",
    "宣言が覚えた repo と違う失敗: spawnFailed(写し #5099)",
    "gh の版の不一致: spawnFailed(届かない)",
    "最初の撮りの確認に落ちた失敗: spawnFailed(届かない)",
    "最初の撮りの確認で名前を引けなかった失敗: spawnFailed(写し #5099)",
    "解決できない agent: spawnFailed(届かない)",
    "記録の器が書けない失敗: recordContainerHalt(決定 0266 決定3)",
    "帰り先の無い系譜: noReturnFailure(決定 0421 決定3)",
    "宣言と実態のずれ: spawnFailed(写し #5099)",
    "所属の印の食い違い: spawnFailed(届かない)",
    "読めない checkout: spawnFailed(写し #5099)",
    "どの族にも属さない失敗: spawnFailed(決定 0433 決定2)",
  ]);
});

/** A stage's column: every family goes to `rest` and does not reach, except the ones `reached` names. */
const expectColumn = (stage: Stage, rest: string, reached: Record<string, string>) =>
  expect(column(stage)).toEqual(Object.keys(FAMILIES).map((name) => `${name}: ${reached[name] ?? `${rest}(届かない)`}`));

it.each<[Stage, string, Record<string, string>, string]>([
  ["pickupEntrance", "slot を握る前の pickup の入口の門", {
    "名前の場所の側の失敗": "guidedPlaceQuarantine(写し #5081)",
    "git の道具の失敗": "guidedPlaceQuarantine(写し #5081)",
    "host の失敗": "passOn(決定 0433 決定5)",
    "上限を超える写し": "passOn(決定 0477 決定3)",
    "止まりを立て済みの失敗": "passOn(決定 0444 決定4)",
    "drift": "guidedPlaceQuarantine(写し #5081)",
    "宣言が覚えた repo と違う失敗": "placeQuarantine(決定 0378 決定8)",
    "宣言と実態のずれ": "placeQuarantine(決定 0378 決定3)",
    "所属の印の食い違い": "placeQuarantine(決定 0436 決定4)",
    "どの族にも属さない失敗": "guidedPlaceQuarantine(写し #5081)",
  }, "guidedPlaceQuarantine"],
  ["pickupPlaceRead", "入口を通った head の名前の場所の読み", {
    "remote の側の失敗": "waitForRemote(決定 0553 決定2)",
    "git の道具の失敗": "guidedPlaceQuarantine(写し #5081)",
    "host の失敗": "guidedPlaceQuarantine(写し #5081)",
    "止まりを立て済みの失敗": "passOn(決定 0444 決定4)",
    "動いた ref": "guidedPlaceQuarantine(写し #5081)",
    "drift": "guidedPlaceQuarantine(写し #5081)",
    "repo の食い違い": "passOn(決定 0419 決定2)",
    "宣言が覚えた repo と違う失敗": "passOn(決定 0378 決定8)",
    "宣言と実態のずれ": "placeQuarantine(決定 0378 決定3)",
    "所属の印の食い違い": "placeQuarantine(決定 0436 決定4)",
    "どの族にも属さない失敗": "guidedPlaceQuarantine(写し #5081)",
  }, "guidedPlaceQuarantine"],
  ["guidanceDestination", "修復案内の行き先の読み", {
    "止まりを立て済みの失敗": "passOn(決定 0444 決定4)",
    "drift": "passOn(写し #5099)",
    "repo の食い違い": "passOn(決定 0419 決定2)",
    "宣言が覚えた repo と違う失敗": "placeQuarantine(決定 0378 決定8)",
    "宣言と実態のずれ": "placeQuarantine(決定 0378 決定3)",
    "どの族にも属さない失敗": "passOn(決定 0433 決定2)",
  }, "passOn"],
  ["pickupTaskGates", "head の門の全体", {
    "host の失敗": "passOn(決定 0294 決定1)",
    "止まりを立て済みの失敗": "passOn(決定 0444 決定4)",
    "drift": "passOn(決定 0294 決定1)",
    "repo の食い違い": "repoDisagreement(決定 0419 決定2)",
    "宣言が覚えた repo と違う失敗": "skipHead(決定 0378 決定8)",
    "宣言と実態のずれ": "passOn(決定 0294 決定1)",
    "どの族にも属さない失敗": "passOn(決定 0294 決定1)",
  }, "passOn"],
  ["pickupCandidates", "候補の実行設定の読み", {
    "止まりを立て済みの失敗": "passOn(決定 0403 決定5)",
    "解決できない agent": "agentQuarantine(決定 0012)",
    "どの族にも属さない失敗": "passOn(決定 0294 決定1)",
  }, "passOn"],
  ["issueExpansion", "読めなかった issue", {
    "remote の側の失敗": "countFailure(決定 0328 決定3)",
    "drift": "countFailure(写し #4091)",
    "gh の版の不一致": "raisedStop(決定 0402 決定4)",
    "宣言と実態のずれ": "countFailure(写し #4091)",
    "どの族にも属さない失敗": "countFailure(決定 0328 決定3)",
  }, "countFailure"],
  ["workspaceFetchRecheck", "pickup の fetch が待つ remote の確かめ直し", {
    "remote の側の失敗": "countFailure(決定 0553 決定4)",
    "どの族にも属さない失敗": "pickUpAgain(決定 0553 決定4)",
  }, "pickUpAgain"],
  ["poll", "poll の catch", {
    "host の失敗": "pollFailure(決定 0294 決定1)",
    "止まりを立て済みの失敗": "pollFailure(決定 0403 決定5)",
    "drift": "pollFailure(決定 0294 決定1)",
    "宣言と実態のずれ": "pollFailure(決定 0294 決定1)",
    "どの族にも属さない失敗": "pollFailure(決定 0294 決定1)",
  }, "pollFailure"],
  ["pollFailureQuestion", "poll の失敗の question を立てる手と閉じる手", { "どの族にも属さない失敗": "logged(決定 0294 決定1)" }, "logged"],
  ["authProbeRecord", "認証 probe の結果を記録する手", { "どの族にも属さない失敗": "logged(写し #5129)" }, "logged"],
  ["shadowRow", "学習器の shadow 行を書く手", {
    "止まりを立て済みの失敗": "logged(決定 0405 決定3)",
    "どの族にも属さない失敗": "logged(決定 0405 決定3)",
  }, "logged"],
  ["resolverReread", "解き手の pickup の直前の PR の読み直し", {
    "remote の側の失敗": "resolverWaits(写し #5112)",
    "止まりを立て済みの失敗": "resolverWaits(写し #5034)",
    "drift": "resolverWaits(写し #5112)",
    "repo の食い違い": "stopRoot(決定 0399 決定5)",
    "宣言が覚えた repo と違う失敗": "resolverWaits(決定 0378 決定8)",
    "gh の版の不一致": "resolverWaits(決定 0402 決定3)",
    "宣言と実態のずれ": "resolverWaits(写し #5112)",
    "どの族にも属さない失敗": "resolverWaits(写し #5078)",
  }, "resolverWaits"],
])("%s: %sが受けた失敗の行き先と出所", (stage, _, reached, rest) => {
  expectColumn(stage, rest, reached);
});

it("worker の準備の agent の解決は、解決できない agent だけを止め、残りは呼び手へ投げ直す", () => {
  expectColumn("agentResolution", "passOn", {
    "解決できない agent": "agentQuarantine(決定 0012)",
    "どの族にも属さない失敗": "passOn(決定 0433 決定2)",
  });
});

it("Claude の settings の判定は名前の場所の失敗だけで workspace を止め、task の checkout に撃つ隠しの失敗は投げ直す", () => {
  const passedOn = {
    "host の失敗": "passOn(決定 0433 決定5)",
    "どの族にも属さない失敗": "passOn(決定 0433 決定2)",
  };
  expectColumn("claudeSettings", "passOn", {
    ...passedOn,
    "名前の場所の側の失敗": "placeQuarantine(決定 0433 決定4)",
    "git の道具の失敗": "placeQuarantine(決定 0433 決定3)",
    "宣言が覚えた repo と違う失敗": "placeQuarantine(決定 0378 決定8)",
  });
  expectColumn("claudeSettingsHiding", "passOn", { ...passedOn, "git の道具の失敗": "passOn(決定 0433 決定3)" });
});

it("Codex の保護ブランチの tip の checkout を開く段は、名前の場所の側の失敗と名前の場所に撃つ git の道具の失敗だけを名前の場所の停止にし、止まりを立て済みの失敗は呼び手へ投げ直す", () => {
  expectColumn("codexTipCheckout", "spawnFailed", {
    "名前の場所の側の失敗": "placeQuarantine(決定 0411 決定3)",
    "git の道具の失敗": "placeQuarantine(決定 0433 決定3)",
    "host の失敗": "spawnFailed(決定 0433 決定5)",
    "止まりを立て済みの失敗": "passOn(決定 0444 決定3)",
    "drift": "spawnFailed(写し #5099)",
    "宣言が覚えた repo と違う失敗": "spawnFailed(写し #5099)",
    "宣言と実態のずれ": "spawnFailed(写し #5099)",
    "どの族にも属さない失敗": "spawnFailed(決定 0433 決定2)",
  });
});

it("開いた後の tip の検査は、止まりを立て済みの失敗だけを呼び手へ投げ直す", () => {
  expectColumn("codexTipCheck", "spawnFailed", {
    "止まりを立て済みの失敗": "passOn(決定 0444 決定3)",
    "どの族にも属さない失敗": "spawnFailed(決定 0259 決定6)",
  });
});

it("start が返った後に worker が走らなかった段は、どの Harness でも、記録の器を盤面全体の停止へ送り、registry の止まりを todo へ戻す", () => {
  expectColumn("workerNeverRan", "spawnFailed", {
    "記録の器が書けない失敗": "recordContainerHalt(決定 0266 決定4)",
    "止まりを立て済みの失敗": "raisedStop(決定 0444 決定3)",
    "どの族にも属さない失敗": "spawnFailed(決定 0433 決定2)",
  });
});

it.each<[Stage, string, string]>([
  ["workerSpawnError", "spawnFailed", "決定 0118 決定2"],
  ["codexSkillCheck", "spawnFailed", "決定 0259 決定6"],
  ["workerPrompt", "forceReclaim", "写し #5137"],
  ["usageExitKeys", "ignored", "決定 0136 決定8"],
])("%s は、型の無い失敗だけが届き、%s へ送る", (stage, to, from) => {
  expectColumn(stage, to, { "どの族にも属さない失敗": `${to}(${from})` });
});

it.each<[Stage, string, string, Record<string, string>]>([
  ["landingRefCheck", "着地の ref の確認", "rootFailure", {
    "名前の場所の側の失敗": "unverifiedQuarantine(決定 0399 決定7)",
    "git の道具の失敗": "unverifiedQuarantine(決定 0403 決定4)",
    "host の失敗": "rootFailure(決定 0545 決定2)",
    "止まりを立て済みの失敗": "rootFailure(決定 0444 決定1)",
    "動いた ref": "placeQuarantine(決定 0370 決定1)",
    "repo の食い違い": "passOn(決定 0399 決定5)",
    "宣言が覚えた repo と違う失敗": "passOn(決定 0378 決定8)",
    "最初の撮りの確認に落ちた失敗": "raisedStop(決定 0373 決定13)",
    "最初の撮りの確認で名前を引けなかった失敗": "rootFailure(決定 0433 決定2)",
    "宣言と実態のずれ": "unverifiedQuarantine(決定 0378 決定3)",
    "所属の印の食い違い": "unverifiedQuarantine(決定 0436 決定4)",
    "どの族にも属さない失敗": "rootFailure(決定 0433 決定2)",
  }],
  ["rootlessRefCheck", "根が決まる前の ref の確認", "unverifiedQuarantine", {
    "名前の場所の側の失敗": "unverifiedQuarantine(決定 0399 決定7)",
    "git の道具の失敗": "unverifiedQuarantine(決定 0403 決定4)",
    "host の失敗": "unverifiedQuarantine(写し #5458)",
    "止まりを立て済みの失敗": "rootFailure(決定 0444 決定1)",
    "動いた ref": "placeQuarantine(決定 0370 決定1)",
    "repo の食い違い": "passOn(決定 0399 決定5)",
    "宣言が覚えた repo と違う失敗": "passOn(決定 0378 決定8)",
    "最初の撮りの確認に落ちた失敗": "raisedStop(決定 0373 決定13)",
    "最初の撮りの確認で名前を引けなかった失敗": "rootFailure(決定 0433 決定2)",
    "宣言と実態のずれ": "unverifiedQuarantine(決定 0378 決定3)",
    "所属の印の食い違い": "unverifiedQuarantine(決定 0436 決定4)",
    "どの族にも属さない失敗": "unverifiedQuarantine(写し #5458)",
  }],
  ["firstCaptureLookup", "最初の撮りの前の確認で名前を引く手", "unresolvedName", {
    "止まりを立て済みの失敗": "passOn(決定 0444 決定4)",
    "drift": "placeQuarantine(決定 0373 決定13)",
    "どの族にも属さない失敗": "unresolvedName(決定 0373 決定13)",
  }],
  ["firstCaptureComparison", "最初の撮りの前の確認の比較", "passOn", {
    "名前の場所の側の失敗": "placeQuarantine(決定 0433 決定4)",
    "git の道具の失敗": "placeQuarantine(決定 0433 決定3)",
    "host の失敗": "passOn(決定 0433 決定5)",
    "動いた ref": "placeQuarantine(決定 0373 決定13)",
    "どの族にも属さない失敗": "passOn(決定 0433 決定2)",
  }],
  ["belongingMarkCheck", "所属の印の照合", "passOn", {
    "名前の場所の側の失敗": "passOn(決定 0545 決定3)",
    "host の失敗": "passOn(決定 0433 決定5)",
    "所属の印の食い違い": "placeQuarantine(決定 0436 決定4)",
    "どの族にも属さない失敗": "passOn(決定 0433 決定2)",
  }],
  ["failedWriteFold", "落ちた書き込みの後の基準の畳み", "logged", { "どの族にも属さない失敗": "logged(写し #5129)" }],
])("%s: %sが受けた失敗の行き先と出所", (stage, _, rest, reached) => {
  expectColumn(stage, rest, reached);
});

it.each<[Stage, string, string, Record<string, string>]>([
  ["autoMergeTick", "無人 merge の tick", "rootFailure", {
    "名前の場所の側の失敗": "rootFailure(決定 0549 決定3)",
    "git の道具の失敗": "rootFailure(決定 0549 決定3)",
    "host の失敗": "rootFailure(決定 0549 決定3)",
    "remote の側の失敗": "gitHubFailure(決定 0549 決定3)",
    "止まりを立て済みの失敗": "nextTick(決定 0549 決定3)",
    "drift": "rootFailure(決定 0549 決定3)",
    "repo の食い違い": "stopRoot(決定 0399 決定5)",
    "宣言が覚えた repo と違う失敗": "nextTick(決定 0378 決定8)",
    "gh の版の不一致": "nextTick(決定 0402 決定3)",
    "宣言と実態のずれ": "rootFailure(決定 0549 決定3)",
    "どの族にも属さない失敗": "rootFailure(決定 0549 決定3)",
  }],
  ["outsideScan", "merge question と external の走査", "rootFailure", {
    "git の道具の失敗": "rootFailure(決定 0549 決定6)",
    "host の失敗": "rootFailure(決定 0549 決定6)",
    "remote の側の失敗": "gitHubFailure(決定 0549 決定6)",
    "止まりを立て済みの失敗": "nextTick(決定 0549 決定3)",
    "drift": "rootFailure(決定 0549 決定6)",
    "repo の食い違い": "stopRoot(決定 0399 決定5)",
    "宣言が覚えた repo と違う失敗": "nextTick(決定 0378 決定8)",
    "gh の版の不一致": "nextTick(決定 0549 決定3)",
    "宣言と実態のずれ": "rootFailure(決定 0549 決定6)",
    "どの族にも属さない失敗": "rootFailure(決定 0549 決定6)",
  }],
  ["autoMergeFire", "無人 merge を撃つ手", "rootFailure", {
    "remote の側の失敗": "passOn(決定 0549 決定4)",
    "止まりを立て済みの失敗": "passOn(決定 0444 決定4)",
    "drift": "rootFailure(決定 0549 決定4)",
    "repo の食い違い": "passOn(決定 0399 決定5)",
    "宣言が覚えた repo と違う失敗": "passOn(決定 0378 決定8)",
    "gh の版の不一致": "passOn(決定 0402 決定3)",
    "宣言と実態のずれ": "rootFailure(決定 0549 決定4)",
    "どの族にも属さない失敗": "rootFailure(決定 0549 決定4)",
  }],
  ["mergeReferenceCheck", "merge の直前の履歴の検査", "rootFailure", {
    "git の道具の失敗": "rootFailure(決定 0549 決定4)",
    "host の失敗": "rootFailure(決定 0549 決定4)",
    "読めない checkout": "rootFailure(決定 0549 決定4)",
    "どの族にも属さない失敗": "rootFailure(決定 0549 決定4)",
  }],
  ["ciRerun", "CI の run の再実行", "logged", {
    "remote の側の失敗": "logged(決定 0549 決定3)",
    "止まりを立て済みの失敗": "nextTick(決定 0549 決定3)",
    "drift": "logged(写し #5112)",
    "repo の食い違い": "passOn(決定 0399 決定5)",
    "宣言が覚えた repo と違う失敗": "nextTick(決定 0549 決定3)",
    "gh の版の不一致": "passOn(決定 0402 決定3)",
    "宣言と実態のずれ": "logged(写し #5112)",
    "どの族にも属さない失敗": "logged(写し #5129)",
  }],
  ["protectedBranchWatch", "保護ブランチの CI の見張り", "logged", {
    "remote の側の失敗": "logged(決定 0229 決定3)",
    "止まりを立て済みの失敗": "nextTick(決定 0549 決定3)",
    "drift": "logged(写し #5112)",
    "repo の食い違い": "nextTick(決定 0549 決定3)",
    "宣言が覚えた repo と違う失敗": "nextTick(決定 0549 決定3)",
    "gh の版の不一致": "nextTick(決定 0549 決定3)",
    "宣言と実態のずれ": "logged(写し #5112)",
    "どの族にも属さない失敗": "logged(決定 0229 決定1)",
  }],
  ["repoMismatchQuestion", "食い違いの question を立てる手", "logged", { "どの族にも属さない失敗": "logged(写し #5129)" }],
])("%s: 着地の%sが受けた失敗の行き先と出所", (stage, _, rest, reached) => {
  expectColumn(stage, rest, reached);
});

it.each<[Stage, string, string, Record<string, string>]>([
  ["landingAuthority", "profile の読み", "passOn", {
    "止まりを立て済みの失敗": "passOn(決定 0444 決定1)",
    "解決できない agent": "agentQuarantine(決定 0217 決定3)",
    "どの族にも属さない失敗": "passOn(決定 0433 決定2)",
  }],
  ["rootLanding", "根の失敗の境界", "promotionFailure", {
    "remote の側の失敗": "remoteWaits(決定 0553 決定2)",
    "名前の場所の側の失敗": "promotionFailure(決定 0545 決定1)",
    "git の道具の失敗": "promotionFailure(決定 0545 決定1)",
    "host の失敗": "promotionFailure(写し #5073)",
    "止まりを立て済みの失敗": "promotionFailure(決定 0403 決定5)",
    "動いた ref": "promotionFailure(決定 0545 決定1)",
    "drift": "promotionFailure(決定 0545 決定1)",
    "repo の食い違い": "repoMismatch(決定 0399 決定5)",
    "宣言が覚えた repo と違う失敗": "promotionFailure(決定 0378 決定8)",
    "gh の版の不一致": "rootWaits(決定 0402 決定3)",
    "宣言と実態のずれ": "promotionFailure(決定 0545 決定1)",
    "読めない checkout": "promotionFailure(決定 0545 決定1)",
    "どの族にも属さない失敗": "promotionFailure(決定 0403 決定2)",
  }],
  ["landingRemoteRecheck", "着地が待つ remote の確かめ直し", "landAgain", {
    "remote の側の失敗": "remoteWaits(決定 0553 決定4)",
    "どの族にも属さない失敗": "landAgain(決定 0553 決定4)",
  }],
  ["registryRefresh", "registry の読み直し", "unreadable", {
    "remote の側の失敗": "unanswered(決定 0553 決定2)",
    "git の道具の失敗": "unreadable(決定 0052 決定5)",
    "host の失敗": "unreadable(写し #5112)",
    "どの族にも属さない失敗": "unreadable(写し #5078)",
  }],
  ["registryRemoteRecheck", "registry の remote の確かめ直し", "readAgain", {
    "remote の側の失敗": "remoteWaits(決定 0553 決定4)",
    "どの族にも属さない失敗": "readAgain(決定 0553 決定4)",
  }],
  ["rootPass", "根ごとの catch", "promotionFailure", { "どの族にも属さない失敗": "promotionFailure(決定 0403 決定3)" }],
  ["laterWorkComment", "PR へのコメント", "failureRecorded", {
    "remote の側の失敗": "failureRecorded(写し #5129)",
    "止まりを立て済みの失敗": "failureRecorded(写し #5034)",
    "drift": "failureRecorded(写し #5129)",
    "repo の食い違い": "failureRecorded(写し #5129)",
    "宣言が覚えた repo と違う失敗": "failureRecorded(決定 0378 決定8)",
    "gh の版の不一致": "failureRecorded(写し #5129)",
    "宣言と実態のずれ": "failureRecorded(写し #5129)",
    "どの族にも属さない失敗": "failureRecorded(写し #5129)",
  }],
  ["issueStateLabels", "issue の状態の label", "failureRecorded", Object.fromEntries(
    ["remote の側の失敗", "止まりを立て済みの失敗", "drift", "repo の食い違い", "宣言が覚えた repo と違う失敗", "gh の版の不一致", "宣言と実態のずれ", "どの族にも属さない失敗"]
      .map((family) => [family, "failureRecorded(決定 0546 決定1)"]),
  )],
  ["convergenceHand", "回を止めない手", "logged", { "どの族にも属さない失敗": "logged(写し #5129)" }],
])("%s: 収束と registry の%sが受けた失敗の行き先と出所", (stage, _, rest, reached) => {
  expectColumn(stage, rest, reached);
});

it("書く先の pass の merge back の段は、資源の故障を呼び手へ通し、残りをその書く先への配達の停止へ送る", () => {
  expectColumn("mergeBackCarry", "stopDelivery", {
    "名前の場所の側の失敗": "passOn(決定 0492 決定1)",
    "git の道具の失敗": "passOn(決定 0492 決定1)",
    "remote の側の失敗": "passOn(決定 0492 決定1)",
    "host の失敗": "passOn(決定 0492 決定1)",
    "上限を超える写し": "passOn(決定 0477 決定3)",
    "止まりを立て済みの失敗": "stopDelivery(遅れ 0444 決定1 #5033)",
    "動いた ref": "passOn(決定 0370 決定1)",
    "drift": "passOn(写し #5458)",
    "repo の食い違い": "stopDelivery(写し #5458)",
    "宣言が覚えた repo と違う失敗": "stopDelivery(遅れ 0378 決定8 #5144)",
    "宣言と実態のずれ": "stopDelivery(遅れ 0378 決定3 #5144)",
    "どの族にも属さない失敗": "stopDelivery(決定 0492 決定9)",
  });
});

it("書く先の pass の残りの2段は、型に依らず、比べる前の失敗なら ref を比べてから投げ、投げられた失敗で workspace を止める", () => {
  expectColumn("mergeBackPass", "compareRefsFirst", {
    "git の道具の失敗": "compareRefsFirst(決定 0370 決定1)",
    "remote の側の失敗": "compareRefsFirst(決定 0370 決定1)",
    "host の失敗": "compareRefsFirst(決定 0370 決定1)",
    "止まりを立て済みの失敗": "compareRefsFirst(写し #5033)",
    "動いた ref": "compareRefsFirst(決定 0370 決定1)",
    "drift": "compareRefsFirst(写し #5458)",
    "repo の食い違い": "compareRefsFirst(写し #5458)",
    "宣言が覚えた repo と違う失敗": "compareRefsFirst(写し #5458)",
    "宣言と実態のずれ": "compareRefsFirst(写し #5458)",
    "どの族にも属さない失敗": "compareRefsFirst(写し #5458)",
  });
  expectColumn("writeTargetPass", "placeQuarantine", {
    "git の道具の失敗": "placeQuarantine(決定 0492 決定1)",
    "remote の側の失敗": "placeQuarantine(決定 0492 決定1)",
    "host の失敗": "placeQuarantine(決定 0492 決定1)",
    "止まりを立て済みの失敗": "placeQuarantine(遅れ 0444 決定1 #5033)",
    "動いた ref": "placeQuarantine(決定 0370 決定1)",
    "drift": "placeQuarantine(写し #5458)",
    "repo の食い違い": "placeQuarantine(写し #5458)",
    "宣言が覚えた repo と違う失敗": "placeQuarantine(決定 0378 決定8)",
    "宣言と実態のずれ": "placeQuarantine(決定 0378 決定3)",
    "どの族にも属さない失敗": "placeQuarantine(写し #5458)",
  });
});

it.each<[Stage, string]>([
  ["workspaceLookup", "名前を引く手"],
  ["teardownPlaceLookup", "後始末が解放する場所を引く手"],
])("%s: %sは、drift だけを名前の場所の停止にし、残りを呼び手へ投げ直す", (stage) => {
  expectColumn(stage, "passOn", {
    "止まりを立て済みの失敗": "passOn(決定 0444 決定1)",
    "drift": "placeQuarantine(決定 0363 決定2)",
    "どの族にも属さない失敗": "passOn(決定 0433 決定2)",
  });
});

it("後始末の手は、registry の止まりを立て済みの失敗だけを question 無しで待たせ、残りを落ちた後始末にする", () => {
  expectColumn("teardownHand", "failedTeardown", {
    "止まりを立て済みの失敗": "holdForRegistry(決定 0444 決定2)",
    "どの族にも属さない失敗": "failedTeardown(決定 0342 決定1)",
  });
});

it("後始末の解放の段は、名前の場所の側の失敗だけ名前の場所を止め、残りを呼び手へ投げ直す", () => {
  expectColumn("taskCheckoutRelease", "passOn", {
    "名前の場所の側の失敗": "placeQuarantine(決定 0433 決定4)",
    "git の道具の失敗": "placeQuarantine(決定 0433 決定3)",
    "host の失敗": "passOn(決定 0433 決定5)",
    "止まりを立て済みの失敗": "passOn(決定 0444 決定1)",
    "動いた ref": "placeQuarantine(決定 0351 決定2)",
    "drift": "placeQuarantine(決定 0363 決定2)",
    "宣言が覚えた repo と違う失敗": "placeQuarantine(決定 0378 決定8)",
    "宣言と実態のずれ": "placeQuarantine(決定 0378 決定3)",
    "所属の印の食い違い": "placeQuarantine(決定 0436 決定4)",
    "どの族にも属さない失敗": "passOn(決定 0433 決定2)",
  });
});

it("後始末の fetch は、remote の側の失敗だけをログに出して先へ進み、残りを解放の段へ投げ直す", () => {
  expectColumn("releaseProtectedFetch", "passOn", {
    "名前の場所の側の失敗": "passOn(決定 0433 決定4)",
    "git の道具の失敗": "passOn(決定 0433 決定3)",
    "remote の側の失敗": "logged(決定 0553 決定6)",
    "host の失敗": "passOn(決定 0433 決定5)",
    "止まりを立て済みの失敗": "passOn(決定 0444 決定1)",
    "動いた ref": "passOn(決定 0351 決定2)",
    "drift": "passOn(決定 0363 決定2)",
    "宣言が覚えた repo と違う失敗": "passOn(決定 0378 決定8)",
    "宣言と実態のずれ": "passOn(決定 0378 決定3)",
    "どの族にも属さない失敗": "passOn(決定 0433 決定2)",
  });
});

it("task の checkout の作業を運ぶ段は、読めない checkout・上限を超える写し・host の失敗を自分で引き受け、残りを呼び手へ通す", () => {
  expectColumn("taskCheckoutCarry", "passOn", {
    "名前の場所の側の失敗": "passOn(決定 0485 決定1)",
    "git の道具の失敗": "passOn(決定 0485 決定1)",
    "host の失敗": "unreadable(決定 0485 決定1)",
    "上限を超える写し": "overCopyLimit(決定 0477 決定6)",
    "止まりを立て済みの失敗": "passOn(決定 0444 決定1)",
    "動いた ref": "passOn(決定 0373 決定12)",
    "drift": "passOn(決定 0363 決定2)",
    "宣言が覚えた repo と違う失敗": "passOn(決定 0378 決定8)",
    "宣言と実態のずれ": "passOn(決定 0378 決定3)",
    "読めない checkout": "unreadable(決定 0485 決定1)",
    "どの族にも属さない失敗": "passOn(決定 0485 決定1)",
  });
});

it("名前の場所への最初の fetch が受けた失敗は、名前の場所の側だけが入れ直しへ進み、残りは包まずに投げ直す", () => {
  expectColumn("carriedFetch", "passOn", {
    "名前の場所の側の失敗": "reinsert(決定 0425 決定1)",
    "host の失敗": "passOn(決定 0433 決定5)",
    "読めない checkout": "passOn(決定 0423 決定4)",
  });
});

it("運べない作業は worktree の取り置きに下がり、取り置けない worktree を盤面が持つのは host の失敗と上限を超える写しもである", () => {
  const passedOn = { "名前の場所の側の失敗": "passOn(決定 0485 決定1)", "git の道具の失敗": "passOn(決定 0485 決定1)", "どの族にも属さない失敗": "passOn(決定 0485 決定1)" };
  expectColumn("uncarryableWork", "passOn", {
    ...passedOn,
    "host の失敗": "uncarryable(決定 0485 決定1)",
    "上限を超える写し": "passOn(決定 0477 決定6)",
    "読めない checkout": "uncarryable(決定 0485 決定1)",
  });
  expectColumn("worktreeSetAside", "passOn", {
    ...passedOn,
    "host の失敗": "holdCheckout(決定 0485 決定2)",
    "上限を超える写し": "holdCheckout(決定 0485 決定2)",
    "読めない checkout": "holdCheckout(決定 0485 決定2)",
    "止まりを立て済みの失敗": "passOn(決定 0444 決定1)",
    "drift": "passOn(決定 0363 決定2)",
    "宣言が覚えた repo と違う失敗": "passOn(決定 0378 決定8)",
    "宣言と実態のずれ": "passOn(決定 0378 決定3)",
    "帰り先の無い系譜": "holdCheckout(決定 0485 決定2)",
  });
});

it("束になった失敗は、merge back の段だけが中を見て、1つでも資源の故障があれば(入れ子でも)呼び手へ通す。ほかの段はどれも、どの族にも属さない失敗として送る", () => {
  const bug = new TypeError("a board bug");
  const holding = (error: Error) => new AggregateError([bug, new AggregateError([error])]);
  const resources = ["名前の場所の側の失敗", "git の道具の失敗", "remote の側の失敗", "host の失敗", "上限を超える写し", "動いた ref", "drift"];

  expect(Object.keys(FAMILIES).filter((name) => destination("mergeBackCarry", holding(FAMILIES[name]!)) === "passOn")).toEqual(resources);

  const stages = (Object.keys(FAILURE_TABLE) as Stage[]).filter((stage) => stage !== "mergeBackCarry");
  const opened = stages.filter((stage) => Object.values(FAMILIES).some((error) => destination(stage, holding(error)) !== destination(stage, bug)));
  expect(opened).toEqual([]);
  expect(BUNDLES.mergeBackCarry!.from).toEqual({ kind: "copied", issue: 5458 });
});

it("門の包みは、場所を止めない失敗だけを素で通し、残りを場所と落ちた項の説明つきで包む", () => {
  const passed = Object.keys(FAMILIES).filter((name) => PickupGateError.of(reef, FAMILIES[name]) === FAMILIES[name]);
  expect(passed).toEqual(["host の失敗", "上限を超える写し", "止まりを立て済みの失敗", "repo の食い違い"]);

  const cause = new GitToolError("git failed");
  const wrapped = PickupGateError.of(reef, cause, "the head resolves");
  expect(wrapped).toBeInstanceOf(PickupGateError);
  expect(wrapped).toMatchObject({ place: reef, cause, message: "git failed\n\nThe check that failed: the head resolves" });
});

it("門の包みは中身の族で行き先が決まり、行き先の実行は包みと中身と場所を受け取る", () => {
  const moved = new RefsMovedError("moved");
  const wrapped = PickupGateError.of(reef, moved);

  const settled = settleFailure("pickupPreparation", wrapped, {
    raisedStop: () => "raisedStop",
    guidedPlaceQuarantine: () => "guided",
    waitForRemote: () => "waits",
    placeQuarantine: (failure) => failure,
  });

  expect(settled).toEqual({ error: wrapped, cause: moved, place: reef });
});

it.each([
  ["NamedPlaceFetchError", "名前の場所の側の失敗", new NamedPlaceFetchError("fetch")],
  ["GitOutOfSpaceError", "host の失敗", new GitOutOfSpaceError("full")],
  ["RemoteLacksObjectError", "remote の側の失敗", new RemoteLacksObjectError("1".repeat(40), "not our ref", {})],
  ["UnreadableRefError", "git の道具の失敗", new UnreadableRefError("a broken ref")],
  ["InvalidAgentDefinitionError", "解決できない agent", new InvalidAgentDefinitionError("tako", "no provider")],
  ["WorkerTreeGitTimeoutError", "読めない checkout", new WorkerTreeGitTimeoutError("status", 1, "")],
  ["WorkerGitCopyTimeoutError", "読めない checkout", new WorkerGitCopyTimeoutError(1)],
  ["WorktreeStatusError", "読めない checkout", new WorktreeStatusError("status")],
  ["WorkbenchGitError", "読めない checkout", new WorkbenchGitError("/bench", "fatal", {})],
])("下位型と、同じ族のほかの型も同じ族に読まれる: %s → %s", (_name, family, error) => {
  expect(failureFamilyOf(error)).toBe(failureFamilyOf(FAMILIES[family]));
});

it("族の名前はどれも別の行で、Error でない throw はどの族にも属さない", () => {
  const families = Object.values(FAMILIES).map(failureFamilyOf);
  expect(new Set(families).size).toBe(families.length);
  expect(["a string", undefined, null, { message: "x" }].map(failureFamilyOf)).toEqual(Array(4).fill(failureFamilyOf(new TypeError("x"))));
});

it("届かない欄は、その段の「どの族にも属さない失敗」と同じ行き先である(ADR 0522 決定3)", () => {
  const strays = Object.entries(FAILURE_TABLE).flatMap(([stage, cells]) =>
    Object.entries(cells).filter(([, cell]) => cell.from.kind === "unreached" && cell.to !== cells.unclassified.to).map(([family]) => `${stage}.${family}`));
  expect(strays).toEqual([]);
});

it("決定と遅れの欄が指す ADR は、表でも読みの宣言でも実在する(ADR 0522 決定3)", () => {
  const written = new Set(readdirSync(new URL("../docs/adr", import.meta.url)).map((name) => name.slice(0, 4)));
  const cells = [
    ...Object.entries(FAILURE_TABLE).flatMap(([stage, column]) => Object.entries(column).map(([family, { from }]) => ({ at: `${stage}.${family}`, from }))),
    ...Object.entries(FAILED_READS).flatMap(([read, families]) => Object.entries(families).map(([family, from]) => ({ at: `${read}.${family}`, from }))),
  ];
  const cited = cells.flatMap(({ at, from }) => ("adr" in from ? [{ at, adr: from.adr }] : []));
  expect(cited.length).toBeGreaterThan(0);
  expect(cited.filter(({ adr }) => !written.has(adr.slice(0, 4)))).toEqual([]);
});

it("GLOSSARY.md「失敗の族」が名付けた族と表の行は、過不足なく対応する", () => {
  const glossary = readFileSync(new URL("../GLOSSARY.md", import.meta.url), "utf8");
  const section = glossary.split(/^## /m).find((text) => text.startsWith("失敗の族"))!;
  const rowOf = (name: string) => (FAMILIES[name] ? failureFamilyOf(FAMILIES[name]) : `${name} has no row`);
  const named = [...section.matchAll(/\*\*(.+?)\*\*/g)].map(([, name]) => rowOf(name!));
  expect(named.sort()).toEqual(Object.keys(FAILURE_TABLE.gateWrapper).sort());
});

type Declared = keyof typeof FAILED_READS;

/** What the entry does with each family at `read`: the ones it counts as unreadable, by where the declaration says that comes from, and the
 *  ones it lets through. */
function declared(read: Declared): { unreadable: Record<string, string[]>; passed: string[] } {
  const unreadable: Record<string, string[]> = {};
  const passed: string[] = [];
  for (const [name, error] of Object.entries(FAMILIES)) {
    try {
      expect(tryRead(read, () => { throw error; })).toEqual({ ok: false, reason: error });
    } catch (thrown) {
      expect(thrown).toBe(error);
      passed.push(name);
      continue;
    }
    const from = provenance(FAILED_READS[read][failureFamilyOf(error)]!);
    unreadable[from] = [...(unreadable[from] ?? []), name];
  }
  return { unreadable, passed };
}

it("積み残しの比較の読みは、どの族も「比べられない」に数える", () => {
  expect(declared("contentLeftBehind")).toEqual({
    unreadable: {
      "決定 0242 決定3": ["git の道具の失敗", "host の失敗"],
      "写し #5112": ["止まりを立て済みの失敗", "drift", "repo の食い違い", "宣言が覚えた repo と違う失敗", "宣言と実態のずれ"],
      "写し #5078": ["どの族にも属さない失敗"],
      "届かない": [
        "名前の場所の側の失敗", "remote の側の失敗", "上限を超える写し", "動いた ref", "gh の版の不一致", "最初の撮りの確認に落ちた失敗", "最初の撮りの確認で名前を引けなかった失敗",
        "解決できない agent", "記録の器が書けない失敗", "帰り先の無い系譜", "所属の印の食い違い", "読めない checkout",
      ],
    },
    passed: [],
  });
});

it("PR の head の取得の読みは、止まりを立て済みの失敗と宣言が覚えた repo と違う失敗を通し、残りを「取れない」に数える", () => {
  expect(declared("prHeadFetch")).toEqual({
    unreadable: {
      "決定 0387 決定1": ["git の道具の失敗", "remote の側の失敗", "host の失敗"],
      "写し #5112": ["名前の場所の側の失敗", "drift", "repo の食い違い", "宣言と実態のずれ"],
      "写し #5078": ["どの族にも属さない失敗"],
      "届かない": [
        "上限を超える写し", "動いた ref", "gh の版の不一致", "最初の撮りの確認に落ちた失敗", "最初の撮りの確認で名前を引けなかった失敗",
        "解決できない agent", "記録の器が書けない失敗", "帰り先の無い系譜", "所属の印の食い違い", "読めない checkout",
      ],
    },
    passed: ["止まりを立て済みの失敗", "宣言が覚えた repo と違う失敗"],
  });
});

it("issue の読みは、止まりを立て済みの失敗と2つの repo の食い違いを通し、残りを「読めない」に数える", () => {
  expect(declared("issueRead")).toEqual({
    unreadable: {
      "決定 0328 決定1": ["remote の側の失敗"],
      "決定 0402 決定3": ["gh の版の不一致"],
      "写し #4091": ["drift", "宣言と実態のずれ"],
      "写し #5078": ["どの族にも属さない失敗"],
      "届かない": [
        "名前の場所の側の失敗", "git の道具の失敗", "host の失敗", "上限を超える写し", "動いた ref", "最初の撮りの確認に落ちた失敗", "最初の撮りの確認で名前を引けなかった失敗",
        "解決できない agent", "記録の器が書けない失敗", "帰り先の無い系譜", "所属の印の食い違い", "読めない checkout",
      ],
    },
    passed: ["止まりを立て済みの失敗", "repo の食い違い", "宣言が覚えた repo と違う失敗"],
  });
});

it("issue の答えが届いた後の宣言の確かめは、drift と宣言と実態のずれだけを「比べられない」に数える", () => {
  expect(declared("issueDeclaration").unreadable).toEqual({ "写し #4091": ["drift", "宣言と実態のずれ"] });
});

it("承認が通す別の止まりのブランチの読みは、git の道具の失敗だけを「読めない」に数える", () => {
  expect(declared("approvedStopTip").unreadable).toEqual({ "決定 0427 決定1": ["git の道具の失敗"] });
});

it("届いた push の記録の読み返しは、git の道具の失敗と host の失敗だけを「読めない」に数える", () => {
  expect(declared("pushedRecord").unreadable).toEqual({ "決定 0427 決定2": ["git の道具の失敗", "host の失敗"] });
});

it("remote が宣言と揃うかの読みは、宣言と実態のずれだけを「揃っていない」に数える", () => {
  expect(declared("remoteAgreement").unreadable).toEqual({ "決定 0391 決定3": ["宣言と実態のずれ"] });
});

it("後始末の解放の読みは、読めない checkout や解けない fork 元など、名指した族だけを「読めない」に数える", () => {
  expect(declared("taskCheckoutWrites").unreadable).toEqual({ "決定 0359 決定5": ["読めない checkout"], "決定 0485 決定1": ["上限を超える写し"] });
  expect(declared("decomposedTip").unreadable).toEqual({ "決定 0448 決定1": ["読めない checkout"], "決定 0485 決定1": ["上限を超える写し"] });
  expect(declared("readOnlyResidue").unreadable).toEqual({ "決定 0463 決定2": ["host の失敗"], "届かない": ["上限を超える写し"] });
  expect(declared("releaseForkSource").unreadable).toEqual({ "写し #4567": ["帰り先の無い系譜"] });
  expect(declared("workspaceDeclaration").unreadable).toEqual({ "決定 0363 決定2": ["drift"] });
});

it("registry を読めるかの読みは止まりを立て済みの失敗だけを、agent が Harness を通るかの読みは解決できない agent だけを「読めない」に数える", () => {
  expect(declared("registryAvailability").unreadable).toEqual({ "決定 0403 決定5": ["止まりを立て済みの失敗"] });
  expect(declared("agentHarnesses").unreadable).toEqual({ "写し #5112": ["解決できない agent"] });
});

it.each<[Declared, string]>([["carriedObjects", "決定 0408 決定1"], ["carriedReinsertion", "決定 0388 決定2"]])("%s: 運んだ object を名前の場所で読み書きする git は、上限超過の族を通し、残りを「読めない」に数える", (read, from) => {
  const reached = ["git の道具の失敗", "host の失敗", "どの族にも属さない失敗", "読めない checkout"];
  expect(declared(read)).toEqual({
    unreadable: {
      [from]: ["git の道具の失敗"],
      "決定 0433 決定5": ["host の失敗"],
      "写し #5078": ["どの族にも属さない失敗"],
      "届かない": Object.keys(FAMILIES).filter((name) => !reached.includes(name)),
    },
    passed: ["読めない checkout"],
  });
});

it("族を通す読みは、ここに並ぶものだけである", () => {
  const families = Object.keys(FAILURE_TABLE.gateWrapper);
  const allBut = (...counted: string[]) => families.filter((family) => !counted.includes(family));
  const undeclared = Object.entries(FAILED_READS).map(([read, cells]) => [read, families.filter((family) => !(family in cells))] as const);
  expect(undeclared.filter(([, lacking]) => lacking.length > 0)).toEqual([
    ["prHeadFetch", ["stopRaised", "rememberedRepo"]],
    ["openPrState", ["declaredRepo"]],
    ["prStatus", ["ghVersion"]],
    ["mergeCheckoutLog", ["stopRaised", "drift", "declaredRepo", "rememberedRepo", "ghVersion", "remoteMismatch"]],
    ["ciFailureLogs", ["declaredRepo", "ghVersion"]],
    ["forkPrCredentials", ["declaredRepo", "rememberedRepo", "ghVersion"]],
    ["queuedPrContent", ["stopRaised", "declaredRepo", "rememberedRepo"]],
    ["issueRead", ["stopRaised", "declaredRepo", "rememberedRepo"]],
    ["recheckedIssueDeclaration", allBut("drift", "declaredRepo", "rememberedRepo", "remoteMismatch")],
    ["issueDeclaration", allBut("drift", "remoteMismatch")],
    ["remoteAgreement", allBut("remoteMismatch")],
    ["refValue", ["gitTool", "host"]],
    ["approvedStopTip", allBut("gitTool")],
    ["questionCommitFetch", ["stopRaised", "declaredRepo", "rememberedRepo", "ghVersion"]],
    ["openedPrState", ["stopRaised", "declaredRepo", "rememberedRepo", "ghVersion"]],
    ["humanMergePathDeclaration", ["stopRaised"]],
    ["headBeforePush", ["declaredRepo", "rememberedRepo"]],
    ["failedPushHead", ["declaredRepo"]],
    ["pushedRecord", allBut("gitTool", "host")],
    ["taskCheckoutWrites", allBut("checkoutUnreadable", "copyOverLimit")],
    ["readOnlyResidue", allBut("host", "copyOverLimit")],
    ["decomposedTip", allBut("checkoutUnreadable", "copyOverLimit")],
    ["releaseForkSource", allBut("noReturnLineage")],
    ["workspaceDeclaration", allBut("drift")],
    ["registryAvailability", allBut("stopRaised")],
    ["agentHarnesses", allBut("unresolvableAgent")],
    ["carriedObjects", ["checkoutUnreadable"]],
    ["carriedReinsertion", ["checkoutUnreadable"]],
    ["containmentWorkbench", ["stopRaised"]],
  ]);
});

const UNCLASSIFIED = "どの族にも属さない失敗";

it.each<[Declared, string, Record<string, string[]>, string[]]>([
  ["openPrState", "走査が読む PR の状態", {
    "決定 0549 決定6": ["remote の側の失敗"],
    "決定 0378 決定8": ["宣言が覚えた repo と違う失敗"],
    "決定 0402 決定3": ["gh の版の不一致"],
    "決定 0549 決定3": ["止まりを立て済みの失敗", "drift", "宣言と実態のずれ", UNCLASSIFIED],
  }, ["repo の食い違い"]],
  ["prStatus", "PR の状態と CI", {
    "決定 0549 決定3": ["remote の側の失敗", "止まりを立て済みの失敗", "drift", "repo の食い違い", "宣言が覚えた repo と違う失敗", "宣言と実態のずれ", UNCLASSIFIED],
  }, ["gh の版の不一致"]],
  ["mergeCheckoutLog", "緑の run が試した保護ブランチの読み", {
    "決定 0529 決定1": ["remote の側の失敗", UNCLASSIFIED],
  }, ["止まりを立て済みの失敗", "drift", "repo の食い違い", "宣言が覚えた repo と違う失敗", "gh の版の不一致", "宣言と実態のずれ"]],
  ["ciFailureLogs", "失敗したジョブのログ", {
    "写し #5034": ["止まりを立て済みの失敗"],
    "写し #5112": ["remote の側の失敗", "drift", "宣言が覚えた repo と違う失敗", "宣言と実態のずれ"],
    "写し #5078": [UNCLASSIFIED],
  }, ["repo の食い違い", "gh の版の不一致"]],
  ["forkPrCredentials", "fork PR の設定", {
    "決定 0395 決定6": ["remote の側の失敗"],
    "写し #5034": ["止まりを立て済みの失敗"],
    "写し #5112": ["drift", "宣言と実態のずれ"],
    "写し #5078": [UNCLASSIFIED],
  }, ["repo の食い違い", "宣言が覚えた repo と違う失敗", "gh の版の不一致"]],
  ["queuedPrContent", "キューの PR の内容の比較", {
    "決定 0242 決定3": ["git の道具の失敗", "remote の側の失敗", "host の失敗"],
    "写し #5112": ["名前の場所の側の失敗", "drift", "宣言と実態のずれ"],
    "写し #5078": [UNCLASSIFIED],
  }, ["止まりを立て済みの失敗", "repo の食い違い", "宣言が覚えた repo と違う失敗"]],
  ["questionCommitFetch", "merge question のために取る commit", {
    "写し #5112": ["名前の場所の側の失敗", "git の道具の失敗", "remote の側の失敗", "host の失敗", "drift", "宣言と実態のずれ"],
    "写し #5078": [UNCLASSIFIED],
  }, ["止まりを立て済みの失敗", "repo の食い違い", "宣言が覚えた repo と違う失敗", "gh の版の不一致"]],
  ["openedPrState", "開いた PR の読み返し", {
    "写し #5112": ["remote の側の失敗", "drift", "宣言と実態のずれ"],
    "写し #5078": [UNCLASSIFIED],
  }, ["止まりを立て済みの失敗", "repo の食い違い", "宣言が覚えた repo と違う失敗", "gh の版の不一致"]],
  ["headBeforePush", "push の前の head の読み", {
    "決定 0376 決定2": ["git の道具の失敗", "remote の側の失敗", "host の失敗"],
    "写し #5034": ["止まりを立て済みの失敗"],
    "写し #5112": ["名前の場所の側の失敗", "drift", "宣言と実態のずれ"],
    "写し #5078": [UNCLASSIFIED],
  }, ["repo の食い違い", "宣言が覚えた repo と違う失敗"]],
  ["failedPushHead", "落ちた push の後の head の読み", {
    "写し #5112": ["名前の場所の側の失敗", "git の道具の失敗", "remote の側の失敗", "host の失敗", "drift", "宣言が覚えた repo と違う失敗", "宣言と実態のずれ"],
    "写し #5034": ["止まりを立て済みの失敗"],
    "写し #5078": [UNCLASSIFIED],
  }, ["repo の食い違い"]],
  ["refValue", "1つの ref", { "写し #5078": [UNCLASSIFIED] }, ["git の道具の失敗", "host の失敗"]],
  ["humanMergePathDeclaration", "人間が merge する path の今の宣言", { "写し #5112": ["drift"], "写し #5078": [UNCLASSIFIED] }, ["止まりを立て済みの失敗"]],
  ["containmentWorkbench", "組の停止が指す作業台を開く手", {
    "写し #5112": [
      "名前の場所の側の失敗", "git の道具の失敗", "host の失敗", "drift", "repo の食い違い", "宣言が覚えた repo と違う失敗", "宣言と実態のずれ", "読めない checkout",
    ],
    "写し #5078": [UNCLASSIFIED],
  }, ["止まりを立て済みの失敗"]],
])("%s: %sの読みは、それ自身の止まりを通し、残りを「読めない」に数える", (read, _, reached, passed) => {
  const unreached = Object.keys(FAMILIES).filter((name) => ![...Object.values(reached).flat(), ...passed].includes(name));
  expect(declared(read)).toEqual({ unreadable: { ...reached, "届かない": unreached }, passed });
});

it.each<[Declared, string, Record<string, string[]>]>([
  ["prHeadAncestry", "PR の head の祖先関係の読み", { "決定 0387 決定1": ["git の道具の失敗", "host の失敗"], "写し #5078": [UNCLASSIFIED] }],
  ["authProbe", "認証 probe", { "写し #5078": [UNCLASSIFIED] }],
  ["injectionView", "注入の関連 leaf を引く文面の翻訳", { "決定 0175 決定4": [UNCLASSIFIED] }],
  ["learnerChoice", "学習器の選択", { "写し #5034": ["止まりを立て済みの失敗"], "写し #5078": [UNCLASSIFIED] }],
  ["thrownText", "poll が受けた例外の本文", { "決定 0294 決定1": [UNCLASSIFIED] }],
  ["registryAgents", "提案の agent を照合する registry の一覧", { "決定 0403 決定5": ["止まりを立て済みの失敗"], "写し #5078": [UNCLASSIFIED] }],
  ["resolverTarget", "解き手の書く先の workspace", { "決定 0504 決定4": ["drift"], "写し #5034": ["止まりを立て済みの失敗"], "写し #5078": [UNCLASSIFIED] }],
  ["outerRepository", "自分の .git の無い path を抱える repo", { "決定 0146": ["git の道具の失敗"], "写し #5112": ["host の失敗"], "写し #5078": [UNCLASSIFIED] }],
  ["realPath", "path の実体の綴り", { "写し #5078": [UNCLASSIFIED] }],
  ["standingCommit", "記録が立つ保護ブランチの commit", { "決定 0427 決定1": ["git の道具の失敗"], "写し #5112": ["host の失敗"], "写し #5078": [UNCLASSIFIED] }],
  ["blockingRoot", "子を塞ぐ根の読み", {
    "決定 0413 決定5": ["git の道具の失敗", "host の失敗", "drift"],
    "写し #5112": ["止まりを立て済みの失敗"],
    "写し #5078": [UNCLASSIFIED],
  }],
  ["stateLabelWorkspace", "状態の label の workspace の読み", { "写し #5487": ["止まりを立て済みの失敗", "drift", UNCLASSIFIED] }],
  ["landingRootWorkspace", "着地の根の workspace の読み", { "写し #5112": ["止まりを立て済みの失敗", "drift"], "写し #5078": [UNCLASSIFIED] }],
  ["landingRootLineage", "着地の根の lineage の読み", {
    "写し #5112": ["git の道具の失敗", "host の失敗", "止まりを立て済みの失敗", "drift", "宣言が覚えた repo と違う失敗", "宣言と実態のずれ"],
    "写し #5078": [UNCLASSIFIED],
  }],
  ["writeTargetWorkspace", "書く先の workspace の読み", { "写し #5112": ["止まりを立て済みの失敗", "drift"], "写し #5078": [UNCLASSIFIED] }],
  ["judgedPairRetirement", "受け手の組の生死の読み", {
    "決定 0504 決定4": ["git の道具の失敗", "host の失敗", "drift", "repo の食い違い", "宣言が覚えた repo と違う失敗", "宣言と実態のずれ"],
    "写し #5034": ["止まりを立て済みの失敗"],
    "写し #5078": [UNCLASSIFIED],
  }],
  ["questionTip", "問いに写す tip の読み", { "決定 0403 決定1": ["git の道具の失敗", "host の失敗", "止まりを立て済みの失敗", "drift", UNCLASSIFIED] }],
  ["arrivedContent", "hold の後に届いた内容の読み", {
    "写し #5112": ["git の道具の失敗", "host の失敗", "drift", "repo の食い違い", "宣言が覚えた repo と違う失敗", "宣言と実態のずれ"],
    "写し #5034": ["止まりを立て済みの失敗"],
    "写し #5078": [UNCLASSIFIED],
  }],
  ["questionReferences", "merge question に添える参照の検査", { "写し #5112": ["git の道具の失敗", "host の失敗", "読めない checkout"], "写し #5078": [UNCLASSIFIED] }],
  ["humanMergePaths", "人間が merge する path の差分の読み", { "写し #5112": ["git の道具の失敗", "host の失敗"], "写し #5078": [UNCLASSIFIED] }],
  ["questionPathReview", "立て直す question に添える path の答え", { "写し #5034": ["止まりを立て済みの失敗"] }],
  ["mergeDial", "根の merge の dial の読み", { "写し #5034": ["止まりを立て済みの失敗"], "写し #5112": ["解決できない agent"], "写し #5078": [UNCLASSIFIED] }],
  ["outsideCommits", "盤面の知らない commit の列挙", { "写し #5112": ["git の道具の失敗", "host の失敗"], "写し #5078": [UNCLASSIFIED] }],
  ["writeTargetRefs", "書く先の pass の前の ref の比較", { "決定 0378 決定8": ["宣言が覚えた repo と違う失敗"], "写し #5078": [UNCLASSIFIED] }],
  ["heldRootRefs", "hold した根の食い違いを問う前の ref の比較", { "決定 0378 決定8": ["宣言が覚えた repo と違う失敗"], "決定 0419 決定1": [UNCLASSIFIED] }],
  ["landingCandidates", "着地の根の候補の読み", { "写し #5078": [UNCLASSIFIED] }],
  ["workbenchOpening", "作業台を開く手", {
    "写し #5112": [
      "名前の場所の側の失敗", "git の道具の失敗", "host の失敗", "止まりを立て済みの失敗", "drift", "repo の食い違い", "宣言が覚えた repo と違う失敗", "宣言と実態のずれ", "読めない checkout",
    ],
    "写し #5078": [UNCLASSIFIED],
  }],
  ["commitPresence", "commit が手元に在るかの読み", { "写し #5112": ["git の道具の失敗", "host の失敗"], "写し #5078": [UNCLASSIFIED] }],
  ["workbenchRefs", "作業台から消す ref の一覧の読み", { "写し #5112": ["git の道具の失敗", "host の失敗", "読めない checkout"], "写し #5078": [UNCLASSIFIED] }],
  ["takenInWorkbench", "取り込んだ後の作業台の判定の読み", {
    "写し #5112": ["名前の場所の側の失敗", "git の道具の失敗", "host の失敗", "読めない checkout"],
    "写し #5078": [UNCLASSIFIED],
  }],
  ["hiddenGitignores", "隠れた .gitignore の検査", {
    "決定 0499 決定5": ["名前の場所の側の失敗", "git の道具の失敗", "host の失敗", "読めない checkout", UNCLASSIFIED],
  }],
  ["missingCarriedObjects", "運べなかった object を名指す読み", { "写し #5112": ["git の道具の失敗", "host の失敗", "読めない checkout"], "写し #5078": [UNCLASSIFIED] }],
  ["returnBranchValue", "worker の tip が持つ他の task の commit を数えるときの帰り先の値", {
    "写し #5112": ["git の道具の失敗", "host の失敗", "止まりを立て済みの失敗", "drift", "宣言が覚えた repo と違う失敗", "宣言と実態のずれ"],
    "写し #5078": [UNCLASSIFIED],
  }],
  ["withheldSectionPaths", "届けない節の宣言が名指す file の読み", { "写し #5112": ["git の道具の失敗", "host の失敗"], "写し #5078": [UNCLASSIFIED] }],
  ["skillEnumeration", "worker の skill の列挙の読み", { "決定 0025 決定6": [UNCLASSIFIED] }],
  ["checkoutFiles", "checkout の skill と subagent の file の読み", { "写し #5078": [UNCLASSIFIED] }],
  ["moonshotKey", "Moonshot の鍵の読み", { "決定 0331 決定5": [UNCLASSIFIED] }],
  ["claudeCliVersion", "Claude CLI の版の読み", { "写し #5078": [UNCLASSIFIED] }],
  ["codexCapability", "Codex の封じ込め能力の読み", { "写し #5078": [UNCLASSIFIED] }],
  ["codexUsageRecheck", "Codex の exit の後の使用量の読み", { "写し #5078": [UNCLASSIFIED] }],
  ["usageScreen", "使用量の画面の合成の読み", { "写し #5078": [UNCLASSIFIED] }],
  ["stalledCheckoutMove", "途中で止まった checkout の移動の目標の読み", { "写し #5112": ["git の道具の失敗", "host の失敗"], "写し #5078": [UNCLASSIFIED] }],
  ["commitTaskLog", "commit を書いた task の作業記録の読み", { "決定 0551 決定10": ["git の道具の失敗", "host の失敗", "止まりを立て済みの失敗", "drift"], "写し #5078": [UNCLASSIFIED] }],
  ["deletionCommit", "削除の扉の commit の読み", { "決定 0427 決定1": ["git の道具の失敗", "host の失敗"], "写し #5078": [UNCLASSIFIED] }],
  ["checkoutRemote", "checkout の remote の設定の読み", { "写し #5112": ["git の道具の失敗", "host の失敗", "読めない checkout"], "写し #5078": [UNCLASSIFIED] }],
  ["checkoutOriginValue", "網に出る呼び出しの名義を決める origin の読み", { "写し #5112": ["git の道具の失敗", "host の失敗"], "写し #5078": [UNCLASSIFIED] }],
  ["installationToken", "仲介が repo の token を出すかの読み", { "決定 0093 決定8": ["remote の側の失敗"], "写し #5078": [UNCLASSIFIED] }],
  ["registryDefaultBranch", "registry clone の origin/HEAD の読み", { "決定 0427 決定2": ["git の道具の失敗"], "写し #5112": ["host の失敗"], "写し #5078": [UNCLASSIFIED] }],
  ["historyCommits", "history に載せる commit の題の読み", { "決定 0551 決定10": ["git の道具の失敗", "host の失敗", "止まりを立て済みの失敗", "drift", UNCLASSIFIED] }],
  ["completionDeclaration", "task の完了が照らされる宣言(答える項目と PR 本文の形)の読み", { "写し #5112": ["git の道具の失敗", "host の失敗", "止まりを立て済みの失敗"], "写し #5078": [UNCLASSIFIED] }],
  ["sessionCommits", "session の commit の題の読み", { "写し #5672": ["git の道具の失敗", "host の失敗", "止まりを立て済みの失敗", UNCLASSIFIED] }],
  ["verbSurface", "task に開いた GitHub の操作と盤面の sandbox の verb の読み", {
    "写し #5034": ["止まりを立て済みの失敗"],
    "写し #5112": ["drift", "解決できない agent"],
    "写し #5078": [UNCLASSIFIED],
  }],
])("%s: %sは、どの族も「読めない」に数える", (read, _, reached) => {
  const unreached = Object.keys(FAMILIES).filter((name) => !Object.values(reached).flat().includes(name));
  expect(declared(read)).toEqual({ unreadable: { ...reached, "届かない": unreached }, passed: [] });
});

it.each<[Declared, string]>([
  ["boardCgroup", "決定 0099 決定5"],
  ["containerEmpty", "決定 0099 決定3"],
  ["leftoverContainers", "遅れ 0109 決定5 #5128"],
  ["upstreamToolList", "遅れ 0327 決定7 #5524"],
  ["containerCreation", "決定 0099 決定5"],
  ["workerShare", "決定 0477 決定7"],
  ["allotmentCounts", "写し #5078"],
  ["workerAreaWritable", "決定 0477 決定7"],
  ["workerAreaFree", "写し #5078"],
  ["codexConformance", "決定 0098 決定4"],
  ["codexResponse", "決定 0098 決定4"],
  ["codexAppServerCall", "写し #5078"],
  ["checkoutSkillPath", "写し #5078"],
  ["linkedWorktreeInside", "決定 0481 決定4"],
  ["heldCheckoutFiles", "写し #5078"],
  ["closedTranscript", "決定 0432 決定1"],
  ["closedStderrTail", "写し #5078"],
  ["sessionDirNames", "写し #5078"],
  ["untrustedPath", "写し #5078"],
  ["copiedFileSize", "写し #5078"],
  ["freeSpace", "写し #5078"],
  ["brokerBody", "写し #5078"],
  ["protectedHistory", "写し #5078"],
  ["registryStopOpen", "写し #5078"],
  ["harnessCliVersion", "写し #5078"],
  ["comparedPath", "決定 0040"],
  ["humanSurfaceProbe", "決定 0036"],
  ["sandboxProbe", "決定 0033"],
])("%s: 型の付かない失敗だけが届く読みも、どの族も「読めない」に数える(%s)", (read, from) => {
  expect(declared(read)).toEqual({ unreadable: { [from]: [UNCLASSIFIED], "届かない": Object.keys(FAMILIES).filter((name) => name !== UNCLASSIFIED) }, passed: [] });
});

it.each<[Stage, string, string]>([
  ["quietHand", "goOn", "写し #5129"],
  ["boardCallProcess", "noAnswer", "写し #5129"],
  ["loggedHand", "logged", "写し #5129"],
  ["containedProcessError", "countNeverSpawned", "決定 0118 決定3"],
  ["ledgerCutMark", "log", "写し #5129"],
  ["transcriptLost", "reportOnce", "決定 0149 決定4"],
  ["sessionCloseHand", "unclosedSession", "決定 0344 決定1"],
  ["unclosedSessionRecovery", "unclosedSession", "決定 0344 決定2"],
  ["sessionDirRemoval", "logged", "写し #5129"],
  ["writtenWorkbenchRemoval", "sayWhatIsLeft", "決定 0401 決定1"],
])("%s: 型の付かない失敗だけが届く段は、型に依らず %s へ行く(%s)", (stage, to, from) => {
  expect(column(stage)).toEqual(Object.keys(FAMILIES).map((name) => `${name}: ${to}(${name === UNCLASSIFIED ? from : "届かない"})`));
});

it("Board call の置き場の段は、型に依らず、区画が尽きたことだけを答えにする手へ行く", () => {
  const to = "nullIfAreaFull(決定 0477 決定6)";
  expectColumn("boardCallPlace", "nullIfAreaFull", { "git の道具の失敗": to, "host の失敗": to, [UNCLASSIFIED]: to });
});

it("読む場所の基準を確かめる段は、場所を止めない失敗と最初の撮りの確認に落ちた失敗を素のまま通し、残りを読む場所の包みに入れる", () => {
  const wrapped = "wrapWithPlace(決定 0443 決定3)";
  expectColumn("readPlaceBaseline", "wrapWithPlace", {
    "名前の場所の側の失敗": wrapped,
    "git の道具の失敗": wrapped,
    "host の失敗": "passOn(決定 0433 決定5)",
    "上限を超える写し": "passOn(決定 0477 決定3)",
    "止まりを立て済みの失敗": "passOn(決定 0444 決定4)",
    "動いた ref": wrapped,
    "drift": wrapped,
    "repo の食い違い": "passOn(決定 0399 決定5)",
    "宣言が覚えた repo と違う失敗": wrapped,
    "最初の撮りの確認に落ちた失敗": "passOn(決定 0373 決定13)",
    "最初の撮りの確認で名前を引けなかった失敗": "passOn(写し #5099)",
    "宣言と実態のずれ": wrapped,
    [UNCLASSIFIED]: wrapped,
  });
});

it("作業台の `board/*` を引き直せなければ、名前の場所の側と host の失敗、読めない作業台を人間への答えで言い、ref を消す手と branch を進める手は型に依らず先へ進む", () => {
  const goOn = "goOn(写し #5129)";
  const leaveToHuman = "leaveToHuman(写し #5129)";
  expectColumn("workbenchRepoint", "goOn", {
    "名前の場所の側の失敗": "sayWhy(決定 0411 決定5)",
    "host の失敗": "sayWhy(写し #5129)",
    "上限を超える写し": "sayWhy(写し #5129)",
    "git の道具の失敗": goOn,
    "止まりを立て済みの失敗": goOn,
    "drift": goOn,
    "repo の食い違い": goOn,
    "宣言が覚えた repo と違う失敗": goOn,
    "宣言と実態のずれ": goOn,
    "読めない checkout": "sayWhy(決定 0427 決定3)",
    [UNCLASSIFIED]: goOn,
  });
  expectColumn("workbenchRefRemoval", "goOn", { "git の道具の失敗": goOn, "host の失敗": goOn, [UNCLASSIFIED]: goOn });
  expectColumn("workbenchAdvance", "leaveToHuman", {
    "git の道具の失敗": leaveToHuman,
    "host の失敗": leaveToHuman,
    "読めない checkout": leaveToHuman,
    [UNCLASSIFIED]: leaveToHuman,
  });
});

it("開けなかった作業台の文は、名前の場所の側の失敗だけをその文のまま言い、残りは開き直す手を言う", () => {
  const typed = ["git の道具の失敗", "host の失敗", "止まりを立て済みの失敗", "drift", "repo の食い違い", "宣言が覚えた repo と違う失敗", "宣言と実態のずれ", "読めない checkout"];
  expectColumn("workbenchNotOpened", "sayRetry", {
    ...Object.fromEntries(typed.map((name) => [name, "sayRetry(写し #5112)"])),
    "名前の場所の側の失敗": "sayRefusal(決定 0411 決定5)",
    [UNCLASSIFIED]: "sayRetry(写し #5078)",
  });
});

it("読みの入口は、同期の形も非同期の形も、読めた値か読めない理由を返し、数えない失敗を同じ object のまま投げる", async () => {
  const [folded, passed] = [FAMILIES["drift"]!, FAMILIES["止まりを立て済みの失敗"]!];

  expect(tryRead("prHeadFetch", () => "sha")).toEqual({ ok: true, value: "sha" });
  expect(await tryReadAsync("prHeadFetch", async () => "sha")).toEqual({ ok: true, value: "sha" });

  const read = await tryReadAsync("prHeadFetch", async () => { throw folded; });
  expect(read.ok ? undefined : read.reason).toBe(folded);
  await expect(tryReadAsync("prHeadFetch", async () => { throw passed; })).rejects.toBe(passed);
});

it("非同期の読みは、promise を返す前に投げられた失敗も同じ宣言で受ける", async () => {
  const [folded, passed] = [FAMILIES["drift"]!, FAMILIES["止まりを立て済みの失敗"]!];

  const read = await tryReadAsync("prHeadFetch", () => { throw folded; });
  expect(read.ok ? undefined : read.reason).toBe(folded);
  await expect(tryReadAsync("prHeadFetch", () => { throw passed; })).rejects.toBe(passed);
});
