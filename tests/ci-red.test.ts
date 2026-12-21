import { expect, it } from "vitest";
import { ciRepairVerdict, codeFailures, type PrCheck } from "../src/github.js";

// ADR 0516 決定2: CI 修理子の判定は GitHub の CheckConclusionState と StatusState を閉じた語彙で読む。merge の門の色(CiStatus)とは別の分類
const check = (verdict: string | null, name = "test"): PrCheck => ({ name, verdict });

it("実行中の check が残る間は、コードの失敗があっても running", () => {
  expect(ciRepairVerdict([check("FAILURE"), check(null)])).toBe("running");
  expect(ciRepairVerdict([check("FAILURE"), check("PENDING")])).toBe("running");
  expect(ciRepairVerdict([check("FAILURE"), check("EXPECTED")])).toBe("running");
});

it.each(["FAILURE", "TIMED_OUT", "STARTUP_FAILURE", "ERROR"])("%s が1つでもあればコードの失敗 —— cancel や承認待ちと並んでも", (verdict) => {
  expect(ciRepairVerdict([check("SUCCESS"), check(verdict)])).toBe("code_failure");
  expect(ciRepairVerdict([check("CANCELLED"), check("ACTION_REQUIRED"), check(verdict)])).toBe("code_failure");
});

it("cancel だけなら cancelled、承認待ちがあれば action_required", () => {
  expect(ciRepairVerdict([check("SUCCESS"), check("CANCELLED")])).toBe("cancelled");
  expect(ciRepairVerdict([check("CANCELLED"), check("ACTION_REQUIRED")])).toBe("action_required");
});

it("赤が無ければ null —— 通ったもの・飛ばしたもの・中立と、check の無い PR", () => {
  expect(ciRepairVerdict([check("SUCCESS"), check("SKIPPED"), check("NEUTRAL")])).toBeNull();
  expect(ciRepairVerdict([])).toBeNull();
});

it("知らない判定値は終わっていない run として待つ", () => {
  expect(ciRepairVerdict([check("FAILURE"), check("SOMETHING_NEW")])).toBe("running");
});

// STALE は GitHub が付ける最終の判定で、もう終わらない run —— 待てばコードの失敗を永久に止める。赤でもないので、それだけなら null
it("STALE はコードの失敗を待たせず、それだけなら赤ではない", () => {
  expect(ciRepairVerdict([check("FAILURE"), check("STALE")])).toBe("code_failure");
  expect(ciRepairVerdict([check("SUCCESS"), check("STALE")])).toBeNull();
});

it("コードの失敗の check だけを並べる", () => {
  expect(codeFailures([check("FAILURE", "test (ubuntu)"), check("CANCELLED", "test (macos)"), check("TIMED_OUT", "check"), check("SUCCESS", "lint")]))
    .toEqual([check("FAILURE", "test (ubuntu)"), check("TIMED_OUT", "check")]);
});
