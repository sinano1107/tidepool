// ADR 0453 決定7 / ADR 0445 テスト3: 盤面が GitHub に書く本文の組み立て —— agent の書いた中身を無害化し、盤面の後置は素のまま足す。
import { bodyLength, GITHUB_BODY_MAX } from "./github-verbs.js";

/** 閉じるキーワード + issue の参照(GitHub の "Linking a pull request to an issue" の形)と、@ の名指し(個人と team)。
 *  どの一致も語の字で終わる —— 次の一致は語の字の直後に始まれず、包み同士が接して連なりが伸びることが無い。 */
const ACTIVE =
  /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?[ \t]*(?:\r?\n[ \t]*)?(?:#\d+|GH-\d+|[\w.-]+\/[\w.-]+#\d+|https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:issues|pull)\/\d+)|(?<!\w)@\w(?:[\w-]*\w)?(?:\/\w(?:[\w-]*\w)?)?/gi;

/** 一致を code span に包む。包みは中身のどの連なりとも長さの違う backtick の連なり —— CommonMark の span は同じ長さの連なりでしか閉じないので、
 *  中身の span の組み方は変わらず、包みは包み同士でだけ組む(中身の span の中の一致は字面に backtick が見えるが code のまま)。
 *  隣の ` と連なったり \ で escape されたりしないよう、そこだけ空白で離す。改行をまたぐ一致は1行に畳む —— 3つ以上の包みが行頭に残ると fence の開きになる。 */
function neutralize(text: string): string {
  const lengths = new Set(text.match(/`+/g)?.map((run) => run.length));
  let size = 1;
  while (lengths.has(size)) size++;
  const tick = "`".repeat(size);
  const wrap = (prose: string) =>
    prose.replace(ACTIVE, (match: string, at: number) => {
      const before = prose[at - 1] === "`" || prose[at - 1] === "\\" ? " " : "";
      return `${before}${tick}${match.replace(/\s*\n\s*/, " ")}${tick}${prose[at + match.length] === "`" ? " " : ""}`;
    });
  // fenced code の行はそのまま、連続する地の文の行はまとめて包む(参照はキーワードの後で1回改行できる)
  const { lines, closer } = scanLines(text);
  const out: string[] = [];
  let prose: string[] = [];
  for (const { line, code } of lines) {
    if (!code) {
      prose.push(line);
      continue;
    }
    if (prose.length) out.push(wrap(prose.join("\n")));
    prose = [];
    out.push(line);
  }
  if (prose.length) out.push(wrap(prose.join("\n")));
  return out.join("\n") + closer;
}

/** 行ごとに fenced code(開きと閉じの行を含む)かを CommonMark の規則で分け、終わりで開いたままの fence か行頭の `<!--` を閉じる行(`closer`)を返す。
 *  閉じる行は開きと同じ字下げ —— list の項の中の fence を字下げ0で閉じると、項が終わって新しい fence が開き後ろを呑む。
 *  shortcut: 呑む構文は fence と `<!--` だけ見る(閉じない `<pre>` 等の HTML block、`>` の中の fence は見ない)、agent の本文に出たら足す */
function scanLines(text: string): { lines: { line: string; code: boolean }[]; closer: string } {
  let open: { indent: string; mark: string } | null = null;
  const lines: { line: string; code: boolean }[] = [];
  for (const line of text.split("\n")) {
    if (open?.mark === "-->") {
      if (line.includes("-->")) open = null;
      lines.push({ line, code: false });
      continue;
    }
    if (open) {
      const close = /^ {0,3}(`+|~+)[ \t\r]*$/.exec(line)?.[1];
      if (close && close[0] === open.mark[0] && close.length >= open.mark.length) open = null;
      lines.push({ line, code: true });
      continue;
    }
    const fence = /^( {0,3})(`{3,}|~{3,})(.*)/.exec(line);
    // backtick の fence の info に backtick は入らない(CommonMark)
    if (fence && !(fence[2]![0] === "`" && fence[3]!.includes("`"))) open = { indent: fence[1]!, mark: fence[2]! };
    else {
      const comment = /^( {0,3})<!--/.exec(line);
      if (comment && !line.includes("-->", comment[0].length)) open = { indent: comment[1]!, mark: "-->" };
    }
    lines.push({ line, code: open !== null && open.mark !== "-->" });
  }
  return { lines, closer: open ? `\n${open.indent}${open.mark}` : "" };
}

/** agent の書いた中身(`content`)→ 盤面の後置の段落(`trailer`、無害化しない)。GitHub の上限を超えるなら中身を切り、`taskId` を名指す印を付ける。
 *  切るのは無害化の前の中身 —— 包みの途中で切れて開いたままの span が後ろを素に戻すことが無い。測るのは無害化と閉じる行を足した後。 */
export function composeGitHubBody({ content, trailer, taskId }: { content: string | null; trailer: string[]; taskId: string }): string {
  const join = (text: string) => [...(text ? [text] : []), ...trailer].join("\n\n");
  let body = join(neutralize(content ?? ""));
  const chars = [...(content ?? "")];
  let keep = chars.length;
  const marker = `[Cut at GitHub's limit of ${GITHUB_BODY_MAX} characters. The full text is in board task ${taskId}.]`;
  // 包みと閉じる行の分だけ字数は切った量どおりには減らない —— 超えた分を削り直して収まるまで回す
  while (bodyLength(body) > GITHUB_BODY_MAX && keep > 0) {
    keep = Math.max(0, keep - (bodyLength(body) - GITHUB_BODY_MAX));
    body = join(`${neutralize(chars.slice(0, keep).join(""))}\n\n${marker}`);
  }
  return body;
}
