# 完了を出したことと task の完了は別の記録にする —— 完了を出すたびに `completion_reported` を書き、`task_completed` は状態の移り変わりだけを持つ

2026-12-06 の triage の grilling(issue #4342、#4311 を畳む)で決定。ADR 0448 決定4 の完了の門が worker の完了を承認 question で止めると、`task_completed` は session の exit の後に盤面の名義で書かれ、どの session の窓にも入らない。Episode・meta-review の材料・帰責の入力・case 描画・過去の事例は「完了報告なし」と読み、完了の行への異議は盤面の行として帰責から外れる。根は、`task_completed` 1つが「完了を出した」(worker の行為と完了報告、session の中の事実)と「task が完了した」(盤面の状態)の2つを兼ねていたことである。普段の完了では両者は同時に起きるが、門がそれを時間で分けた。読み手の表は issue #4342 にある。

## 決定

1. **完了を出すたびに、経路を問わず `completion_reported` を書く。** 完了報告・木の文脈(書いたときの欄名つきの構造)・出した主体を持つ。session の読み手は、木の文脈も task の行でなくこの記録から読む —— task の行は止まっている間は空で、rework を挟めば別の session の中身になるからである。完了報告が任意の経路(RCA・meta-review の verb・タスクブランチを持たない人間の task)でも、完了報告を null にして書く —— 行為の有無を経路で変えない。「完了を出す」は盤面が完了の呼び出しを受け取ったことで、完了の門が止めた呼び出しも含み、拒んだ呼び出し(未 commit の作業、ref の lock など)は含まない。
2. **`task_completed` は task が完了した状態の移り変わりだけを持つ。** 普段の完了では同じ transaction で両方を書く。完了の門が止めたときは、`completion_reported` だけを session の中で先に書き、通す出口(approve / revert and continue)で盤面が `task_completed` だけを書く。盤面は `completion_reported` を書かない —— tip が動いて承認 question を立て直すときも書き直さない。
3. **読み手は意味で1つの kind だけを読む。** 完了を出した行為と完了報告の中身(session の完了、決定ログ、異議、帰責、記憶の case、過去の事例、実行の事実)は `completion_reported` を、task の状態(祖先の完了、fork 元の凍結、landing が PR に足す順、配分評価)は `task_completed` を読む。
4. **決定ログに出して異議を受けるのは `completion_reported` だけである。** `task_completed` は決定ログに出さない。
5. **実行の事実は、最新の `completion_reported` の主体、無ければ pickup である。** ADR 0054 の順の「最新の `task_completed`」を置き換える。盤面は `completion_reported` を書かないので、ADR 0295 Status 追記の「盤面が書いた完了は飛ばす」は規則でなく記録の形で成り立つ。
6. **task の行の完了報告と木の文脈は、task が完了した側で、通した記録から写す。** 門で止まっている間は空のまま、rework を挟めば通した後の中身が入る。
7. **通ったかどうかは Episode に持たせない。** exit の時点ではまだ決まっておらず、今それで読み方を変える読み手も無い。要る読み手が現れたら、読む時点で盤面の記録から読む。
8. **revert and continue でも完了報告は変えない。** 完了報告は書いた後に変えない記録で、戻した事実は `instruction_reverted` が持つ。

## 退けた案

- **読み手の側で直す**(窓の外の盤面の完了と承認 question の記録を読み手ごとに引き、Episode を approve の後に作り直す) —— 同じ欠けを読み手ごとに埋めることになり、`sessionOf` の読み手が増えるたびに漏れる。#4311 の Status 追記はこの形だった。
- **止めたときだけ新しい kind を足す** —— 約30の読み手に「worker が書いた `task_completed` か新しい kind を読み、盤面の行は飛ばす」という規則が広がる。
- **`task_completed` の意味を「完了を出した」に入れ替える** —— 状態を読む側がすべて新しい kind へ移るだけで、名前が中身と逆になる。

## 帰結

- rework と queue に戻す枝の session も完了報告を持つ。通らなかった完了を読み分ける必要は決定7 で扱う。
- 完了時レビューが、盤面が指示の file を戻した事実を知らずに完了報告と差分を読む疑いは #4350 で扱う。
