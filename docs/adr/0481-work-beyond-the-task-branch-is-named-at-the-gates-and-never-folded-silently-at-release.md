# checkout の作業は書く先のブランチの tip で表せなければならない —— 外れた作業は門で名指して拒み、解放では運ぶか取り置いて人間に回し、判定は task の checkout と作業台で1つ

2026-12-10 の triage と grilling(issue #3259)で決定。#3252 の実測で、worker が task の checkout の detached HEAD に merge commit を含む
8 commit を積んだまま escalate し、解放はその HEAD の上の tree だけを、タスクブランチの tip を親にした WIP 1つに畳んだ。commit message と
merge の親は名前の場所に届かず、checkout は消え、畳んだことを示す記録は残らなかった。完了の門は同じ状態を「未 commit」と名指して拒んだ。
根は ADR 0356 にある —— worker が task の checkout へ移ったとき、盤面は worker の repo を `task/<id>` の名前だけで読むようになり、旧来の
「HEAD がタスクブランチに無ければ退避を拒む」検査が消えた。以後、worktree(HEAD の上)と tip(名前の上)を突き合わせずに読む。HEAD が
tip の祖先にあれば、解放の WIP は tip の作業を巻き戻す。人間の作業台の判定(ADR 0382 決定2)も項目の列挙で、同じ穴を持つ。git が作れる
状態は開いた集合なので、解放の側を「判じて失敗させる」形にすると、判定の穴がそのまま task の失敗になる。調べた箇所と表は #3259 に置く。

## 決定

1. **一般則: checkout の作業は、書く先のブランチの tip で表せなければならない。** 崩れていれば「ブランチ外の作業」である。
   - **到達** —— checkout のどの起点から辿れる object も tip から辿れる。起点はすべての ref(stash は reflog のすべての entry)、HEAD、
     進行中の操作の印(merge・cherry-pick・revert・rebase・am)、linked worktree。`ORIG_HEAD`・`FETCH_HEAD` と reflog は worker が
     手放したものとして起点にしない(制限 参照)。到達は replace と grafts を効かせずに数える。盤面が書く ref は名前で外す(名前空間
     ごとは外さない —— worker がそこへ置いた作業が抜ける)。
   - **基準** —— worktree が tip の上にある: HEAD の commit が tip そのもので、進行中の操作が無く、linked worktree が無い。
2. **判定は1つで、task の checkout と作業台が同じものを呼ぶ。** 違いは引数(書く先、名前で外す ref、HEAD の条件 —— task の checkout は
   commit が tip と同じ、作業台は書く先のブランチを指す)。入力は ADR 0356 / ADR 0364 の信頼しない読みで、1つの読み手で読み、作業台の
   読みが実測で得た性質(#3826)は保つ。ADR 0382 決定2 の項目の列挙はこれに置き換わり、作りかけの作業台(決定6)は判定の外に残る。
3. **worker が生きている門 —— work の完了の門と出題の門 —— と作業台の入口は、当たった項目を直し方とともに名指して拒む。** 同じ項目は
   同じ言い方をし、未 commit より先に判じて「未 commit」と呼ばない。linked worktree を門で当てるかは #4496 の実測で決める。
4. **門の無い解放(WIP の経路 —— 完了以外のすべてと、門の無い type の完了)は、判じて失敗させず、運ぶか取り置く。**
   - HEAD が tip を含み、`task/<id>` を HEAD まで進めれば一般則が満たされるなら、HEAD を起点に履歴ごと運ぶ(dirty なら WIP は HEAD を
     親にする。ADR 0417 決定4 の検査は HEAD の閉包に掛かる)。
   - それ以外は `task/<id>` を tip のまま動かさず、起点から辿れて tip から辿れない object を名前の場所の `refs/board/kept/<task>/<pickup>/`
     の下に取り置く(「取り置き」)。HEAD の上の worktree と linked worktree の未 commit は、それぞれの HEAD を親にした WIP にして同じく
     取り置く —— linked worktree は実体が task の checkout の中にあるときだけ読む(ADR 0335 決定1 の線)。指し先は worker が書けるので、
     外を指せば存在と指し先を記録するだけで読まない(読めば checkout の外のファイルが名前の場所に恒久に入る)。取り置きは盤面の ref の
     書き込みとして基準に載り、リモートへは push せず、消さない(タスクブランチと同じ恒久の記録)。取り置いた後は今どおり checkout を
     消して解放する。取り置きが上限(ADR 0357)を超えれば worker の repo の故障として task の失敗にし、checkout は残す。pickup ごとの
     鍵なので、解放のやり直しは同じ鍵を取り置き済みと読む。
   - 当たっても worker の作業が何も無い(HEAD が tip の祖先で worktree がその HEAD と同じで、他の起点にも無い)なら、何も書かずに解放する。
5. **取り置きが起きたら、必ず人間の判断を通す。** 想定外の状態から退避した作業の上に、誰も見ないまま worker を続けさせない。
   - failure question が既に開いている経路(escalate・watchdog・人間の停止)は、question を増やさず、その本文に取り置いたこと・項目・
     取り置きの ref を足す。告知は checkout を残したとは言わない(消えている)。
   - 人間を通らない経路(上限到達による中断・前提の破れの宣言)は、自動で続けず failure question(retry / abandon)を立てて止める。
   - event `task_checkout_beyond_branch_kept` はどの経路でも残す。人間が retry を選んだ後の pickup は、取り置きの ref と項目を worker に注入する。
6. **完了後の観測と read-only の残り物の観測は、4つ目の値 `beyond_branch` で記録するだけで、取り置かない**(ADR 0359 —— 成果ではない)。
   `committed` / `uncommitted` より先に判じ、値は1つで、当たった項目の名前を持つ。
7. **worker に届く文は、commit を `task/<id>` の上に置くことを言う**(完了の前の commit の指示、escalate・前提の破れの宣言の「先に commit せよ」)。
8. **判定の入力が読めなければ、既存の「repo が読めない」と同じに扱う。** commit の無い HEAD は読めないのではなく基準の崩れである。
9. **盤面が task の checkout と作業台を作る fetch は tag を追わない**(ADR 0426 決定1 と同じ線)—— 注釈付き tag の object は tip から
   辿れないので、追えば注釈付き tag を持つ workspace のすべての session が当たる。

## 制限

- detached で commit した後に task ブランチへ戻ると、その commit は HEAD の reflog にしか無く、起点の外で失われる。reflog を起点にすれば
  worker が意図して捨てたものまで当たるので、決定7 の文で予防する。

## 退けた形

- **記録だけ残して今どおり畳む** —— checkout は解放で消えるので、記録した sha はどこからも辿れない。
- **当たれば task の失敗にして checkout を残す**(この grilling で一度採った)—— 判定の穴がそのまま task の失敗と人間の手になる(テスト6)。
- **取り置いて自動で続ける** —— 想定外の状態の原因を誰も見ないまま、ずれた理解の上に作業が積まれる。
- **一部だけ運び、残りを取り置く** —— 1つの異常の作業が、ブランチと取り置きの2箇所に分かれる。
- **項目の列挙で判定を書く / 箇所ごと・checkout ごとに検査を書く** —— 列挙の外が黙って抜け、同じ則の写しがずれる。

## 帰結

- ADR 0356 で黙って外れた保証を、「名指す・運ぶ・取り置いて人間に回す」に形を変えて戻す。GLOSSARY の slot-release tree rule の旧い一文
  (「ブランチを離れていれば拒否して quarantine」)は書き直した。
- 解放で merge の親が落ちる経路(#3259 の疑い3、#3189 の前提)は無くなる。
- 作業台の入口は、今まで通していた tag・notes・cherry-pick の途中・linked worktree を拒むようになる。worker の checkout に tag は届かない。
- 入れ子の repo は一般則の外(gitlink の扱い)で #4495 が、普段の worker session が起点に何を残すかは #4496 が測る。
