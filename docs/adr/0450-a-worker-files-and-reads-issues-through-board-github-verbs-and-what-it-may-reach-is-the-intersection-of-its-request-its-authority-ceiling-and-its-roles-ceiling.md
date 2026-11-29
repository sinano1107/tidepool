# worker は盤面の GitHub の verb で issue を読み・起票する —— 届く範囲は、agent 定義の要求・authority の外向きの上限・役の上限の交わり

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
   無い盤面では verb を伏せる。時間で戻らない失敗(issue の権限が無い・身元の失効)は (GitHub 身元 × repo) の軸の資源の停止で、
   確認型 question を1回立てて、その repo で書き込みの verb を面に持つ task の pickup を止める(ADR 0116 / ADR 0327 決定7 の線)。
   時間で戻る失敗(rate limit・障害)は worker にそのまま返す。worker の subagent には出さない —— 起票は親の session がし、記録が
   task と spawn に帰属する。
3. **書き込みは呼ばれた時点で出し、本文末尾に帰属の段落(agent と task)を足し、1呼び出し1行で記録する。** ラベルとメンションは
   worker が書いたまま出す —— ラベルの語彙は repo の約束で、盤面が知るものではない。件数の上限は置かない: 量産は同じ repo の中で
   閉じれば戻り、人間は task の一覧で気付いて止められ、rate limit は時間で戻る。
4. **届く範囲は3つの交わりで決まる。** agent 定義は使いたい verb と代理 MCP の tool(やりたいこと)を書く。authority profile は
   必須の**外向きの上限**を持つ(できること)—— 分類 `read` / `external_write` / `workspace_or_host_write` のどこまでかで、代理 MCP
   と盤面の GitHub の verb が共有する。GitHub の verb の分類は盤面のコードが固定する(一覧・閲覧は `read`、起票・コメントは
   `external_write`)。authority は盤面の外へ及ぶ行為の範囲を持ち、agent 定義はその agent が何で何を使うかを持つ、の線である。
5. **役は profile を置き換えず、欄ごとに上限を掛ける。** 効く値は profile と役の上限の交わり。受験者は type でなく役で引く
   (受験者の type は作らない —— ADR 0263 決定1 の「本番の work と同じ面」から離れる)。散文の `guidance` は交わりを取れないので、
   今どおり役の文に差し替える。
   - **GitHub の verb の役の上限はコードで固定する。** review は `external_write` まで(範囲外の指摘を起票できる)。`interview` の
     root・受験者・`memory_repair`・`routing_repair` は空 —— 宛先が本物の repo に固定され、受験者に開ける正当な値が無い。組み込み agent は何も要求しないので、交わりは空になる。
   - **代理 MCP の役の上限は、人間が盤面設定で役ごとに決める。** 既定は work が制限なし、review が `external_write`(ADR 0327 決定3)、
     Interview の root と受験者・修理子が `read` —— 書き込みは店(context-vault など)を測定や修理のごみで汚すので、人間が明示して開ける。
     置き場が workspace でないのは、受験者の workspace が実環境の名前で、本番の work と分けられないから。
   - **review の代理 MCP の最大 `external_write` はコードの定数**で、盤面設定は下げられるだけ(ADR 0035 の書き込み床)。
   - ADR 0395 に追記は要らない —— 0395 が縛るのは着地して実行される内容で、issue の文は実行されない。
6. **issue に連動した task の内容は、本文とコメントのそれぞれに書き手の見出しを付ける。** worker の verb が書いたもの
   (task と agent)、人間が盤面の扉から書いたもの、記録に無い App の文、GitHub の login、を盤面の記録で分ける。worker の
   コメントは除かない —— 前の task の訂正が見えないほうが困る。
7. **task が verb で書いた issue とコメントは、後の session の `get_current_task` と人間の task 詳細に出す。** 修理子には、その review が書いたものと、review された task が書いたものも出す。

## 退けた形

- **worker に `gh` の資格情報を渡す** —— ADR 0024 決定3 を覆し、origin への push の道を開く(ADR 0395)。
- **上流の GitHub MCP を代理する(ADR 0327 決定5 の GitHub wrapper)** —— 決定1 の理由。
- **一覧・閲覧は既定で出す** —— 起票の前に重複を探すのはこの repo の約束で、どの repo でも既定にする理由にならない。
- **type が profile を丸ごと上書きする(ADR 0013)のまま、外向きの上限だけ例外にする** —— 欄ごとの上限なら既存の欄の結果は変わらず、例外が消える。
- **上限を超えた書き込みを保留して承認 question にする** —— 守る害が決定3 の理由で残らず、session を止めれば context が無駄になる。
- **worker のコメントを task の内容から除く** —— 訂正が見えなくなる。信頼の扱いは、書き手を問わずコメントが内容に入る件として別 issue。
