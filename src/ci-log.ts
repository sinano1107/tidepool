/** ADR 0516 決定7: one failed job's error locations, cut from `gh run view --log-failed`. `job` is GitHub's job name, which carries the
 *  matrix values (OS, shard) as `test (macos-latest, 4/5)`. `truncated` says the text was shortened; an empty `text` with it set means the
 *  job's excerpt was left out because the excerpts before it used up the budget. */
export interface CiFailureExcerpt {
  job: string;
  text: string;
  truncated: boolean;
}

/** What the board learned of a CI repair's failed job logs: the runs the failing checks name, those whose logs could not be read, and the
 *  excerpts cut from the rest. */
export interface CiFailureLogs {
  runIds: string[];
  unreadRunIds: string[];
  excerpts: CiFailureExcerpt[];
}

/** Bounds on what one CI repair's purpose quotes, whatever the repo's matrix: enough per job for the first few error blocks, and a total
 *  that keeps the purpose a readable size however many jobs fail. */
const JOB_CAP = 3000;
const TOTAL_CAP = 12_000;

/** `<job>\t<step>\t<timestamp> <text>`; the job's first line starts its timestamp with a BOM. */
const LOG_LINE = /^([^\t]+)\t[^\t]*\t\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z ?(.*)$/;
/** gh writes the log's colour codes in caret notation. */
const COLOUR = /\^\[\[[0-9;]*m/g;
/** vitest's failure summary opens with a titled rule (Failed Tests / Failed Suites / Unhandled Errors) and each block ends with a bare one. */
const VITEST_TITLE = /^⎯+ (Failed|Unhandled) /;
const VITEST_RULE = /^⎯+(\[\d+\/\d+\]⎯)?$/;
/** Playwright's list reporter numbers each failure's block after the run: `  1) e2e/x.spec.ts:4:1 › …`. */
const PLAYWRIGHT_FIRST = /^ {2}1\) /;
const EXIT_LINE = "##[error]Process completed with exit code";

/** ADR 0516 決定7: each failed job's error locations, in log order, from each run's `--log-failed` output. A vitest job gives its failure
 *  summary and a Playwright job its numbered failures, each kept from the start; any other job gives the failed step's output —— from
 *  the step's header to the runner's exit line, keeping the `##[error]` lines a problem matcher writes (tsc) —— kept from the end,
 *  where a step stopped by a time limit says why. A job with none of these is left out. */
export function ciFailureExcerpts(logs: string[]): CiFailureExcerpt[] {
  let budget = TOTAL_CAP;
  return logs.flatMap((log) =>
    [...jobLines(log)].flatMap(([job, lines]) => {
      const { text: whole, keepEnd } = errorText(lines);
      if (whole === "") return [];
      const cap = Math.min(JOB_CAP, budget);
      const text = whole.length <= cap ? whole : keepEnd ? whole.slice(whole.length - cap) : whole.slice(0, cap);
      budget -= text.length;
      return [{ job, text, truncated: text.length < whole.length }];
    }),
  );
}

function jobLines(log: string): Map<string, string[]> {
  const jobs = new Map<string, string[]>();
  for (const line of log.split(/\r?\n/)) {
    const match = LOG_LINE.exec(line);
    if (!match) continue;
    const [, job = "", text = ""] = match;
    if (!jobs.has(job)) jobs.set(job, []);
    jobs.get(job)!.push(text.replace(COLOUR, ""));
  }
  return jobs;
}

function errorText(lines: string[]): { text: string; keepEnd: boolean } {
  const text = (kept: string[]) => kept.join("\n").trim();
  const vitest = lines.findIndex((line) => VITEST_TITLE.test(line));
  // through the last bare rule; a log cut before one runs to its end
  if (vitest >= 0) return { text: text(lines.slice(vitest, lines.length - [...lines].reverse().findIndex((line) => VITEST_RULE.test(line)))), keepEnd: false };
  const error = lines.findIndex((line) => line.startsWith("##[error]"));
  if (error < 0) return { text: "", keepEnd: false };
  const exit = lines.findIndex((line, i) => i >= error && line.startsWith(EXIT_LINE));
  const end = exit >= 0 ? exit : error + 1;
  const playwright = lines.findIndex((line, i) => i < end && PLAYWRIGHT_FIRST.test(line));
  if (playwright >= 0) return { text: text(lines.slice(playwright, end)), keepEnd: false };
  return { text: text(lines.slice(lines.lastIndexOf("##[endgroup]", error) + 1, end)), keepEnd: true };
}

/** `actions/checkout`'s line after checking out a `pull_request` run's merge ref: `HEAD is now at <short> Merge <head> into <base>`. */
const CHECKOUT_MERGE = /HEAD is now at [0-9a-f]+ Merge ([0-9a-f]{40}) into ([0-9a-f]{40})\b/g;

/** ADR 0516 決定3: the protected branch commit a run tested PR head `head` against —— the base of the merge ref one of its jobs' checkout
 *  names (`gh run view --job <id> --log`). Undefined when the log has no checkout of a merge of that head. */
export function checkoutMergeBase(log: string, head: string): string | undefined {
  return [...log.matchAll(CHECKOUT_MERGE)].find(([, merged]) => merged === head)?.[2];
}
