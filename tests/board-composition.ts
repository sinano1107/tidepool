import type { BoardComposition } from "../src/server-options.js";
import { FakeClock, FakeTranslationClient } from "./fakes.js";
import { TEST_CREDENTIAL } from "./harness.js";
import { TEST_BOARD_HOME } from "./registry-fixture.js";

/** 盤面1台ぶんの合成の入力(`buildServerOptions` に渡す)。registry は無く、どのパスも存在しない場所を指す。 */
export function composition(): BoardComposition {
  const clock = new FakeClock();
  return {
    port: 0,
    mcpPort: 0,
    credential: TEST_CREDENTIAL,
    clock,
    registryDir: undefined,
    registryMode: "purely-local",
    logDir: "/nonexistent/worker-logs",
    workspaceName: "sandbox",
    workspacesDir: "/nonexistent/workspaces",
    workspacesDirSource: "configured",
    defaultAgentName: "tako",
    auditorName: "shako",
    interviewerName: "suzumedai",
    boardState: [],
    boardHomeId: TEST_BOARD_HOME,
    moonshotApiKeyFile: "/nonexistent/moonshot-api-key",
    homeCredentials: { apiTokenFile: "/nonexistent/api-token", hostRelaySecretFile: "/nonexistent/host-relay-secret", proxiedMcpTokensFile: "/nonexistent/proxied-mcp-tokens.yaml" },
    codexHome: "/nonexistent/codex-home",
    codexHomesDir: "/nonexistent/codex-homes",
    codexExecutable: "/nonexistent/bin/codex",
    codexOnPath: false,
    githubAuth: undefined,
    githubTokenFile: undefined,
    proxiedEndpoints: () => ({}),
    vapid: undefined,
    translationClient: () => new FakeTranslationClient(),
    cliAuthExpiresAt: undefined,
  };
}
