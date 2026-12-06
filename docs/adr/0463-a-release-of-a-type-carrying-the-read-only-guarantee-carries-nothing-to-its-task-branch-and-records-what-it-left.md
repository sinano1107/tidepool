# read-only 保証を運ぶ type の解放はタスクブランチに何も運ばず、残っていた変更は記録して checkout を消す

2026-12-06 の grilling(issue #4286)で決定。review の checkout の解放は、work と同じ退避の手で、残った変更を WIP として `task/<review>` に積んでいた。
ADR 0084 と ADR 0109 決定3 がこれを選んだ根拠は、review のブランチは merge back に載らず読まれないので、残り物を人間の修理材料として取っておけることだった。
その前提はもう成り立たない。ADR 0457 決定3 で、再開した review の HEAD は `task/<review>` から作られる。さらに read-only の子(RCA・修理子)は、親が決着していても親のブランチから切られる。
実測では、通常の review の checkout に残した untracked file が WIP として `task/<review>` に載り、再開した review の HEAD と checkout にそのまま戻った。
実測の手順と読み手の調べ(file:line)は #4286 のコメントに置く。

## 決定

1. **read-only 保証を運ぶ type(review と修理子)の解放は、どの経路でも `task/<id>` を書かない。** 完了・escalate・decompose・失敗・中断・帯域外のやり直しを問わない。
   解放が運ぶかどうかは経路でなく type の性質で決まる。ADR 0053 の「review のブランチは独自の commit を永久に持たない」を、解放の側でも成り立たせる。
2. **残っていた変更は read-only の残り物として task の event に1件記録し、checkout を消す。** 止めず、question も立てない。経路で分けない。
   中身は残らず、path(と進んでいた tip、読めなかった理由)だけが残る。盤面が自分で書いたものは残り物に数えない。
3. **ADR 0448 決定5(指示の置き換えを WIP として運ばない)と ADR 0460 決定7(空の `node_modules` で WIP を積まず失敗にもしない)は、この規則に含まれる。**

## 帰結

- 見届けの checkout で変更が残れば解放を失敗にしていた #4273 の実装は、この規則に置き換わる(ADR 0457 はその拒否を決めていない)。
- read-only の子は、`task/<review>` が最初の fork 点から動かないので、被レビュー task の tip から切られる。
- 残り物の中身を人間が後から調べることはできない。sandbox の逸脱を調べるのに中身が要る場面が見つかれば、決着前の解放だけ checkout を残す形に戻す。
- Interview の root(type `interview`)は read-only 保証を運ばないので、この規則の外にある(#3705)。

## 退けた形

- **決着前の解放は失敗にして checkout を残す(完了の解放だけ記録して消す)** —— ADR 0109 の「人間の修理材料」を保てるが、read-only の type の残り物は成果になりえない。
  さらに `review_allowed_commands` の生成物が gitignore されていない workspace では、解放のたびに人間の手が要る。
- **「報告後の書き込み」の語を広げる** —— 決着前の残り物は報告の後に書かれたものではなく、語の定義と名前が割れる。
- **見届けの拒否のような点修正を type ごとに足す** —— 同じ箇所にすでに3つ溜まっており、運ぶかを決める述語が無いことが根である。
