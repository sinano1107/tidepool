// scripts/test-durations.json を、PR の直近の成功した CI の実測で書き直す(main の run は test を飛ばすことがある)。
// shard の偏りが目立ってきたら手で回して commit する(scripts/test-sequencer.ts)。
// PR の CI の test は ubuntu だけで走る(ADR 0534 決定1)ので、その shard の報告を使う。
//   npx tsx scripts/update-test-durations.ts [run-id]
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

type Report = { testResults: { name: string; startTime: number; endTime: number }[] };

const gh = (...args: string[]) => execFileSync("gh", args, { encoding: "utf8" }).trim();

/** The newest successful PR run that kept shard reports; one that only took in documents skips the test jobs and has none. */
function newestReportedRun(): string {
  const ids = gh("run", "list", "--workflow", "ci.yml", "--event", "pull_request", "--status", "success", "--limit", "20", "--json", "databaseId", "-q", ".[].databaseId");
  const hasReport = (id: string) =>
    gh("api", `repos/{owner}/{repo}/actions/runs/${id}/artifacts`, "-q", 'any(.artifacts[]; (.name | startswith("vitest-report-ubuntu-")) and (.expired | not))') === "true";
  const id = ids.split("\n").filter(Boolean).find(hasReport);
  if (!id) throw new Error("none of the last 20 successful PR runs has a shard report");
  return id;
}

const runId = process.argv[2] ?? newestReportedRun();

const dir = mkdtempSync(path.join(tmpdir(), "test-durations-"));
try {
  gh("run", "download", runId, "--pattern", "vitest-report-ubuntu-*", "--dir", dir);
  const durations: Record<string, number> = {};
  for (const artifact of readdirSync(dir)) {
    const report = JSON.parse(readFileSync(path.join(dir, artifact, "vitest-report.json"), "utf8")) as Report;
    for (const file of report.testResults) {
      // runner の checkout は .../work/<repo>/<repo>/ の下にある
      const relative = file.name.replace(/^.*\/work\/[^/]+\/[^/]+\//, "");
      durations[relative] = Math.round((file.endTime - file.startTime) / 100) / 10;
    }
  }
  const sorted = Object.fromEntries(Object.entries(durations).sort(([a], [b]) => (a < b ? -1 : 1)));
  const out = path.join(import.meta.dirname, "test-durations.json");
  writeFileSync(out, `${JSON.stringify(sorted, null, 2)}\n`);
  console.log(`run ${runId}: ${Object.keys(sorted).length} files -> ${path.relative(process.cwd(), out)}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
