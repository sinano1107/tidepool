# conflict を受ける作業台は運ばれる側で鍵を分け、人間担当の work の作業台は子を含む tip だけを子の入口が取り込む —— 作業台の寿命は指し手でなく中身で決める

**Status 追記: 追記2 の「D の merge back が conflict していれば取り込めない。release が workspace を隔離し…受理の検査は merge back をやり直す(帰り先が cancel 済みでも)」は外れる —— merge back の conflict は workspace を隔離せず、収束が書く先に作業台と question を受け手として立てる。cancel 済みの持ち主の書く先には、収束も受理のやり直しも運ばず受け手も立てない(持ち主の cancel は受け手を閉じる)([ADR 0492](0492-a-merge-back-conflict-stops-only-its-write-target-and-a-resolver-raised-by-convergence-receives-it-a-write-target-is-held-by-one-hand-at-a-time.md) 決定1・4・6、2026-12-12、issue #4584)。**

**Status 追記: 決定2 の「取り込むものが無い」の項目の列挙(作業ツリーが clean、HEAD が書く先の branch、`board/*` 以外の branch と stash に書く先に無い commit が無い)は、[ADR 0481](0481-work-beyond-the-task-branch-is-named-at-the-gates-and-never-folded-silently-at-release.md) の一般則(到達と基準)と task の checkout と共有する1つの判定に置き換わる —— 列挙の外の tag・notes・cherry-pick の途中・linked worktree も拒む。worktree が clean であることは作業台の側の条件として残り、決定6(書く先の branch が無い作りかけ)は判定の外で変わらない(2026-12-10、issue #3259)。**

**Status 追記: 2026-11-25 の追記(#3769)の「local 着地の ff と merge…は今のまま」のうち ff は無くなる —— local 着地は常に merge commit を書く。着地の側に他の task の検査を足さないことは変わらない([ADR 0418](0418-a-purely-local-landing-never-fast-forwards-it-always-writes-a-merge-commit-whose-first-parent-is-the-old-protected-value.md)、2026-11-25、issue #3646)。**

**Status 追記: 2026-11-25 の追記(#3769)の限界「worker の tip の履歴は検査していない」は消える —— worker の tip を受ける口も同じ数え方で拒む([ADR 0417](0417-a-worker-tip-holding-another-tasks-commits-is-refused-where-the-board-receives-it-the-gate-writes-nothing-and-a-release-fails-and-keeps-the-checkout.md)、2026-11-25、issue #3824)。**

2026-11-17 の grilling(#3352)で決定。ADR 0371 は作業台を (workspace, 書く先の ref) ごとに1つとし、同じ鍵の入口に共有させた(決定1・7)。
鍵を決めた #3182 決定6 の時点では1つの鍵に入口は1つで、その後に入口が積み重なった —— 保護ブランチの鍵に local 着地と `take in`
(#3184 決定9、理由は「鍵は足さない」)、`task/<root>` の鍵に追いつき・merge back の撃ち直し・`pr_merge`。回答は sha も branch も
運ばないので(ADR 0371 決定2)、入口は鍵にある tip が自分の question のための人間の commit か、別の question のものか、誰も触らない
古い値かを区別できず、書く先と違う tip を全部取り込もうとして拒んだ。#3284 の実装の上で、古い tip が無関係な clean な着地を止める、
A の merge が C の回答で着地する(ADR 0371 決定6 に反する)、残骸が作り直されない、を観測した。#3344・#3347 は同じ根の疑い。
観測と場面の表は #3352 のコメントに置く。

## 決定

1. **conflict を受ける作業台の鍵は (workspace, 書く先の ref, 運ばれる側) である。** 運ばれる側は入口が merge で書く先へ運ぶ ref
   (子や task のブランチ、origin の保護ブランチ、GitHub の head)。運ばれる側が同じ入口は1つを共有する(受理の 11 と積み残しの
   `retry` が同じ子を運ぶとき、`pr_merge` と外の commit の `retry` が同じ head を運ぶとき)。local 着地は task ごとに1つになる。
2. **鍵が持ち主を決める。** conflict を受ける作業台の tip は、書く先に含まれていなければその入口のもので、祖先の条件(ADR 0371
   決定3)を欠けば拒む。書く先に含まれれば取り込むものは無く、入口は盤面の手で進む。ただし「無い」と判定するのは、作業ツリーが
   clean で、HEAD が書く先の branch にあり、`board/*` 以外の branch と stash に書く先に無い commit が無いときだけで、崩れていれば拒む
   —— commit を忘れた「捨てる」を盤面が push で上書きしないため。読めない作業台はどの入口でも拒む。
3. **人間担当の work 自身の作業台は (workspace, `task/<H>`) のまま、人間の書きかけと子の conflict を同じ場所で受ける(ADR 0374
   決定8)。** 人間自身の入口(取り込み・完了)はいつもその tip を自分のものとし、子の merge back の入口は tip がその子を含むときだけ
   取り込み、含まなければ盤面の手で merge する。子の conflict をここで受けるのは H が書き始め済み(`task_work_started`、担当は凍って
   いる、ADR 0374 決定4)で `done` の前だけで、それ以外は子ごとの作業台で受ける。
4. **purely-local の保護ブランチは、人間自身の内容の作業台 (workspace, 保護ブランチ) を `take in` と封じ込めの修理が共有し、
   着地は決定1 の task ごとの作業台で受ける。** task の内容と人間の内容は混ざってはならない(ADR 0371 決定6)。local 着地の
   `merge` は、答えている task 以外のどの task(決着済み・cancel 済みを含む)のブランチの commit を含む tip も拒み、`take in` と
   封じ込めの回答は未決着か着地待ちの task のものを拒む(hold は着地待ち)。数えるのは書く先にも答えている task の tip にも無い
   commit だけである。封じ込めの Quarantine が未取り込みの commit を持つ人間の内容の作業台を開くときは、理由文がそれと捨て方を言う。
5. **寿命は中身で決め、指し手(開いている question)は数えない。** 決定1 の作業台は取り込みが成功し、tip が取り込んだままで作業ツリー
   が clean なら消す。開くときは、決定2 の「取り込むものが無い」の条件を満たせば作り直し、そうでなければそのまま使う。人間担当の work
   の作業台は作り直さず、`done` でだけ消す。人間の内容の作業台は取り込みの後も消さない(共有する相手の question が path を名指して
   いる)。workspace の削除の扉は、人間の内容の作業台に未取り込みの commit があれば拒み、無ければ消す。
6. **書く先の branch が無い作業台(作りかけ)は、盤面の手がある入口では取り込むものが無いとして進み、完了の扉・取り込みの操作・
   `take in`・封じ込めの回答では拒む。** 盤面の手の無い入口で「無い」とすると、人間が入れたと思う commit を落とす。

## 退けた形

- **共有のまま、tip がまだ運ばれていない運ばれる側を含むかで持ち主を推測する**(この grilling で一度採った)—— 巻き戻しで運ばれる側
  が既に書く先にあり、人間の「捨てる」commit が無視されて盤面が落とした内容を push する。1つの着地の作業台に A と C が載ると互いの
  回答を拒み合って詰まる。cancel した task の merge が別の task の着地に乗る。
- **人間担当の work の作業台も子ごとに分ける** —— 書きかけの無い場所で子の conflict を解き、自分の作業台へ `board/task/<H>` を merge
  するとき同じ conflict をもう一度解く。
- **回答に「作業台を取り込む / 盤面の手で進む」の選択肢を足す** —— ADR 0371 決定2 を覆し、選び違えれば同じ拒否に戻る。
- **封じ込めの回答は検査だけにし、修理は `take in` で入れる** —— 「直して答える」の1手が2回の回答になる。

## 帰結

- ADR 0371 決定1・7(鍵と共有)、決定2 の読み(条件を欠く tip を常に拒む)、ADR 0373 決定9(開くのは鍵ごとに冪等 —— 鍵が増える)、
  ADR 0374 決定8 の「子の conflict はいつも H の作業台で受ける」(書き始め済みで `done` の前に限る)、ADR 0374 決定11 の
  「そこを指す開いた question がある間は消さない」、#3184 決定9 を、この ADR が置き換える。
- 同じ書く先の2つの作業台が両方 tip を持つと、2つ目の取り込みは1つ目の包む commit を欠いて A7a で1回増える(#3347 と同じ費用)。
- `pr_merge` の「拒否した」印は `refs/heads/board/*` の外に置き、拒否だけが書く(引き直しの prune で消えず、人間が merge する ref と
  分かれる)。作業台の番地は互いに入れ子にならない葉で、運ばれる側の名前は1対1に符号化する。これらと文面は spec #3273 への上書きが持つ。

## 追記(2026-11-25 の triage、issue #3769)

決定4 の「他の task のブランチの commit を持つ tip を拒む」を、`task/*` へ書く入口(人間担当の work の完了と `take_in_work`、子の
merge back、追いつき、外の head の取り込み)にも広げ、取り込みの入口は数える範囲を必ず宣言する。検査が保護ブランチへ書く入口にしか
無かったので、人間担当の work が `board/task/<A>` を merge して完了すると A の commit が `task/<H>` に入り、H の着地が A の成果を A の着地
なしに保護ブランチへ運んだ(未着地の A と cancel 済みの X の両方を実際の扉で再現した。観測と入口の表は #3769 のコメント)。

- **拒むのは入口である。** commit が作業台の tip にある間は人間がやり直せるが、`task/<H>` に入った後は取り除けない(ADR 0053 根拠1)。
- **`task/*` へ書く入口が数えるのは、すべての task(決着済み・cancel 済みを含む)のブランチの commit である。** 数えないのは、入口の入力
  (書く先の今の値、運ばれる側の値)、帰り先のブランチの今の値(ADR 0374 決定6 —— 人間は帰り先を merge する)、保護ブランチの今の値に
  ある commit。
- **子孫の例外は作らない。** 子の成果は merge back でだけ届く。子の conflict を人間担当の work 自身の作業台で受けるとき(決定3)、その子は
  運ばれる側として入力にある。
- **着地の側に検査は足さない。** local 着地の ff と merge、remote-backed の push は今のまま。守るのは commit の同一性(履歴と記録)で、
  内容を写すこと(cherry-pick)は制限しない(ADR 0289 決定3)。
- `take in` と封じ込めの回答の範囲(未決着か着地待ち)、外の head そのものを検査しない線(ADR 0376 決定11)は変えない。

退けた形:

- **保護ブランチへ書く時点で数える** —— 拒んでも `task/<H>` は書き換えられず、人間に直す手が無い。書く箇所は着地だけでなく、remote-backed
  では盤面は保護ブランチを書かない。
- **「答えている根とその子孫」を数えない例外にする** —— 根と子孫の判定は `parent_id` と系譜で食い違っていて(#3225 / #3270 / #3723)、
  その食い違いの読み手が増える。正当な入力は入口が既に渡している。
- **数えない範囲を帰り先の連鎖の全体に広げる** —— 同じく系譜の判定が要る。上の祖先の未着地の成果が要るなら cherry-pick する。

限界: 子の conflict を受けている作業台で別の子のブランチも先に merge した tip は拒まれる(1つずつ解けば通る)。remote-backed で squash
された task のブランチは、内容が保護ブランチにあっても拒まれる(保護ブランチを merge する)。ブランチが失われた task(ADR 0392)の commit
は数えられない。worker の tip の履歴は検査していない(#3824)。`take in` と封じ込めの回答は cancel 済みの task のブランチの merge を
通す(#3825)—— 下の追記2。誤った着地の記録の仕組み(着地を履歴から読む)は #3646 が持つ。

Status 追記: ADR 0371 決定3 の「祖先のほかに履歴は制限しない」と、それをそのまま当てる ADR 0374 決定6 は、他の task のブランチの commit
について狭まる。

## 追記2(2026-11-25 の triage、issue #3825)

`take in` と封じ込めの回答が cancel 済みの task(と祖先に cancel のある done の task)のブランチの commit を数えないのは、そのまま
にする。cancel 済みの成果は自分では着地しないので、人間がそれを取り込んでも、どの task の着地も迂回しない。

- **取り込んだ後に根になる子は中身を運ばない。** 系譜は祖先を内容で読む(ADR 0105)ので、cancel 済みの X のブランチが保護ブランチに
  入ると X は飛ばされ、X の下の done の子 D が根になる。D の中身は merge back で `task/X` にあり、取り込みで保護ブランチに入っている
  ので、D の着地は `nothing_to_land` で終わり、question を立てず保護ブランチを動かさない(実際の扉で再現し、テストで固定した)。
  `board/task/D` を直接 merge しても同じ —— D は X から fork しているので X の commit も一緒に入る(再現した。テストは無い)。
- **D の merge back が conflict していれば取り込めない**(再現した。テストは無い)。release が workspace を隔離し、隔離が開いている間
  `take in` は拒まれる。受理の検査は merge back をやり直す(帰り先が cancel 済みでも)ので、人間がその作業台で解くまで抜けられず、解いた後は D の履歴が
  `task/X` にある。
- **範囲を揃えても塞がらない。** X の変更を cherry-pick して取り込んでも同じ状態になり(コードの読み)、内容を写すことは制限しない(上の追記)。
  系譜が cancel された祖先を飛ばす読みそのものは #3270 が持つ。

限界: 実測したのは `take in` だけである。封じ込めの回答は同じ範囲の検査を通り、D の結末は保護ブランチの中身だけで決まるので扉に
依らない、という読みに留まる。X の上に生きた祖先がいる形も実測していない(コードの読みでは D の帰り先がその祖先のブランチになり、D は根にならない)。`nothing_to_land` で終わった D の着地の状態が表示されないのは #2138。
