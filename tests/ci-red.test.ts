import { expect, it } from "vitest";
import { ciRedKind, codeFailures, type PrCheck } from "../src/github.js";

// ADR 0516 決定2: CI 修理子の判定は GitHub の CheckConclusionState と StatusState を閉じた語彙で読む。merge の門の色(CiStatus)とは別の分類
const check = (verdict: string | null, name = "test"): PrCheck => ({ name, verdict });

it("実行中の check が残る間は、コードの失敗があっても running", () => {
  expect(ciRedKind([check("FAILURE"), check(null)])).toBe("running");
  expect(ciRedKind([check("FAILURE"), check("PENDING")])).toBe("running");
  expect(ciRedKind([check("FAILURE"), check("EXPECTED")])).toBe("running");
});

it.each(["FAILURE", "TIMED_OUT", "STARTUP_FAILURE", "ERROR"])("%s が1つでもあればコードの失敗 —— cancel や承認待ちと並んでも", (verdict) => {
  expect(ciRedKind([check("SUCCESS"), check(verdict)])).toBe("code_failure");
  expect(ciRedKind([check("CANCELLED"), check("ACTION_REQUIRED"), check(verdict)])).toBe("code_failure");
});

it("cancel だけなら cancelled、承認待ちがあれば action_required", () => {
  expect(ciRedKind([check("SUCCESS"), check("CANCELLED")])).toBe("cancelled");
  expect(ciRedKind([check("CANCELLED"), check("ACTION_REQUIRED")])).toBe("action_required");
});

it("赤が無ければ null —— 通ったもの・飛ばしたもの・中立と、check の無い PR", () => {
  expect(ciRedKind([check("SUCCESS"), check("SKIPPED"), check("NEUTRAL")])).toBeNull();
  expect(ciRedKind([])).toBeNull();
});

it("知らない判定値と STALE は終わっていない run として待つ", () => {
  expect(ciRedKind([check("FAILURE"), check("SOMETHING_NEW")])).toBe("running");
  expect(ciRedKind([check("FAILURE"), check("STALE")])).toBe("running");
});

it("コードの失敗の名前だけを並べる", () => {
  expect(codeFailures([check("FAILURE", "test (ubuntu)"), check("CANCELLED", "test (macos)"), check("TIMED_OUT", "check"), check("SUCCESS", "lint")]))
    .toEqual(["test (ubuntu)", "check"]);
});
