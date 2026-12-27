# checkout の作業は書く先のブランチの tip で表せなければならない —— 外れた作業は門で名指して拒み、解放では運ぶか取り置いて人間に回し、判定は task の checkout と作業台で1つ

**Status 追記: 決定4 の「運ぶ」枝は、完了の門が拒む entry(gitlink・人間しか書けない path・隠せない `.claude`)を持つ作業を運ばず取り置く。理由はブランチ外の作業と別の項目として名指す。帰結の「入れ子の repo は #4495 が測る」は、gitlink の形が [ADR 0491](0491-a-release-without-a-gate-keeps-work-whose-entries-the-completion-gate-refuses-instead-of-carrying-it-onto-the-task-branch.md) に、中身を作業と数えるかが #4574 に移った([ADR 0491](0491-a-release-without-a-gate-keeps-work-whose-entries-the-completion-gate-refuses-instead-of-carrying-it-onto-the-task-branch.md) 決定1〜5、2026-12-11、issue #4567)。**

**Status 追記: 決定4 の「上限超過は task の失敗にし、checkout は残す」は、一般則に従う。取り置きは人間の checkout(作業台を含む)に出さず、盤面の出す差分で読む —— 盤面は task の checkout を、記録に無い作業を記録に入れてからでなければ消さず、入れられなければ壊れたものの持ち主(名前の場所なら Quarantine の受理、それ以外は人間の答え)がやり直すまで持ち、在り処は人間に見せない([ADR 0485](0485-the-board-removes-a-task-checkout-only-after-its-unrecorded-work-is-recorded-holds-it-until-the-owner-of-what-broke-redoes-and-shows-humans-only-the-record.md) 決定1〜3、2026-12-10、issue #4340)。**

**Status 追記: 決定4 の「完了以外のすべて」から、ADR 0448 決定4 ①で承認待ちに止めた task の解放が外れ、決定7 の完了後の観測の側に移る —— worker は成功を受け取っているので、ブランチ外の作業は `beyond_branch` で記録するだけで、運ばず取り置かない([ADR 0483](0483-a-completion-stopped-for-instruction-approval-releases-like-a-completion-and-a-moved-tip-goes-back-to-the-queue.md) 決定1、2026-12-10、issue #4203)。**

**Status 追記: 決定4 の「名前の場所へ入れる前に厳しい index の検査に掛ける」は取り置きに限らない —— 盤面が worktree から組んで名前の場所へ運ぶ commit(運ぶ枝の WIP、出題の写し)はすべて、名前の場所へ入れる前に worker の commit と同じ厳しさの検査に掛ける。落ちれば運べない作業(task の失敗)で、門の無い完了でも「読めない」観測に落とさず checkout を残す。名前の場所の側の故障にはしない(2026-12-11、issue #4497)。**

**Status 追記: 決定4 の「ref があって event が無いやり直しは event と question だけを補う」の補う中身は、ref の名前と盤面が書いた commit の本文から言えることだけで、言えない ref は名札を持たず ref と値だけで名指す。各段は自分の段の ref が無ければ自分の起点を取り置き、その pickup の取り置きの question と event は prefix の下の ref を全部名指す([ADR 0506](0506-a-kept-work-question-names-every-ref-under-its-pickup-and-a-stopped-release-retry-says-only-what-names-and-board-written-bodies-show.md)、2026-12-16、issue #4728)。**

**Status 追記: 決定8 の「escalate・前提の破れの宣言の『先に commit せよ』」は、verb の説明から注入文の commit の指示に移る —— commit が運ばれるかは verb でなく type で決まるので([ADR 0463](0463-a-release-of-a-type-carrying-the-read-only-guarantee-carries-nothing-to-its-task-branch-and-records-what-it-left.md) 決定1)、運ばれる work にだけ、session を終えるすべての呼び出しの前に commit すると1か所で言う。verb ごとに書くと、分解の verb には欠け、read-only の type には誤って届いていた(2026-12-27、issue #5226)。**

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
     進行中の操作の印(merge・cherry-pick・revert・rebase・am)、linked worktree(その HEAD・worktree ごとの ref・印)。`ORIG_HEAD`・`FETCH_HEAD` と reflog は worker が
     手放したものとして起点にしない(制限 参照)。到達は replace と grafts を効かせずに数える。盤面が書く ref は名前と書いた値で外す(決定6。名前空間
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
     取り置く —— 取り置きの閉包は名前の場所へ入れる前に、checkout を作る fetch と同じ厳しさで検査し、落ちれば worker の repo の故障と
     する(入れてから落ちれば、その task は二度と pickup できない)。linked worktree は実体が task の checkout の中にあるときだけ読む(ADR 0335 決定1 の線)。指し先は worker が書けるので、
     外を指せば存在と指し先を記録するだけで読まない(読めば checkout の外のファイルが名前の場所に恒久に入る)。取り置きは盤面の ref の
     書き込みとして基準に載り、リモートへは push せず、消さない(タスクブランチと同じ恒久の記録)。取り置いた後は今どおり checkout を
     消して解放する。取り置きが上限(ADR 0357)を超えれば worker の repo の故障として task の失敗にし、checkout は残す。鍵の pickup は
     その session の pickup の event で、取り置き済みかは event で判じる —— ref があって event が無いやり直しは event と question だけを補う。
     消える例外は面接室の作り直しで、受験者の取り置きも一緒に消える。
   - 当たっても worker の作業が何も無い(HEAD が tip の祖先で worktree がその HEAD と同じで、他の起点にも無い)なら、何も書かずに解放する。
5. **取り置きが起きたら、必ず人間の判断を通す —— 経路を問わず、取り置き専用の question を1つ task の子に立てる。** 想定外の状態から
   退避した作業の上に、誰も見ないまま worker を続けさせない。解放の経路ごとに既存の question へ写すと、question の種類(escalation・
   premise_breach・failure)と決着の status の組ごとに穴が出る。
   - 開いた question の子は親を塞ぎ、親の配下の子も held にするので、どの経路でも task とその子は自動では続かない(ずれた worker の
     分解の上で子を走らせない)。status は変えない —— 決着済みの task(Interview の root の完了・cancel)にも同じく付く。
   - 答えは、未決着の task(`in_progress` を含む)は `continue`(塞ぎを外す)、決着済みの task は `acknowledge` だけ —— 選べる答えは
     答える時の親の status から導く。止まった子はキューに理由つきで出す。答えはキューの
     位置を動かさない(ADR 0333)。やめるのは直接 cancel か、開いている failure / premise_breach の abandon。
   - 親を塞ぐ子のうち唯一、親の cancel を生き延びる(ADR 0271 決定3 / ADR 0301 決定4 の例外)—— agent の redecompose や abandon で task が倒れても、question は `acknowledge` だけ
     になって残り、人間が見ずに消えることはない。本文は、作業がタスクブランチではなく取り置きにあり、これが残る限り再開しないと言う。
   - 既存の question(escalation など)はそのまま別に立つ。worker が書いた本文に盤面の文を足さない。
   - 上限到達による中断に failure question は立たないまま(ADR 0104)で、取り置きの question が task を塞ぐ。
   - event と question は解放の中で DB に書く。
6. **pickup は、名前の場所にあるその task のすべての取り置き(記録からでなく ref から列挙する —— 面接室の作り直しで ref だけが消える)を新しい checkout へ同じ名前で運び、その名前と項目を worker に注入する。** 運ばなければ
   worker は sha しか知らず中身に届かない。盤面が checkout に書いた ref(取り置き・差分の始点)は、名前と書いたときの値の両方が
   合うときだけ起点から外す —— worker はそれを書き換えられるので、値が変わっていれば起点として数える。
7. **完了後の観測と read-only の残り物の観測は、4つ目の値 `beyond_branch` で記録するだけで、取り置かない**(ADR 0359 —— 成果ではない)。
   `committed` / `uncommitted` より先に判じ、値は1つで、当たった項目の名前を持つ。
8. **worker に届く文は、commit を `task/<id>` の上に置くことを言う**(完了の前の commit の指示、escalate・前提の破れの宣言の「先に commit せよ」)。
9. **判定の入力が読めなければ、既存の「repo が読めない」と同じに扱う。** commit の無い HEAD は読めないのではなく基準の崩れで、その WIP は
   親の無い commit になる。
10. **盤面が task の checkout と作業台を作る fetch は tag を追わない**(ADR 0426 決定1 と同じ線)—— 注釈付き tag の object は tip から
   辿れないので、追えば注釈付き tag を持つ workspace のすべての session が当たる。

## 制限

- detached で commit した後に task ブランチへ戻ると、その commit は HEAD の reflog にしか無く、起点の外で失われる。reflog を起点にすれば
  worker が意図して捨てたものまで当たるので、決定8 の文で予防する。

## 退けた形

- **記録だけ残して今どおり畳む** —— checkout は解放で消えるので、記録した sha はどこからも辿れない。
- **当たれば task の失敗にして checkout を残す**(この grilling で一度採った)—— 判定の穴がそのまま task の失敗と人間の手になる(テスト6)。
- **経路ごとに既存の question へ写す(failure question を立てる・開いた question の本文に足す)** —— escalation に retry は無く、
  worker の本文に足す口も無く、決着済みの task に failure question を立てれば `todo` に戻る。
- **取り置いて自動で続ける** —— 想定外の状態の原因を誰も見ないまま、ずれた理解の上に作業が積まれる。
- **一部だけ運び、残りを取り置く** —— 1つの異常の作業が、ブランチと取り置きの2箇所に分かれる。
- **項目の列挙で判定を書く / 箇所ごと・checkout ごとに検査を書く** —— 列挙の外が黙って抜け、同じ則の写しがずれる。

## 帰結

- ADR 0356 で黙って外れた保証を、「名指す・運ぶ・取り置いて人間に回す」に形を変えて戻す。GLOSSARY の slot-release tree rule の旧い一文
  (「ブランチを離れていれば拒否して quarantine」)は書き直した。
- 解放で merge の親が落ちる経路(#3259 の疑い3、#3189 の前提)は無くなる。
- 作業台の入口は、今まで通していた tag・notes・cherry-pick の途中を拒むようになる(linked worktree は決定3 のとおり #4496 の後)。worker の checkout に tag は届かない。
- 入れ子の repo は一般則の外(gitlink の扱い)で #4495 が、普段の worker session が起点に何を残すかは #4496 が測る。
