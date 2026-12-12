import { spawnSync } from "node:child_process";
import { checkLocalhostBind, checkNodeVersion } from "./test-runtime-check.mjs";

checkNodeVersion();

async function loadBetterSqlite3() {
  try {
    await import("better-sqlite3");
    return true;
  } catch (error) {
    if (!String(error).includes("NODE_MODULE_VERSION")) throw error;
    return false;
  }
}

if (!(await loadBetterSqlite3())) {
  console.warn("better-sqlite3 was built for a different Node ABI; rebuilding it for the active Node.");
  const npm = process.env.npm_execpath;
  const rebuild = spawnSync(npm ? process.execPath : "npm", npm ? [npm, "rebuild", "better-sqlite3"] : ["rebuild", "better-sqlite3"], {
    stdio: "inherit",
  });
  if (rebuild.status !== 0) process.exit(rebuild.status ?? 1);
  if (!(await loadBetterSqlite3())) {
    console.error("better-sqlite3 still cannot load after rebuilding.");
    process.exit(1);
  }
}

await checkLocalhostBind();
