# checkout の作業は書く先のブランチの tip で表せなければならない —— 外れた作業は門で名指して拒み、解放では黙って畳まず、判定は task の checkout と作業台で1つ

2026-12-10 の triage と grilling(issue #3259)で決定。#3252 の実測で、worker が task の checkout の detached HEAD に merge commit を含む
8 commit を積んだまま escalate し、解放はその HEAD の上の tree だけを、タスクブランチの tip を親にした WIP 1つに畳んだ。commit message と
merge の親は名前の場所に届かず、checkout は消え、畳んだことを示す記録は残らなかった。完了の門は同じ状態を「未 commit」と名指して拒んだ。
根は ADR 0356 にある —— worker が task の checkout へ移ったとき、盤面は worker の repo を `task/<id>` の名前だけで読むようになり、旧来の
「HEAD がタスクブランチに無ければ退避を拒む」検査が消えた。以後、worktree(HEAD の上)と tip(名前の上)を突き合わせずに1つに読む箇所が
5つある。HEAD が tip の祖先にあれば、解放の WIP は tip の作業を巻き戻す。人間の作業台には同じ問いの判定(ADR 0382 決定2)があるが、
項目の列挙で書かれていて、同じ穴(tag・notes・cherry-pick の途中・linked worktree を見ない)を持つ。調べた箇所と表は #3259 のコメントに置く。

## 決定

1. **一般則: checkout の作業は、書く先のブランチの tip で表せなければならない。** 崩れていれば「ブランチ外の作業」である。条件は2つ。
   - **到達** —— checkout のどの起点から辿れる object も tip から辿れる。起点は `refs/` の下のすべての ref(stash は reflog のすべての
     entry)、HEAD、進行中の操作の印(merge・cherry-pick・revert・rebase・am)、linked worktree。`ORIG_HEAD`・`FETCH_HEAD` と
     reflog は worker が手放したものとして起点にしない(制限 参照)。到達は replace と grafts を効かせずに数える。
   - **基準** —— worktree が tip の上にある: HEAD の commit が tip そのもので、進行中の操作が無く、linked worktree が無い。
   範囲を絞らないのは、絞った外の作業が黙って抜けるからである。notes は tip から辿れないので、使えば当たる(意図どおり)。
   盤面が書く ref は名前で起点から外す —— task の checkout の差分の始点、作業台の拒否の印、作業台の `refs/heads/board/*` と取り込みの
   一時の ref。名前空間ごとは外さない(worker がそこへ置いた作業が抜ける)。差分の始点は開いたときの HEAD の祖先だが、worker が
   rebase すれば tip から外れうるので、到達には頼らない。
2. **判定は1つで、task の checkout と作業台が同じものを呼ぶ。** 違いは引数 —— 書く先(`task/<id>` / 作業台の書く先)、除く名前空間
   (盤面が書く ref)、HEAD の条件(task の checkout は commit が tip と同じ、作業台は書く先のブランチを指す)。
   入力は ADR 0356 / ADR 0364 の信頼しない読みで、両方とも1つの読み手で読む。作業台の読みが実測で得た性質(壊れた ref の並びを
   読めないとして拒む、#3826)は保つ。ADR 0382 決定2 の項目の列挙は、この一般則に置き換わる。書く先の branch が無い作業台(作りかけ)は比べる tip が無いので
   判定せず、ADR 0382 決定6 のまま扱う。
3. **worker が生きている門 —— work の完了の門と出題の門 —— と作業台の入口は、当たった項目を直し方とともに名指して拒む。**
   同じ項目は同じ言い方をする。「未 commit」と呼ばない —— ブランチ外の作業を未 commit より先に判じ、当たれば未 commit の文は出さない。
4. **WIP で退避する解放 —— 門の無い解放のすべて(完了以外の解放と、門の無い type の完了)—— は、HEAD が tip を含み、`task/<id>` を
   HEAD まで進めれば一般則が満たされるとき、HEAD を起点に履歴ごと運ぶ。** 範囲は type でなく経路で決める —— Interview の root の
   完了は門が無く WIP の経路を通る。当たっても worker の作業が何も無い(HEAD が tip の祖先で worktree がその HEAD と同じで、他の
   起点にも無い)なら、WIP を作らず tip のまま解放する —— 巻き戻しは起きず、失敗にすれば人間の手だけが増える。 dirty なら WIP は HEAD を親にする。ADR 0417 決定4 の他の task の commit の検査は HEAD の閉包に掛かる。
   それ以外は全体を task の失敗にして checkout を残す(ADR 0417 決定4 と同じ行き先)。failure question が既に開いていれば
   (watchdog・人間の停止)、question を増やさず、その本文に checkout を残したことと当たった項目を足す。何をどこまで進めるかは、名前の場所の記録が
   worker の tip より先にある場合と合わせて1つの選び方で決める。運んだ後の解放のやり直しは、名前の場所の `task/<id>` が運んだ値なら
   運び済みと読み、拒まず WIP を重ねない。タスクブランチは worker の唯一の可変 ref である(ADR 0064)が、その規律は名前の場所の ref に
   掛かり、task の checkout の中の detach やブランチは違反ではない —— 運ぶのは盤面である。
5. **完了後の観測と read-only の残り物の観測は、4つ目の値 `beyond_branch` で記録する。** `committed` / `uncommitted` より先に判じ、値は1つ。値は当たった項目の名前(ref 名・印の種類)を持つ —— checkout は消えるので、名前が
   残らなければ何が起きたかを後から再構成できない。read-only の type は運ばず観測だけ。
6. **worker に届く文は、commit を `task/<id>` の上に置くことを言う。** 完了の前の commit の指示と、escalate・前提の破れの宣言の
   「先に commit せよ」に足す —— escalate には門が掛からないので、文が言わなければ決定4 の残す側に落ちて人間の手が要る。
7. **判定の入力が読めなければ、既存の「repo が読めない」と同じに扱う。** 門は拒み、完了以外の解放は task の失敗、観測は `unreadable`。
   commit の無い HEAD(orphan)は読めないのではなく基準の崩れである。
8. **盤面が task の checkout と作業台を作る fetch は tag を追わない。** 注釈付き tag の object は tip から辿れないので、追えば
   注釈付き tag を持つ workspace のすべての session が一般則に当たる。実環境の読み専用の checkout(ADR 0426 決定1)と同じ線で、
   worker の checkout に tag は届かない。

## 制限

- detached で commit した後に task ブランチへ戻ると、その commit は HEAD の reflog にしか無く、起点の外で失われる(#3252 と同じ手順
  の兄弟)。reflog を起点にすれば worker が意図して捨てたものまで当たるので、決定6 の文で予防する。

## 退けた形

- **記録だけ残して今どおり畳む** —— checkout は解放で消えるので、記録した sha はどこからも辿れない。
- **一部だけ運び、残りは checkout に残す** —— retry は名前の場所の `task/<id>` から新しい checkout を作るので、運んだ分と残した分が
  人間から見て2箇所に分かれる。
- **運んだことを event に残す** —— 読み手として挙がるのは後から履歴の形を調べる人間だけで、運んだ履歴そのものがそれに答える。
- **項目の列挙で判定を書く** —— 列挙の外(tag・notes・linked worktree)が黙って抜け、作業台と task の checkout が別々に穴を持つ。
- **箇所ごと・checkout ごとに検査を書く** —— 同じ則の写しが増え、項目が増えるたびにずれる。

## 帰結

- ADR 0356 で黙って外れた保証を、拒否から「名指す・運ぶ・残す」に形を変えて戻す。GLOSSARY の slot-release tree rule の旧い一文
  (「ブランチを離れていれば拒否して quarantine」)は書き直した。
- 解放で merge の親が落ちる経路(#3259 の疑い3、#3189 の前提)は無くなる。
- 作業台の入口は、今まで通していた tag・notes・cherry-pick の途中・linked worktree を拒むようになる。
- 入れ子の repo は一般則の外(gitlink の扱い)で、#4495 が測る。普段の worker session が起点に何を残すか(誤検出の有無)は #4496 が測る。
