import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent, listAgentViews, updateAgent } from "../src/agent-create.js";
import { createProfile, listProfileViews, updateProfile } from "../src/profile-create.js";
import { loadRegistry } from "../src/registry.js";
import { createWorkspace, listWorkspaceViews, updateWorkspace } from "../src/workspace-create.js";
import { bootstrapUrl, bootTidepool } from "./harness.js";
import { makePreviewRegistry, TEST_BOARD_HOME } from "./registry-fixture.js";

export interface Preview {
  /** A credential bootstrap URL for the local, disposable preview board. */
  url: string;
  stop: () => Promise<void>;
}

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
}

/**
 * Boot the settings authoring board on disposable state. It deliberately has
 * no worker process, GitHub identity, production-registry input, or configurable
 * push destination. The only remote is the bare repository made here.
 */
export async function bootPreview(): Promise<Preview> {
  const registryDir = await makePreviewRegistry();
  const remoteDir = await mkdtemp(join(tmpdir(), "tidepool-preview-origin-"));
  const workspacesDir = await mkdtemp(join(tmpdir(), "tidepool-preview-workspaces-"));

  try {
    git(remoteDir, "init", "--bare");
    git(registryDir, "remote", "add", "origin", remoteDir);

    // ADR 0052: purely-local。ここの `origin` は**push 先の封じ込め**として在る
    // のであって読み取りの正本ではない(bare repo は空で、`origin/main` はまだ
    // 存在しない)。preview board は authoring 用であって検証用ではないので
    // (ADR 0050)、リモート正本という役をそもそも持たない。
    const registry = { dir: registryDir, mode: "purely-local" as const, homeId: TEST_BOARD_HOME };
    const workspaceDeps = { registry, workspacesBaseDir: workspacesDir };
    const agentDeps = { registry };
    const profileDeps = { registry };
    const board = await bootTidepool({
      workspaceAdmin: {
        create: (input) => createWorkspace(input, { ...workspaceDeps, db: board.db, clock: board.clock }),
        list: () => listWorkspaceViews({ ...workspaceDeps, db: board.db, clock: board.clock }, "configured"),
        update: (input) => updateWorkspace(input, { ...workspaceDeps, db: board.db, clock: board.clock }),
      },
      agentAdmin: {
        create: (input) => createAgent(input, { ...agentDeps, db: board.db, clock: board.clock }),
        list: () => listAgentViews({ ...agentDeps, db: board.db, clock: board.clock }),
        update: (input) => updateAgent(input, { ...agentDeps, db: board.db, clock: board.clock }),
        authorityProfiles: () => Object.keys(loadRegistry(registryDir, "purely-local").authority),
      },
      profileAdmin: {
        create: (input) => createProfile(input, { ...profileDeps, db: board.db, clock: board.clock }),
        list: () => listProfileViews({ ...profileDeps, db: board.db, clock: board.clock }),
        update: (input) => updateProfile(input, { ...profileDeps, db: board.db, clock: board.clock }),
      },
      hostSkills: async () => ["tdd", "review", "design-sync"],
    });

    return {
      url: bootstrapUrl(board.baseUrl),
      stop: async () => {
        try {
          await board.stop();
        } finally {
          await Promise.all([
            rm(registryDir, { recursive: true, force: true }),
            rm(remoteDir, { recursive: true, force: true }),
            rm(workspacesDir, { recursive: true, force: true }),
          ]);
        }
      },
    };
  } catch (error) {
    await Promise.all([
      rm(registryDir, { recursive: true, force: true }),
      rm(remoteDir, { recursive: true, force: true }),
      rm(workspacesDir, { recursive: true, force: true }),
    ]);
    throw error;
  }
}
