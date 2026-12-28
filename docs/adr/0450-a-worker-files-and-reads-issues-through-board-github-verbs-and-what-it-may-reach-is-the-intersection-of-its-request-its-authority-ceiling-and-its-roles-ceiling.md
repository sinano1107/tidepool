# worker は盤面の GitHub の verb で issue を読み・起票する —— 届く範囲は、agent 定義の要求・authority の外向きの上限・役の上限の交わり

**Status 追記: 決定3 の「ラベルの語彙は repo の約束で、盤面が知るものではない」は worker が書く label の話として残る。盤面は、委任された issue の状態を写す label だけは自分で作り、付け外しする([ADR 0546](0546-the-board-puts-labels-on-a-delegated-issue-that-say-who-is-doing-what-derived-from-its-records-and-never-reads-them-back.md) 決定1、2026-12-28、issue #5037)。**

**Status 追記: 決定5 の「registry の reviewer(`agents/fugu.md`、#4034)」は、`review_by` で名指す専用の reviewer `same` に置き換わった。fugu は組み込みのまま差し替えない([ADR 0455](0455-the-implementation-review-is-a-dedicated-reviewer-named-in-review-by-not-a-shadowed-auditor-and-what-the-board-must-guarantee-is-built-as-mechanism-not-written-into-agent-bodies.md) 決定1、2026-12-04)。**

**Status 追記: 決定4 の分類に `external_append`(他の書き手が書いたものに触れない書き込み)が入り、届く範囲の単位は verb から GitHub の操作に、agent 定義の欄は `github_operations` になる。決定5 の review の役の上限は、GitHub の操作で `external_append`、代理 MCP で既定 `external_append`・最大 `external_write` になる([ADR 0495](0495-a-worker-records-and-fixes-issue-dependencies-through-board-github-verbs-and-its-reach-is-granted-per-operation-and-edit-scope.md)、#4590)。**

**Status 追記: 決定6 の「worker のコメントは除かない」は ADR 0451 決定3・4 で改訂 —— worker の verb が書いたコメントは信頼できない書き手の文として purpose から省き、省いたことを URL と書き手の種別で1行告げる。書き手の見出しは残る(2026-11-29、issue #4074)。**

2026-11-29 の grilling(issue #4045)で決定。#4045 は「門の1周で worker が `/implement` の起票・PR・CI 待ちの段で止まる」疑いだったが、
ADR 0447 決定1 で worker は `/implement` を使わず、PR と CI は盤面の仕事(ADR 0395)なので、残ったのは maintainer の方向「worker に
起票させたい」だけだった。worker の session の中で見つけたことは transcript・handoff・PR にしか残らず、人間はどれも細かく読まない
ので、実運用の中では失われる(ADR 0445 決定1 のテスト2)。完了時レビューの findings も、修理子にならなければ判断ログに残るだけで
実装者にも人間にも届かない。実測と調べた範囲は #4045 のコメントに置く。

## 決定

1. **GitHub は盤面の機能で、代理 MCP の対象ではない。** worker は盤面の verb で issue を一覧・閲覧・起票・コメントする。形は
   `gh issue` の subcommand と flag を写す。上流の GitHub MCP を代理すると、上流の版の変化で tool が消えて pickup から外れ
   (ADR 0327 決定7)、拒否は上流の tool の束ね方に縛られる(approve と COMMENT が1つの tool)。盤面の verb なら出す操作だけを
   列挙でき、`GhCliClient` と偽の GitHub で動作を保証できる(ADR 0024 決定2 の「盤面が執行する GitHub 操作の全部」)。
2. **宛先は task の workspace の宣言 `repo` に盤面が固定する。** 引数に repo は無い。宣言 `repo` の無い workspace と、GitHub 身元の
   無い盤面と、issue に連動した木で登録時に記録した repo が今の宣言と食い違うとき(ADR 0430 決定2 —— 番号は repo を跨いで同じ
   issue を指さない)では verb を伏せ、伏せた事実を spawn の記録に残す。伏せた場面で GitHub が要る、または見つけたことを起票
   したいときの行き先は escalate(権限の外の判断・実行の行き詰まり)で、新しい経路は作らない。失敗の扱いは他の verb と同じで、
   GitHub の verb だけの規則は置かない —— agent が直せる失敗だけを拒否文で返し、直せない失敗は回収、資源の停止は観測者が登録し、
   型の付いた失敗だけが資源を止める(ADR 0424 / 0442 / 0433、user token の失効は ADR 0093 決定7)。worker の subagent が呼べば、既存の `mcp__tidepool__*` の拒否が掛かる —— 起票は親の session がし、記録が task と spawn に帰属する。
3. **書き込みは呼ばれた時点で出し、本文末尾に帰属の段落(agent と task)を足し、1呼び出し1行で記録する。** 一覧・閲覧の呼び出しも記録する —— issue の文は後で変わるので、worker が何を読んで判断したかは記録が
   無ければ再構成できない。ラベルとメンションは
   worker が書いたまま出す —— ラベルの語彙は repo の約束で、盤面が知るものではない。件数の上限は置かない: 量産は同じ repo の中で
   閉じれば戻り、人間は task の一覧で気付いて止められ、rate limit は時間で戻る。
4. **届く範囲は3つの交わりで決まる。** agent 定義は使いたい verb と代理 MCP の tool(やりたいこと)を書く。authority profile は
   必須の**外向きの上限**を持つ(できること)—— 分類 `read` / `external_write` / `workspace_or_host_write` のどこまでかで、代理 MCP
   と盤面の GitHub の verb が共有する。GitHub の verb の分類は盤面のコードが固定する(一覧・閲覧は `read`、起票・コメントは
   `external_write`)。authority は盤面の外へ及ぶ行為の範囲を持ち、agent 定義はその agent が何で何を使うかを持つ、の線である。
5. **役は profile を置き換えず、欄ごとに上限を掛ける。** 効く値は profile と役の上限の交わり。受験者は type でなく役で引く
   (受験者の type は作らない —— ADR 0263 決定1 の「本番の work と同じ面」から離れる)。散文の `guidance` は交わりを取れないので、
   今どおり役の文に差し替える。
   - **GitHub の verb の役の上限はコードで固定する。** work は制限なし。review は `external_write` まで —— 範囲外の指摘を起票できるのは、registry の reviewer
     (`agents/fugu.md`、#4034)が要求するときである。Interview の root と出題の監査は `read` —— 実環境を読んで測る仕事を選ぶ役で、書けば実環境の repo に残る(監査は review の type だが、役は Interview の側に引く)。受験者・記憶と routing の修理子(`memory_repair`・`routing_repair`)は空 —— 宛先が本物の repo に固定され、受験者に開ける正当な値が無い。組み込み agent は何も要求しないので、交わりは空になる。
   - **代理 MCP の役の上限は、人間が盤面設定で役ごとに決める。** 既定は work が制限なし、review が `external_write`(ADR 0327 決定3)、
     Interview の root・出題の監査・受験者・記憶と routing の修理子が `read` —— 書き込みは店(context-vault など)を測定や修理のごみで汚すので、人間が明示して開ける。
     置き場が workspace でないのは、受験者の workspace が実環境の名前で、本番の work と分けられないから。
   - **review の代理 MCP の最大 `external_write` はコードの定数**で、盤面設定は下げられるだけ(ADR 0035 の書き込み床)。
   - ADR 0395 に追記は要らない —— 0395 が縛るのは盤面が着地させる内容である。issue の文を実行の入力にするかは repo の持ち主の
     自動化が決め、その入力はもともと誰でも書ける。
6. **issue に連動した task の内容は、本文とコメントのそれぞれに書き手の見出しを付ける。** worker の verb が書いたもの
   (task と agent)、人間が盤面の扉から書いたもの、記録に無い App の文(他の盤面のものを含みうる)、GitHub の login、を盤面の記録で分ける。worker の
   コメントは除かない —— 前の task の訂正が見えないほうが困る。
7. **task が verb で書いた issue とコメントは、後の session の `get_current_task` と人間の task 詳細に出す。** その task 自身の完了時レビューにも渡す(範囲外の指摘を重ねて起票しない)。完了時レビューの修理タスクには、その review が書いた
   ものと、review された task が書いたものも出す(「修理子」の語の二義は #2683)。

## 退けた形

- **worker に `gh` の資格情報を渡す** —— ADR 0024 決定3 を覆し、origin への push の道を開く(ADR 0395)。
- **上流の GitHub MCP を代理する(ADR 0327 決定5 の GitHub wrapper)** —— 決定1 の理由。
- **一覧・閲覧は既定で出す** —— 起票の前に重複を探すのはこの repo の約束で、どの repo でも既定にする理由にならない。
- **type が profile を丸ごと上書きする(ADR 0013)のまま、外向きの上限だけ例外にする** —— 欄ごとの上限なら例外が消える。既存の欄(`assignable_to`・Merge ダイヤル)の結果が変わらないことは、spec の交わりの表で確かめる。
- **時間で戻らない GitHub の失敗を (GitHub 身元 × repo) の新しい資源にする** —— 仲介の拒否は workspace の Quarantine と同じ原因で
  停止が二重になり、user token の失効は盤面全体の事象なのに repo の数だけ question が立つ。
- **GitHub の verb の失敗に独自の扱いを決める(天候で返す・(身元 × repo) の資源)** —— 3回直して3回とも既存の verb の失敗の規則
  (ADR 0424 / 0442 / 0433 / 0093)と食い違った。規則は全 verb に共通で、GitHub の verb を例外にする理由が無い。
- **伏せた場面に見つけたことの別の置き場を作る(handoff の `known_issues` の意味を広げる、盤面の中の記録)** —— escalate が既に受ける。
- **上限を超えた書き込みを保留して承認 question にする** —— 守る害が決定3 の理由で残らず、session を止めれば context が無駄になる。
- **worker のコメントを task の内容から除く** —— 訂正が見えなくなる。信頼の扱いは、worker を含め書き手を問わずコメントが内容に入る件として #4074 が持つ(ADR 0448 / 0449 と同じ害の経路)。
