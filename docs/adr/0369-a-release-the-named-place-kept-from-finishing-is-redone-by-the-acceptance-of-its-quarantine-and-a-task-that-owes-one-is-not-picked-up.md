# 名前の場所の事情で済まなかった解放は、その workspace の Quarantine の受理がやり直す —— 済んでいない解放を持つ task は走らせない

**Status 追記: 決定4 の不変条件「済んでいない解放がある場所には Quarantine が開いている」に例外がもう1つある —— 記録が今の宣言と食い違う task の解放は、誰もやり直さず、checkout を残し、Quarantine も立て直さない([ADR 0435](0435-a-record-written-under-a-workspace-name-carries-the-repo-it-was-written-for-and-only-a-human-carries-it-to-another-repo.md) 決定1、2026-12-29、issue #3957)。**

**Status 追記: 決定7 の「後の段の失敗は workspace の Quarantine に落ちるが、checkout を残さない」は、名前の場所の側の失敗に狭まる。host の失敗・registry の止まり・盤面のバグは後始末へ投げられ、checkout は残り、後始末の撃ち直し(落ちた後始末の受理か、registry の Quarantine の受理)が解放をやり直して消す。撃ち直す後始末の無いやり直し(取り分の停止への回答)では、解放の event が書けていればその場で消す([ADR 0433](0433-only-a-typed-resource-failure-stops-a-resource-and-a-board-bug-in-an-unattended-process-goes-where-its-stage-sends-an-unattributable-failure.md) 決定2・5、[ADR 0444](0444-an-unattended-catch-adds-no-question-of-its-own-to-a-failure-that-already-stopped-its-resource-and-teardown-waits-for-that-stop.md) 決定2、2026-12-28、issue #3944)。**

**Status 追記: 決定4 の不変条件「済んでいない解放がある場所には Quarantine が開いている」に例外が1つある —— 写しが session の取り分を超えて済まなかった解放は、取り分の停止が開いている間は Quarantine を立て直さない。名前の場所は壊れておらず、pickup はその停止が止め、解放はその停止への回答がやり直す([ADR 0477](0477-the-floor-bounds-how-much-a-worker-consumes-and-an-allotment-hit-stops-pickup-once.md) の Status 追記、2026-12-20、issue #4478)。**

**Status 追記: 決定1 の「届かなかった merge back を受理が撃ち直す」は、conflict については外れる —— conflict は書く先だけを止め、収束が立てる解き手が受ける。名前の場所の資源の故障で届かなかった merge back は今どおり([ADR 0492](0492-a-merge-back-conflict-stops-only-its-write-target-and-a-resolver-raised-by-convergence-receives-it-a-write-target-is-held-by-one-hand-at-a-time.md) 決定1・4、2026-12-11、issue #4509)。**

**Status 追記: 決定5(worker の repo の故障で残した checkout)と決定7(削除は運ぶ段の完了だけに依る)は、一般則に従う —— 盤面は task の checkout を、記録に無い作業を記録に入れてからでなければ消さず、入れられなければ壊れたものの持ち主(名前の場所なら Quarantine の受理、それ以外は人間の答え)がやり直すまで持ち、在り処は人間に見せない([ADR 0485](0485-the-board-removes-a-task-checkout-only-after-its-unrecorded-work-is-recorded-holds-it-until-the-owner-of-what-broke-redoes-and-shows-humans-only-the-record.md) 決定1〜3、2026-12-10、issue #4340)。**

**Status 追記: 決定3 の「名前の場所の事情なら受理を理由つきで拒む」は、名前の場所の ref が動いた場合に狭まる。盤面の記録が値を名指せない失敗は拒まない —— 比べるだけの値(基準の行)が無ければ比べずに運び、運ぶものを決める値(門の tip)が無ければ解放を失敗にして checkout を残し、回答を通す。拒否文は人間に満たせない条件を言わない([ADR 0480](0480-a-redone-release-the-record-cannot-name-a-value-for-skips-the-comparison-or-fails-and-keeps-the-checkout-and-never-refuses-forever.md) 決定1〜3・5、2026-12-10、issue #3227 / #3156)。**

**Status 追記: 決定7 の「予告の新値から門の tip を探す」読みは置き換わった —— 解放は門の tip を `task_completed` から読み、今のタスクブランチがそれを持つことの確かめだけを残す([ADR 0478](0478-the-baseline-only-compares-the-current-value-and-past-facts-are-written-as-events-in-the-transaction-where-they-happen.md) 決定6、2026-12-10、issue #3156)。**

**Status 追記: 決定7 の「運ぶ」の完了は、運んだ場所が自前で持つ object が名前の場所で欠けも破損も無く読めることを含む —— 門の取り込みも退避も、名前の場所へ入れた直後に確かめ、欠ければ pack を直に入れ直す。消す側(「着いている」の確認と checkout の削除)は変えない。運び終えた後の外からの損傷は守らない([ADR 0388](0388-carrying-into-the-named-place-is-done-only-when-the-objects-the-carried-place-holds-read-whole-there-and-later-outside-damage-is-not-guarded.md) 決定1・2・4、2026-11-21、issue #3222)。**

**Status 追記: 決定4 の末文「その task の workspace の編集も、解放を負う間は拒む」は取り下げる。退けた形「決定4 を test だけで守る」の「workspace の編集はその扉になりうる」は誤った読みだった —— 解放を負う task は必ず pickup の event を持ち、その workspace の Edit は [ADR 0292](0292-assignee-and-workspace-are-fixed-after-pickup-and-a-review-child-needs-a-parent-whose-executor-can-be-read.md) 決定1 が解放の前も後も拒むので、専用の扉は足さない。別の workspace へ移す手は cancel と再登録のまま。決定4 の pickup の門は、不変条件「済んでいない解放がある場所には Quarantine が開いている」に置き換える —— poll が候補を読む前に、済んでいない解放の着け先の Quarantine を立て直す。pickup も着地も人間の内容の取り込みも開いた Quarantine で止まるので、扉ごとの判定は持たない。task ごとの門は、未完了の子を持つ親が候補に上がらず、親子関係で範囲を決めると決着済みの祖先や別の場所の子に例外が要り、pickup 以外の扉にも届かなかった。pickup は poll の中でしか起きないので必ず立て直した後になる。poll と poll の間に pickup 以外の扉が先に通ることは受け入れる。今のコードに入口が見つからなくても、扉を数え上げた主張に乗らず不変条件で守る(2026-11-19、issue #3155。実測は同 issue のコメント)。**

**Status 追記: 決定3 の「『回答は動いた ref を受け入れる』(ADR 0351 決定4)より…を先に立てる」は、比べる相手が無くなる —— 受理は動いた ref を受け入れない。決定7 の末文「走らなかった ref の比較はやり直さず、受理の全撮りがその時点の ref を受け入れる」は、受理の先頭の比較に置き換わる。決定1 の受理の順には、比較2回と「基準へ戻す」の書き戻しが足される。下の追記の「受理は変えていない」はここで閉じる([ADR 0373](0373-the-acceptance-of-a-quarantine-only-confirms-that-every-ref-equals-the-baseline-moved-refs-are-restored-by-the-board-and-only-lost-refs-enter-the-baseline-through-a-named-option.md) 決定1・3・7、2026-11-15、issue #3178)。**

**Status 追記: 決定3 の「受理そのものの範囲は #3151」は、人間の内容の扉の設計(#3158)に移った —— 受理が見せていない移動を受け入れる穴は実測済みで、受理は変えていない([ADR 0370](0370-landing-compares-every-ref-of-the-named-place-against-the-baseline-before-it-carries-or-records-and-the-acceptance-hole-goes-to-the-door-design.md)、2026-11-12、issue #3151)。**

2026-11-11 の grilling(issue #3147、#3126 の実装 review の派生)で決定。ADR 0356 で worker の成果は名前の場所の外(task の checkout)に
移ったが、解放が名前の場所の事情(drift、名前の場所の故障・基準違反)で済まないと、盤面は checkout を残して枠を空け、二度と戻らなかった。
ADR 0356 の前は WIP が名前の場所の中にあり、Quarantine の受理の「working tree が clean」の検査が放置を止めていた —— その後は受理が
checkout を見ないので、済まなかった解放を誰も負わないまま受理が通る。次の pickup はタスクブランチから作り直し、前の session の成果を
運ばない。成果を拾えるのは在り処を知った人間だけで、その告知は残す出口ごとに別の器にあり(drift だけが Quarantine の理由に書き、
ADR 0366 の後は別の観測者が先に登録するとそれも消える)、告知を揃える案は届かない読み手と古くなる場面を限界として積み続けた。
実測と出口の表は #3147 に置く。

## 決定

1. **名前の場所の事情で済まなかった解放は、その workspace の Quarantine の受理の検査の中でやり直す。** 届かなかった merge back を受理が
   記録から導いて撃ち直す(ADR 0240 決定4)のと同じ形で、退避がその対象から抜けていた。盤面が運ぶので、在り処を人間に
   告げる必要は無い —— Quarantine を誰が先に立てたかに依らない。やり直すのは決定7 の「運ぶ」だけで、merge back のやり直しの手前に置く。
2. **やり直す対象は、解放の着け先がその名前の場所である task の、最後の session の未解放の checkout。** 決着は後始末と同じく記録から導く。
   それより前の session が残した checkout には触らない。
3. **撃ち直しが落ちたときの行き先は元の解放と同じ。** 名前の場所の事情なら受理を理由つきで拒む(まだ直っていない)。worker の repo の
   故障なら task の失敗にして受理は通す(ADR 0356 決定2: worker の repo の故障は名前の場所の quarantine ではない)。
   完了の門を通った task の撃ち直しが決定7 の確認を取れなければ(門の記録した tip が今の `task/<id>` から辿れない)拒む ——
   「回答は動いた ref を受け入れる」(ADR 0351 決定4)より `done` ⇔ tip が記録にある(ADR 0359 決定1)を先に立てる。門を通った tip の
   最後の写しを、見せていない ref の移動の上で消さない。受理そのものの範囲は #3151。
4. **済んでいない解放を持つ task は走らせない。** 最後の session の checkout に解放の event も解放の失敗の event も無い task は、pickup を
   記録に書く前に、着け先の workspace の Quarantine を立てて飛ばす。決定2 の「受理の時点で残っているのは最後の session のもの」を、停止の門
   からの推論ではなく不変条件で守る —— pickup が記録に書かれると、済んでいない解放は前の session のものになり、受理から見えなくなる。
   その task の workspace の編集も、解放を負う間は拒む。
5. **worker の repo の故障で残した checkout は変えない。** 出どころが壊れていて盤面には運べない。task の失敗として failure question が
   在り処を告げ、retry は新しい checkout で進む。
6. **drift の Quarantine の理由に在り処を書かない**(ADR 0363 決定4 の前半を外す)。Quarantine の本文には、受理が済まなかった解放を
   やり直すことを固定の文で書く —— 登録した観測者に依らない文だけを本文に置く。
7. **解放の event と checkout の削除は「運ぶ」段の完了だけに依る。** 運ぶ —— 成果を名前の場所の `task/<id>` に着ける —— は冪等で、済むまで
   負う。着いたらその場で解放の event を書く。checkout の削除は解放の最後の step のまま(ADR 0356 決定2)、後の段が落ちても撃つ ——
   削除の失敗が merge back を止めない順を保つ。完了の門を通った task は門が既に運んでおり、
   「着いている」の確認は後始末でも撃ち直しでも同じ: 門の記録した tip が今の `task/<id>` から辿れる。後の段は名前の場所だけを読む: session の間の
   ref の比較は session の終わりの 1 度しか成り立たず(ADR 0345 決定3)、merge back と休止位置は冪等で再走できる(同 決定3、受理が
   merge back をやり直す —— ADR 0240 決定4)。後の段の失敗は今どおり workspace の Quarantine に落ちるが、checkout を残さない。
   「済んでいない解放」は運び終えていないものだけを指す。走らなかった ref の比較はやり直さず、受理の全撮り(ADR 0351 決定4)がその時点の
   ref を受け入れる。

## 退けた形

- **盤面は運ばず、在り処を告げる**(残した checkout を開いた event と解放の event から導き、開いた question を読むときの注釈で告げる)——
  この grilling で一度採って取り下げた。push 通知と retry した worker に届かず、question が開かない残し方は告げられず、人間が手で
  片付けても並び続け、どの checkout かは理由文の path 頼みになった。共有する前提(盤面が運べなかった成果は人間が運ぶ)が根だった。
- **drift の出口だけ直す**(landing が先でも理由に書き足す)—— 名前の場所の故障の出口が残り、登録の冪等(ADR 0366 決定1)に例外が要る。
- **次の pickup の準備でやり直す**(受理ではなく)—— 再 pickup されない決着済みの task の checkout が残る。
- **決定4 を test だけで守る** —— 今ある扉を全部数えたという主張に乗る。workspace の編集はその扉になりうる(コードの読み、#3147)。
- **解放を丸ごと撃ち直す**(ref の比較も含めて)—— 基準違反で落ちた解放は成果を運び終えているのに済んでいない扱いになり、撃ち直しを全撮りの
  前に置けば同じ違反でまた落ち、後に置けば ADR 0351 決定4 の「全撮りは受理の最後」に例外が要る。束ねていたことが根だった。

## 影響

- Status 追記: ADR 0363 決定4 と退けた形(受理で残した checkout から tip を fetch する —— drift の読み手だけを数えた理由だった)、
  ADR 0356 決定2(「解放のどの失敗でも checkout は残す」は成果が記録に着く前の失敗に限る)、ADR 0240 決定4。
- GLOSSARY.md: task の checkout、Slot-release tree rule(drift の後始末の文)、Quarantine(受理が検査するもの)。
- #3057(残した checkout を片付ける契機)は、worker の repo の故障で残したものと前の session の残りに範囲が縮む。
- 実装の spec は #3152。実測の表と箇所の一覧は #3147 のコメント。
