# 日常の conflict は盤面が立てる agent の解き手が解き、作業台はその戻り先になる

**Status 追記: 決定11 の託した作業台は、人間が何も足さなくても、conflict の印が残っていなければ `take in` で取り込める(2026-12-29、issue #5541)** —— 解き手は、走っている作業の門を
開けられないとき、解き終えた merge も託す([ADR 0452](0452-a-verb-that-records-work-as-a-deliverable-is-refused-while-a-command-or-a-subagent-is-still-running.md) の Status 追記)。託した tip のままの `take in` を拒む今の形では、直す所の無い人間が空の commit を積むしかない。印が残っていれば今どおり拒む。
代償は、印の残らない conflict(削除と変更など)が人間の commit 無しで通ること —— 人間は解き手の分析を読んで答えるので、`take in` をその解決の受け入れと読む。
もう1つの代償は、決定8 の review が付かないこと —— 判じるのは解き手の完了だけなので、託した解決を見るのは人間だけになる。question は、解決が review を受けていないことを言う。託した解決にも review を付ける形は、人間の前に agent の review を待つ経路が増えるので採らない。

**Status 追記: 決定9 の「人間が答える前に解き手が解いておく」と決定3 の「解き手は盤面が人間の回答なしに立てる」は、merge question の開いている PR では、CI が緑になる前だけになる —— 盤面が最後に push した head の CI が緑なら、盤面は conflict を解かずに置いて記録し、人間の `merge` 回答を契機に解く([ADR 0529](0529-a-merge-is-pinned-to-the-head-and-protected-branch-its-ci-tested-and-a-stale-pair-is-caught-up-and-retested.md) 決定5 の、回答が古い組に当たった道)。一度 `merge` と答えられた head は、緑でも今どおり解く —— 回答の直後に止まった解決を、人間に答え直させずに拾うため。先に解く理由は人間がすぐ merge できることだったが、ADR 0529 の後は保護ブランチが進めば回答は走らせ直しで一度拒まれるので、先の解決は保護ブランチが進むたびに無駄になり、人間の返事が遅いほど費用が増える。緑でない head を解くのは、conflict している PR では GitHub が CI を始めず、人間が判断できないから。代償は、`merge` の後に解き手を待つこと。回数の上限で止める形は、超えた後に再び解く契機が別に要るので採らない。無人 merge のキューと `external` の PR は変わらない(2026-12-29、issue #5007)。**

**Status 追記: 決定9 の conflict が古い読みかどうかは、PR の読みが返す base でなく、保護ブランチの今の先端で判じる —— GitHub の返す base は、保護ブランチが進んでも PR への push まで動かない(実測は issue #5243)。check が猶予の後も未報告の PR は、`mergeable` に依らず手元の merge で conflict を確かめる。昇格を断念した根の PR は、盤面が push しないので追いつきへ渡さない([ADR 0227](0227-an-empty-check-rollup-is-not-green-and-waits-a-grace-from-the-boards-own-push.md) の Status 追記、2026-12-29、issue #5523)。**

**Status 追記: 決定2 の追いつきは、着地の前だけでなく、ブランチを切った後に依存が解けた未決着の task にも収束が撃つ —— 切り出し元の内容を運び、conflict は同じ解き手が受ける([ADR 0528](0528-a-task-waits-for-the-open-dependencies-of-its-issue-read-live-and-the-board-carries-what-it-waited-for-into-its-branch.md) 決定3、2026-12-26、issue #4735)。**

**Status 追記: 決定6 の成果(記録した2つの値を祖先に持つ commit)は、盤面が書く値どうしの届きを履歴で読む規則で書く先へ運ばれる —— 書く先の側だけを残して tree が変わらない解決も、書く先が tip を祖先に持つまでは届いていない([ADR 0507](0507-arrival-is-read-by-history-between-board-written-values-and-by-content-against-values-written-outside-the-board.md) 決定1・3、2026-12-16、issue #4762)。**

**Status 追記: 決定5 の「解けなかった」の印は、(書く先, 運ばれる側) を名指す作業台の question が開いている間の書く先の専有(ADR 0492 決定5・6)として読み直された —— 根の追いつきの作業台は昇格の失敗の question の下位の種類として `task/<root>` と保護ブランチを名指し、決定11 で託した question も `task/<root>` の受け手に数える。区切りは (書く先, 運ばれる側) ごとで、盤面が書く先は運ばれる側を含むと確かめるか作業台の question が立つまで —— push で閉じるのではない。local 着地は印を持たず、区切りは local 着地の question 1つの間。作業台の question は事象の時点でなく収束が記録から立てる([ADR 0503](0503-a-conflict-is-received-per-write-target-and-carried-side-and-a-workbench-question-naming-them-holds-the-write-target.md)、2026-12-15、issue #4687)。**

**Status 追記: 決定9 の「外の merge・close は決定4・5 にだけ使い、着地の記録には書かない」は上書きされた —— `external` の PR の merge・close も、その読みで観測として記録する。決定4・5 に使うことは変わらない([ADR 0502](0502-an-external-prs-merge-and-close-are-recorded-as-observations-and-only-the-merge-judgment-lives-on-github.md) 決定2、2026-12-15、issue #4681)。**

**Status 追記: 決定4 の「外の merge の後、最後に push した head の後の解き手の解決は運ばない」は、merge 済みの根は merge を記録した時点で着地を終えるという一般則に含まれる([ADR 0500](0500-a-finished-landing-records-the-tip-that-landed-and-the-board-never-rereads-it-by-content-descendants-outside-that-tip-land-as-their-own-roots.md) 決定4、2026-12-14、issue #4748)。**

**Status 追記: 決定2 の「解き手は根に付く work の付帯子」「着地は付帯子として解き手を待つ」は、解き手を付帯子でない独自の種類の子とする形に置き換わる —— 受ける書く先の持ち主が未決着ならその pickup と完了を塞ぎ、決着済みならその着地を待たせる。決定7 の重なりの待ちは根の解き手にだけ当たる。「merge back の conflict は #4509 で決める」と決定5 の「`task/<root>` が進んで conflict した場合」は決まった —— merge back の conflict も収束が立てる解き手が受け、受け手は書く先ごとに1つ、上限は運ぶ内容ごとに2本である([ADR 0492](0492-a-merge-back-conflict-stops-only-its-write-target-and-a-resolver-raised-by-convergence-receives-it-a-write-target-is-held-by-one-hand-at-a-time.md) 決定2・3・4・5、2026-12-11、issue #4509)。**

2026-12-10 の triage と grilling(issue #3189、#3478 を含む)で決定。盤面は、保護ブランチとの conflict —— 昇格の追いつき・ローカル着地・
GitHub が conflict と言う PR —— をどれも人間に解かせていた。#3190 は 2026-11-13 に「worker に寄せない」と決めた(ADR 0371「退けた形」)が、その後に
門 #4463(ADR 0474)が「人間がコードを変える」を連続の数のリセットに置いた。作業台での merge の commit も、PR の head への外からの push も
これに当たる。ready-for-agent の issue を並行で実装すると大抵どこかが conflict する(盤面が移植した `/implement` の並行運用での観測)ので、
人間が解く形のままでは、委任を並行で回すほど門が遠のく。調べたコードの読みと確かめる点は #3189 に置く。

## 決定

この ADR が扱うのは保護ブランチとの conflict だけである。merge back の conflict(Quarantine に落とす扱い、解き手で解くか #3189 の元の案 ——
完了の門で子の worker に帰り先を merge させる —— で解くか、解き手自身の merge back の conflict)は #4509 で決め、それまでは今どおり作業台で受ける。

1. **日常の conflict の既定の解き手は agent にし、作業台は戻り先として残す。** #3190 決定2 と ADR 0371「退けた形」の「worker の task に寄せる」を
   上書きする。入口が2つになることは受け入れる。盤面の中の task なので、解き手は門の数を戻さない。
2. **盤面はまず自分で merge(追いつき)を試し、clean なら push して終わる。conflict したときだけ解き手を立てる。** 解き手は根に付く work の
   付帯子(**解き手**)で、`task/<root>` を fork 元にし、保護ブランチの値を相手側として渡される。成果は merge back で `task/<root>` へ帰り、
   着地は付帯子として解き手を待つ。GitHub が conflict と言う PR にも追いつきを撃つので、ADR 0105 決定2(追いつきは fork 元に先立たれた根だけ)と
   ADR 0376 決定9(人間が PR の head へ外から push して解く)を上書きする。外から push する道は ADR 0387 の1回の拒否つきで残る。
3. **解き手は盤面が人間の回答なしに立てる。** 人間に問うのは解き手が解けなかったときだけ。扉を人間が選ぶ形は、日常の conflict ごとに人間を待たせる。
4. **解き手は自分が立った conflict が残る間だけ生きる。** PR の head が盤面の最後に push した値から外で動いた、PR が外で merge・close された、
   と観測すれば、盤面の名義で cancel して記録する。盤面は解き手の pickup の直前にも PR の head と状態を読み直し、当たれば pickup せずに
   cancel する —— tick の観測を待つ間に解き手が走り出さないように。PR の head がすでに外の head(ADR 0387 の question が開いている)なら、
   解き手を立てない —— 人間が外の道を選んだ PR の conflict は、その question で人間が扱う。外の merge で着地が決着した後に `task/<root>` に
   残った解決は運ばない。
5. **解けなければ作業台へ倒し、立て直さない。** 解き手が託した(決定11)、failure question で abandon された、または人間が cancel した時点で、
   盤面が作業台を開いて question を立てる —— 託したときは解き手の tip から、それ以外は `task/<root>` から。決定4 の盤面の cancel は当たらない。
   作業台を開いた根には「解けなかった」の印が付き、conflict が消えるまで、その根には新しい解き手を立てない(人間はすでに作業台と
   question を持っている)。印は、作業台の取り込み・PR の head が外で動いて conflict が無くなった・PR が外で merge か close された、の
   どれでも外れ、開いている作業台の question は観測で閉じる。その後に起きる conflict には、また解き手を立てる。印は他の根の解き手を
   止めない(決定7 の待つ相手に当たらない)。
   人間しか書けない path・gitlink に当たる conflict は、解き手を立てずに初めから作業台を開く。人間担当の根の conflict も今どおり作業台で受ける。
   例外は立て直しで、conflict を見つけてから盤面が conflict の無い head を push するまでを1区切りとし、1区切りに解き手は2本まで立てる
   —— 解き手の作業中に保護ブランチが進んでも、完了後の追いつきで conflict し直しても、同じ区切りの2本目になる。3本目が要れば作業台へ倒す。
   `task/<root>` が進んで conflict した場合は merge back と重なるので #4509 で決める。
6. **解き手が責任を持つのは両側を合わせた後の解決の差だけ。** 相手側から来た内容と commit は、解き手の差分にも「他の task の commit」の
   拒否にも数えない —— それは人間の commit か、別の task の門とレビューを通った内容で、解き手の書いたものではない。盤面は解き手の pickup のたびに、
   その時点の `task/<root>` と保護ブランチの値を記録し、tip がまだそれを含んでいなければ checkout で merge を始め、conflict の印(`zdiff3`)を
   付けて渡す —— 解き手の仕事は進行中の merge を解いて commit すること。その merge が clean なら、盤面が push して解き手を cancel する。
   解き手の task の差分は、記録した2つの値の機械的な merge(conflict の印つき)から tip までで、門も review も解き手自身もこの1つを読む
   (ADR 0457・0479 の始点の定義の、解き手での置き換え)。門は tip が記録した2つの値を祖先に持つことを要求し、持たなければ拒む。作業中に
   どちらかが conflict なしに進んだ分は、完了後の通常の追いつきが受ける。
7. **解き手の pickup は、path が重なり人間を待たずに着地へ進む根(conflict しておらず、無人 merge か回答済みで CI・push を待つだけ)が
   ある間、および path が重なる別の解き手が先にある間は待つ。** 人間待ちの根(作業台を開いた根を含む)は待つ相手から外れる。並んだ解き手は
   盤面の既存の pickup 順。重なりを1本ずつ解けば、決定5 の立て直しを除いて解き手は根ごとに1回で済み(推論)、順番は待ちの配り方しか
   変えないので、別の物差しは置かない。
8. **解き手の解決が、どちらの側にも無い行を持つか、conflict した hunk を片側だけで解いた(もう片側の変更を落とした)か、conflict
   していない箇所で機械的な merge の結果と違うときだけ review を付ける。** 両側の変更を保って選び・並べるだけの解決は CI に任せる ——
   その行は人間が書いたか、門とレビューを通っている。新しい行は誰も見ていない内容で、落とした変更は門を通った内容を消す。無人 merge
   の前の内容の検査を完了時レビューに預ける ADR 0395 の前提(レビューの後に入る内容はレビューが見届ける、ADR 0111 決定2)を崩さないために見せる。
9. **GitHub の conflict は、tick が開いている PR —— 無人 merge のキュー、merge question の開いている PR(`escalate`)、`external` の PR —— の
   `mergeable` を読んで知る。** 人間が答える前に解き手が解いておく。計算中なら次の tick で読み直す。merge が失敗したときも追いつきを試し、
   conflict すれば同じ道、clean で運ぶものがあれば push し、変わるものが無ければ今どおり hold の merge question に倒す(ADR 0229)。
   `external` は merge の判断を GitHub に委ねる宣言で、PR の head に何を載せるかは委ねていない —— conflict は内容の状態で、解いて push するのは
   盤面の仕事のまま。ADR 0079 決定2・ADR 0265「退けた形」の「`external` の PR は観測しない」を、conflict を解くための `mergeable` と PR の状態の
   読みについてだけ上書きする。外の merge・close は決定4・5 にだけ使い、着地の記録には書かない —— merge の判断を委ねる宣言は空文にならない。
10. **人間の `merge` 回答は、人間が見た head にだけ効く。** 無人 merge は今どおり盤面が最後に push した head を merge する(ADR 0387 決定1)。
    ローカル着地の `merge` 回答の中で conflict すれば、回答を拒んで解き手を立て、人間は解決の後に答え直す。`escalate` では新しい head の
    CI の後に答え直す。人間の回答を保留の意思として持ち、見ていない解決を盤面が merge する形は ADR 0387 決定2 と同じ理由で退けた。
11. **解き手は、自分の分析を添えて人間と作業台に託せる。** 解き手だけが持つ verb で、どの hunk がなぜ人間の判断を要するか・取りうる
    解き方・自分の推奨を渡す。未 commit の作業がある間は拒む —— 解き手は途中の解決を、conflict の印が残っていても merge commit として
    閉じてから託す(ADR 0481 の「checkout の作業は tip で表せる」に揃う)。作業台は決定5 のとおり解き手の tip から開き、question に分析を載せ、
    人間は続きから解く。解き手には `escalate` と `declare_premise_breach` を伏せ、出口は完了と託すことの2つにする。人間の判断が要る
    conflict でも、それを解こうとした agent の考えは人間の材料になる —— 伏せて失敗させる形や、途中の解決を捨てる形は退けた。託した解き手は
    cancelled で終えて「託した」を記録し、その commit は merge back では運ばず、人間の tip が含むときに作業台の取り込みでだけ運ぶ。
    着地は根に立つ question で止まる。

## 退けた形

- **人間が GitHub の「Resolve conflicts」や WebUI のエディタで解く道を既定にする** —— 人間のコード変更で門の数が戻り、内容は入口の検査も記録も通らない。
- **解き手を、done の根を開き直した元の worker や別の根の task にする** —— 状態の逆戻りや帰り先・着地の結び付けが新しく要る。付帯子なら着地の待ち・帰り道・失敗の出口が既存。
- **B の解き手を同じ保護ブランチで着地を待つ PR が無くなるまで待たせる** —— 人間待ちの根で止まる。待つ相手は決定7 に限る。

盤面が merge するのは保護ブランチで、PR の head の外の commit ではないので、#3233 決定1(盤面は外の commit を自分では merge しない)は
変わらない。着地が止まっている間の merge question の面と通知は #4510 で決める。
