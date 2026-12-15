# 撃たれなかった着地は、印ではなく行の状態と内容から導いて撃ち直す

**Status 追記: 決定2 の「答えた断念の選択を、盤面が先回りして潰さない」は、merge を記録した根には当たらない —— その根の着地の終わりは内容を運ばず、断念の向かう相手が無い。その根の失敗 question は断念を選択肢に持たない([ADR 0500](0500-a-finished-landing-records-the-tip-that-landed-and-the-board-never-rereads-it-by-content-descendants-outside-that-tip-land-as-their-own-roots.md) 決定9、2026-12-15、issue #4752)。**

**Status 追記: 決定5 の拒否文が運ぶ面として名指すのは、merge back の conflict については workspace の quarantine でなく、その内容を持つ解き手か作業台の question になる。決定4 の「merge back は workspace の quarantine の受理の検査の中でやり直す」は、conflict については外れる —— merge back の conflict は workspace の Quarantine にならず、書く先だけを止め、収束が立てる解き手が受ける。受理は資源の故障で届かなかった merge back を今どおり自分の検査として撃ち直し、conflict した書く先だけを飛ばして収束に残し、conflict で回答を拒まない([ADR 0492](0492-a-merge-back-conflict-stops-only-its-write-target-and-a-resolver-raised-by-convergence-receives-it-a-write-target-is-held-by-one-hand-at-a-time.md) 決定1・4、2026-12-11、issue #4509)。**

**Status 追記: 決定5 の名指しに逆向きが足される —— 開いている PR の head が外から書き換え・巻き戻しされた場面では、収束が推奨 hold の merge question を立て、昇格失敗 question への `retry` がその merge question を id で名指して拒む。積み残しで merge 回答を拒む文が外の push の事実を言う場面は、未 push の修理が重なった場合にも及ぶ([ADR 0376](0376-convergence-reads-the-github-head-before-it-pushes-the-board-never-merges-outside-commits-itself-and-on-a-remote-backed-workspace-human-only-paths-enter-through-origin.md) 決定7、2026-11-15、issue #3178)。**

**Status 追記: 決定2 の除外の列挙に、タスクブランチが失われて着地が終わった根が足される —— どの面にも届いていないが撃たない。Quarantine の選択肢「失われた ref を諦めて基準へ戻す」の受理がその根に開いている着地の question(local 着地、昇格失敗)を閉じるのは、決定2 の「盤面が先回りして潰さない」に当たらない(人間自身の回答の帰結)。決定4 の merge back のやり直しは、タスクブランチが失われて「死んだ」祖先を系譜に数える task を飛ばす —— 「透明」な祖先(作成時から動いていない、または内容が着地済み)は系譜から外すだけで、その下の task は運ぶ([ADR 0380](0380-a-lost-task-branch-is-read-through-the-lineage-as-transparent-or-dead-the-board-fetches-the-lost-sha-from-origin-before-counting-and-the-cancel-term-stays-on-the-tree.md) 決定1・3)([ADR 0375](0375-giving-up-lost-refs-also-settles-the-tasks-whose-branch-was-lost-a-task-whose-git-artifact-is-really-gone-counts-as-discarded-and-its-root-stops-landing.md) 決定5・7・8、2026-11-15、issue #3178)。**

**Status 追記: 決定4 の merge back の撃ち手に、人間の完了の扉が加わる —— タスクブランチを持つ人間担当の work の完了は、帰り先との conflict を `done` の前に拒み、`done` の後にその1件の merge back を撃つ。落ちた分は受理と積み残しの `retry` が拾う。決定2 の「後始末が未了の行」は完了の扉も読み、子孫に後始末が済んでいない task があれば完了を拒む([ADR 0374](0374-a-human-assigned-work-has-a-task-branch-its-completion-door-takes-the-workbench-tip-in-and-fires-the-merge-back-and-a-human-root-always-lands-through-a-merge-question.md) 決定8・9、2026-11-15、issue #3178)。**

**Status 追記: 決定4 の拒否文の出口2つ(手で merge を解く / `git merge -s ours` で記録する)は、どちらも作業台で commit して答え直す形になり、回答がその tip を取り込む —— 名前の場所への手の書き込みは求めない。積み残しの失敗 question の `retry` も merge back を撃ち直す(決定4 の「受理の検査の中でやり直す」に撃ち手が足される)([ADR 0371](0371-a-human-writes-in-a-workbench-the-board-opens-and-the-board-takes-its-tip-in-through-the-answers-that-already-exist.md) 決定1〜3・10)。conflict の作業台は、conflict に当たった操作の中で開く —— 解放の中でも受理の中でも([ADR 0373](0373-the-acceptance-of-a-quarantine-only-confirms-that-every-ref-equals-the-baseline-moved-refs-are-restored-by-the-board-and-only-lost-refs-enter-the-baseline-through-a-named-option.md) 決定9、2026-11-15、issue #3178)。**

**Status 追記: 決定4 が引く「ADR 0103 の帯域外の quarantine は人間の回答から立ち」は、着地が ref を読んで運ぶか書き込みを決めるところ(収束、PR の merge の回答、無人 merge の tick)からも立つようになる —— 走っている session を止めないことは変わらない([ADR 0370](0370-landing-compares-every-ref-of-the-named-place-against-the-baseline-before-it-carries-or-records-and-the-acceptance-hole-goes-to-the-door-design.md) 決定1、2026-11-12、issue #3151)。**

**Status 追記: 決定4 の「受理の検査の中でやり直す」ものに、名前の場所の事情で済まなかった解放(task の checkout の退避と削除)が加わる —— 運ぶだけをやり直し、merge back の手前で撃つ([ADR 0369](0369-a-release-the-named-place-kept-from-finishing-is-redone-by-the-acceptance-of-its-quarantine-and-a-task-that-owes-one-is-not-picked-up.md) 決定1〜3、2026-11-11、issue #3147)。**

**Status 追記: 決定4 の「帰り先を checkout して merge し」「conflict すれば merge を取り消して」は、[ADR 0243](0243-the-boards-own-ref-write-is-announced-in-the-baseline-before-the-write-and-folded-after-it.md) 決定4 で「merge commit を merge-tree で先に作り、口を通して `merge --ff-only` で進める。conflict は merge-tree の段階で分かり、取り消す merge は始まらない」に置き換わった(2026-10-22、#1874)。やり直す場所・拒否文の2つの出口・休止位置へ戻すことはそのまま。**

2026-10-12 の grilling(issue #1766、発端は #1625 / ADR 0231 と #1777 / ADR 0239)で決定。後始末は後始末の印を消して
から着地と再発火を撃ち、その間には await がある。ここで盤面が落ちると、起動時の復旧は印の無い行を拾わないので、
誰も撃ち直さない。ADR 0109 追記1 の「完了と着地の間で盤面が落ちても、着地は失われない」が成り立つのは、印を消す前の
区間だけである。merge back が conflict して workspace の quarantine を受理しても、merge back はやり直されない。
既存の retry は修理を欠いた push で PR 昇格失敗 question を閉じ、積み残しは運ぶ面の無いまま残る。実測は #1766 に置く。

## 決定

1. **撃たれなかった着地は1つの経路で撃ち直す。** 範囲は、根の最初の着地、門が開いた祖先の着地、開いている PR への
   push、断念した昇格の問い直し(ADR 0225)、行われなかった merge back である。どれも「撃つ前に止まった」ことから
   生まれ、違うのはどこまで進んでいたかだけである。
2. **撃ち直す対象は行の状態と内容から導き、印は持たない。** 対象は、どの面にも届いていないものだけである。後始末が
   未了の行と、その行が着地し直すことになる祖先は、その後始末の分なので外す。落ちた後始末の question が開いていれば
   起動時の復旧は撃ち直さず(ADR 0112 決定4)、merge back がまだ走っていないからである。昇格失敗 question が開いて
   いる根と、昇格の断念を記録した根も外す。人間がまだ答えていない、または答えた断念の選択を、盤面が先回りして潰さ
   ない(ADR 0225 と同じ線)。断念した根の内容が変わったときの問い直しは、ADR 0225 のまま決定1 の範囲に入る。
3. **起動は撃ち直しの契機である。** 容器機構の前提検査と後始末の復旧の後に、起動の収束(ADR 0241)が撃ち直す。
   最初の pickup は、その収束が終わってから判定する(ADR 0241 決定5)。
4. **merge back は、workspace の quarantine の受理の検査の中でやり直す。** 先例は ADR 0112 決定3(落ちた後始末の
   受理の検査は再実行そのもの)。後始末と同じ merge back(帰り先を checkout して merge し、休止位置へ戻す)を走らせ、
   conflict すれば merge を取り消して回答を拒む。拒否文には出口を2つ示す。手で merge を解くか、捨てるなら
   `git merge -s ours` で記録するかである(ADR 0239 帰結)。checkout を動かす前に、その workspace で走っている session が無い
   ことを読む(ADR 0064)。quarantine は pickup を止めるが、ADR 0103 の帯域外の quarantine は人間の回答から立ち、
   走っている session を止めない。受理は回答なので、収束を突く(ADR 0241 決定5)。失敗の落とし先は ADR 0241
   決定6・7 による。
5. **積み残しで merge 回答を拒むときは、運ぶ面を名指しする。** workspace の quarantine か、PR 昇格失敗 question
   である。どちらも無ければ、盤面が運んでいる途中だと言う。

## Considered options

- **着地の未了を表す印を新しく持つ** — 立てる箇所が後始末と人間の verb(retry・abandon・人間の完了)にまたがり、
  1つ漏れても黙って失われる。印は事実が閉じる前に消える代理である(ADR 0239 決定2)。
- **後始末の印を着地の後ろまで延ばす** — 復旧が merge back からやり直し、着地のネットワーク待ちの間も枠を握る。
  枠を空けてから着地を撃つ線(ADR 0109 追記)と食い違う。
- **無人 merge の tick か、人間の merge 回答の拒否で撃つ** — 届くのはキューの PR か、答えられた question だけである。
- **受理の後で merge back をやり直し、conflict すればもう一度 quarantine に落とす** — 同じ原因の question が2枚続く。
- **盤面は merge back をやり直さず、届くまで受理を拒む** — token や fetch の失敗まで、人間に git を打たせる。
- **起動時に、昇格失敗 question の開いた根も撃ち直す** — 断念の選択を先回りする。

## 帰結

- ADR 0109 追記1 が覆うのは印を消す前の区間で、その後ろはこの決定が覆う。
- 受理の時点で merge back が済んでいるので、retry が修理を欠いた push で question を閉じる形は起きなくなる。
- 起動と受理は、着地を撃つ入口ではなく、収束(ADR 0241)の契機になる。
