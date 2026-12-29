import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeRegistryMark } from "../src/belonging-mark.js";
import { requireBoardHome, resolveBoardPlaces } from "../src/board-home.js";
import { DEFAULT_AGENT_NAME, DEFAULT_WORKSPACE_NAME } from "../src/defaults.js";
import {
  assertValidAgentName,
  assertValidWorkspaceName,
  isBuiltInAgentName,
  type Registry,
} from "../src/registry.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const TEMPLATE_ROOT = join(ROOT, "templates", "registry");

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] })
    .toString()
    .trim();
}

function copyTemplate(source: string, destination: string): void {
  mkdirSync(dirname(destination), { recursive: true });
  writeFileSync(destination, readFileSync(join(TEMPLATE_ROOT, source)));
}

function main(): void {
  // ADR 0436 決定1: 盤面と同じ家を解決し、registry clone は家の中の固定のパスにある
  const { home, registryDir, workspacesDir } = resolveBoardPlaces(process.env);
  const homeId = requireBoardHome(home);
  if (!existsSync(registryDir)) throw new Error(`no registry clone at ${registryDir} — clone the registry repository there first`);

  // TIDEPOOL_AUDITOR は読まない —— Auditor の既定は組み込みで種に無い(ADR 0117 決定1)
  const agentName = process.env.TIDEPOOL_AGENT ?? DEFAULT_AGENT_NAME;
  const workspaceName = process.env.TIDEPOOL_WORKSPACE ?? DEFAULT_WORKSPACE_NAME;
  const emptyRegistry: Registry = { commit: "", agents: {}, authority: {}, workspaces: {}, proxiedServers: {} };
  assertValidAgentName(emptyRegistry, agentName);
  // 空の registry に対する名前検査は組み込みを知らない —— 既定 agent が組み込みの
  // 名前を取れば、種まき自身が静かな shadow を作ることになる(ADR 0117 決定2)
  if (isBuiltInAgentName(agentName)) {
    throw new Error(`TIDEPOOL_AGENT must not name the built-in agent "${agentName}"`);
  }
  assertValidWorkspaceName(emptyRegistry, workspaceName);
  const workspaceDir = join(workspacesDir, workspaceName);

  if (existsSync(workspaceDir)) {
    let gitRoot: string;
    try {
      gitRoot = git(workspaceDir, "rev-parse", "--show-toplevel");
    } catch {
      throw new Error(`${workspaceDir} exists but is not a git repository`);
    }
    if (realpathSync(gitRoot) !== realpathSync(workspaceDir)) {
      throw new Error(`${workspaceDir} exists but is not a git repository`);
    }
  }

  try {
    git(registryDir, "remote", "get-url", "origin");
  } catch {
    throw new Error(`${registryDir} has no origin remote`);
  }
  git(registryDir, "fetch", "--quiet", "origin");
  const remoteRefs = git(registryDir, "ls-remote", "--heads", "--tags", "origin");
  if (remoteRefs.includes("refs/heads/main")) {
    throw new Error(
      "origin/main is not empty; init-registry only seeds an empty remote and does not repair an existing registry",
    );
  }
  if (remoteRefs) {
    throw new Error(
      "origin is not empty; init-registry only seeds an empty remote and does not repair an existing registry",
    );
  }

  let localCommitExists = true;
  try {
    git(registryDir, "rev-parse", "--verify", "--quiet", "HEAD");
  } catch {
    localCommitExists = false;
  }
  if (localCommitExists) throw new Error(`${registryDir} already has a local commit`);
  if (git(registryDir, "status", "--porcelain")) {
    throw new Error(`${registryDir} has local changes; init-registry will not overwrite them`);
  }

  copyTemplate("agents/default-agent.md", join(registryDir, "agents", `${agentName}.md`));
  copyTemplate("authority/standard.yaml", join(registryDir, "authority", "standard.yaml"));
  const workspaces = readFileSync(join(TEMPLATE_ROOT, "workspaces.yaml"), "utf8").replace(
    "__TIDEPOOL_WORKSPACE__",
    workspaceName,
  );
  writeFileSync(join(registryDir, "workspaces.yaml"), workspaces);
  // ADR 0436 決定3: 種の commit が、この盤面の家の所属の印を持つ
  const mark = writeRegistryMark(registryDir, homeId);
  git(
    registryDir,
    "add",
    `agents/${agentName}.md`,
    "authority/standard.yaml",
    "workspaces.yaml",
    mark,
  );
  git(registryDir, "commit", "-m", "Seed Tidepool registry");
  git(registryDir, "push", "-u", "origin", "HEAD:main");

  if (!existsSync(workspaceDir)) {
    mkdirSync(workspacesDir, { recursive: true });
    git(workspacesDir, "init", "-b", "main", workspaceDir);
    const name = git(registryDir, "config", "user.name");
    const email = git(registryDir, "config", "user.email");
    git(
      workspaceDir,
      "-c",
      `user.name=${name}`,
      "-c",
      `user.email=${email}`,
      "commit",
      "--allow-empty",
      "-m",
      "Initial workspace",
    );
  }

  process.stdout.write(`Registry seeded with agent "${agentName}" and workspace "${workspaceName}".\n\nNext steps:\n1. Start Tidepool with the same environment: npm start\n2. Open the WebUI.\n`);
}

try {
  main();
} catch (error) {
  process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
