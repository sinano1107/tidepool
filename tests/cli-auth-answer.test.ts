import { afterEach, expect, it } from "vitest";
import { createClaudeCliAuthCheck } from "../src/claude-cli-auth.js";
import { quarantineCliAuthForProvider } from "../src/cli-auth.js";
import { boardCallStream, cliFailureStream } from "./fakes.js";
import { api, bootTidepool, type Tidepool } from "./harness.js";

/** ADR 0098 決定6 の**配線**だけを言う: `bootTidepool` の `cliAuth` を server が
 *  `providerCliAuth.anthropic` へ畳み込むので、anthropic の確認回答の再検証はその
 *  probe が受ける。resource 単位の門・解除・盤面全体が止まらないことは provider に
 *  依らないので、最下位 seam の cli-auth-provider.test.ts と、HTTP 写像を言う
 *  quarantine-provider-auth.test.ts が1度ずつ言う(ADR 0107 決定3)。 */
const ANTHROPIC_QUESTION_TITLE =
  "anthropic authentication is unavailable — pickup of anthropic-speaking agents is stopped";

let t: Tidepool;
afterEach(() => t?.stop());

it("CLI が認証を諦めた失敗が続く間は確認回答を拒否して question を開いたまま保ち、認証が戻れば受理する(ADR 0542 決定1)", async () => {
  let loggedIn = false;
  t = await bootTidepool({
    cliAuth: createClaudeCliAuthCheck(async () =>
      loggedIn
        ? { exitCode: 0, stdout: boardCallStream({ is_error: false, result: "OK" }) }
        : { exitCode: 1, stdout: cliFailureStream("authentication_failed", null) },
    ),
  });
  quarantineCliAuthForProvider(t.db, "anthropic", t.clock.now());
  const tasks = (await api(t.baseUrl, "GET", "/api/tasks")).json as any[];
  const question = tasks.find((task) => task.title === ANTHROPIC_QUESTION_TITLE);

  const response = await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, {
    answers: ["authentication restored"],
  });
  const after = (await api(t.baseUrl, "GET", `/api/tasks/${question.id}`)).json;

  expect({
    status: response.status,
    error: response.json.error,
    questionStatus: after.status,
  }).toEqual({
    status: 409,
    error: "anthropic authentication is still unavailable: CLI reported authentication_failed with no API status",
    questionStatus: "todo",
  });

  loggedIn = true;
  const accepted = await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, {
    answers: ["authentication restored"],
  });
  expect(accepted.status).toBe(200);
});
