# 資源を止めるのは型で名指された資源の故障だけ —— 無人の過程の盤面のバグは、その段が帰属の分からない失敗を送る先へ行く

**Status 追記: 決定8 の区間の盤面のバグは、即時でなく10分続いたときに昇格失敗 question になり、直れば盤面が閉じる。`merge_failed` にしないことは変わらない。下の追記の「その token が取れない失敗」は `merge_failed` から外れ、PR をキューに残して GitHub の側の失敗として数える([ADR 0549](0549-the-unattended-merge-always-says-why-a-pr-stays-queued-and-a-failure-that-lasts-ten-minutes-asks-on-what-broke.md) 決定3・4、2026-12-30、issue #1866)。**

**Status 追記: 決定5 の「段ごとの host の線」と決定2・3 は、着地でこう当たる —— 着地の host の失敗と盤面のバグは名前の場所を止めず、git の道具の失敗が名前の場所を止めるのは ref の確認だけである。書く先の pass と、どの根の話かが決まる前の ref の確認は変えない。決定8 の区間で `merge_failed` に残るのは、gh の merge そのものの失敗と、その token が取れない失敗である([ADR 0545](0545-a-landing-stops-a-named-place-only-at-its-ref-check-and-any-other-failure-of-a-roots-landing-asks-on-that-root.md) 決定1・2・4・5、2026-12-28、issue #3946)。**

**Status 追記: 決定3 の「git の道具の失敗」には、git が ref を読めなかったこと(exit 0 で件を落とした、exit 1 で「無い」と同じ答えを返した)も入る([ADR 0526](0526-an-unreadable-ref-is-a-git-tool-failure-no-ref-is-absent-while-another-is-unreadable-and-a-write-whose-read-back-failed-keeps-its-announcement.md) 決定1、2026-12-25、issue #3913)。**

**Status 追記: 決定6 が並べた「記録の task ref が無い」は、型を付けない門としては無くなった。名指していたのは、ref の比較を通った後に、比べた ref の中に `task/<id>` が無いと merge back の前で投げる門で、merge back が解放を離れたとき([ADR 0492](0492-a-merge-back-conflict-stops-only-its-write-target-and-a-resolver-raised-by-convergence-receives-it-a-write-target-is-held-by-one-hand-at-a-time.md) 決定4)に消えた。門を通った完了の解放で、記録の tip を持つはずの `task/<id>` が名前の場所に無いのは、今のタスクブランチが門の tip を持つことの確かめ([ADR 0369](0369-a-release-the-named-place-kept-from-finishing-is-redone-by-the-acceptance-of-its-quarantine-and-a-task-that-owes-one-is-not-picked-up.md) 決定3・7、[ADR 0478](0478-the-baseline-only-compares-the-current-value-and-past-facts-are-written-as-events-in-the-transaction-where-they-happen.md) 決定6)が取れない、動いた ref([ADR 0480](0480-a-redone-release-the-record-cannot-name-a-value-for-skips-the-comparison-or-fails-and-keeps-the-checkout-and-never-refuses-forever.md) 決定1)で、その workspace の Quarantine になる(2026-12-28、issue #3944)。**

**Status 追記: 決定5 の「段ごとの host の線」は、後始末の解放では2つに分かれる —— task の checkout を読む・写す段は [ADR 0485](0485-the-board-removes-a-task-checkout-only-after-its-unrecorded-work-is-recorded-holds-it-until-the-owner-of-what-broke-redoes-and-shows-humans-only-the-record.md) 決定1、それ以外の段(所属の印の照合、運んだ後の名前の場所の確かめ直し、ref の比較と休止位置への復帰)は落ちた後始末(2026-12-28、issue #3944)。**

**Status 追記: 決定2・3 の受ける側の置き場は1つの表になる —— 族 × 段 → 行き先を表が持ち、catch は受けた失敗を表に渡して型を自分で並べない。族の名前は GLOSSARY.md「失敗の族」に置く。挙動は変わらない([ADR 0522](0522-the-destination-of-a-failure-caught-by-an-unattended-process-lives-in-one-table-of-family-by-stage-catches-hand-failures-to-it-and-a-failed-read-declares-what-it-folds.md) 決定2・3・5、2026-12-23、issue #5042)。**

**Status 追記: 決定4・6 の「名前の場所を直せば通るものだけが名前の場所を止める」は、盤面が tree を検査して立てる止まりの一般則に広がった —— 直せば通る所が名前の場所なら Quarantine、書き手なら書いた時点の門の拒否、どちらでもなければ task の失敗([ADR 0498](0498-a-stop-raised-by-checking-a-tree-belongs-to-where-a-fix-makes-the-check-pass-the-named-place-the-writer-or-the-task.md) 決定1、2026-12-14、issue #4622)。**

**Status 追記: 決定7 の例外(人間担当の work の完了の後の merge back は盤面のバグでも Quarantine に残す)は置き換わる —— merge back は収束の書く先の pass が運び、そこでの盤面のバグはその書く先への配達だけを止める failure question を1回立てる([ADR 0492](0492-a-merge-back-conflict-stops-only-its-write-target-and-a-resolver-raised-by-convergence-receives-it-a-write-target-is-held-by-one-hand-at-a-time.md) 決定4・9、2026-12-11、issue #4509)。**

**Status 追記: 旧版の完了で checkout を残して告げる形は、一般則に従う —— 盤面は task の checkout を、記録に無い作業を記録に入れてからでなければ消さず、入れられなければ壊れたものの持ち主(名前の場所なら Quarantine の受理、それ以外は人間の答え)がやり直すまで持ち、在り処は人間に見せない([ADR 0485](0485-the-board-removes-a-task-checkout-only-after-its-unrecorded-work-is-recorded-holds-it-until-the-owner-of-what-broke-redoes-and-shows-humans-only-the-record.md) 決定1〜3、2026-12-10、issue #4340)。**

**Status 追記: 決定6 が spec に残した旧版の完了の tip を確かめられない失敗は決まった —— 旧版の完了は最新の `task_completed` が記録の tip を持たないことで判じ、後始末は名前の場所の Quarantine にして checkout を残し、受理のやり直しは解放を失敗にして checkout を残したことを告げ、回答を通す([ADR 0478](0478-the-baseline-only-compares-the-current-value-and-past-facts-are-written-as-events-in-the-transaction-where-they-happen.md) 決定6、[ADR 0480](0480-a-redone-release-the-record-cannot-name-a-value-for-skips-the-comparison-or-fails-and-keeps-the-checkout-and-never-refuses-forever.md) 決定3、2026-12-10、issue #3156)。**

**Status 追記: 決定3・5 の出所での型は、網に出る git にも及ぶ —— 盤面の git の子は1つの起動口だけが作り、cwd が無い失敗と host の失敗はそこで型になる。網に出る git の一般の失敗の型は #3999 が決める([ADR 0441](0441-the-board-starts-every-git-child-at-one-place-that-types-its-failure-once-and-network-git-only-brings-its-own-env.md) 決定1・4、2026-11-28、issue #2897)。**

**Status 追記: 型の族は4つになる —— remote か仲介に届かない・断られる失敗は「remote の側の失敗」で、pickup と後始末の解放では名前の場所の Quarantine に行き、pickup では修復案内が付く([ADR 0443](0443-a-failure-to-reach-the-remote-or-the-broker-is-its-own-family-and-stops-the-named-place-at-pickup-and-teardown.md) 決定1〜3、2026-11-28、issue #3999)。**

2026-11-27 の triage → grilling(issue #3938、#3903 の triage で族の根として分けた)で決定。無人の過程(後始末・pickup・着地・worker の
準備)の catch は、型の付いた失敗を ADR の決めた行き先へ送り、残りを全部名前の場所の Quarantine にしていた。名前の場所に撃つ git の
失敗は素の `Error` なので、この既定は git の失敗には偶然当たる。だが盤面のバグ(`TypeError`・不変条件の門)と host の失敗も同じ所に
落ち、人間に「名前の場所を直せ」と出る。この既定は誰も決めていない写しで、ADR 0403 決定2 / ADR 0427 決定2(出口は失敗の中身で決まる)、
ADR 0294 決定3、ADR 0342 決定1 と食い違う。箇所の表と読んだ経路は #3938 に置く。

## 決定

1. **範囲は無人の過程の catch である。** 人間が叩く扉は拒否文で返し(ADR 0427 決定3)、worker の verb は ADR 0424 のまま。
2. **盤面のバグは資源を止めず、その段が帰属の分からない失敗を送る先へ行く。** 後始末の中なら落ちた後始末(ADR 0342 決定1)、
   slot を握った後の pickup と worker の準備なら `spawn_failed`(ADR 0294 決定3)、着地なら昇格失敗 question(ADR 0403 決定3)。
   新しい行き先は作らない。後始末の盤面のバグは、名前の場所1つの停止から盤面全体の停止へ重くなる —— ADR 0112 決定3 の
   「直るまで動かないのが正しい」の代償として受け入れる。
3. **盤面が起こす git の失敗は、出所で「git の道具の失敗」の型を持つ。** catch はこの型を、名前の場所に撃つ段の失敗に限って
   名前の場所の Quarantine にする。型は失敗した git の path を持たない —— どの場所かは段の帰責(ADR 0367 / 0370 / 0403 決定4)が
   決める。1つの git が worker の worktree と名前の場所の objects を同時に読む段があり、path では場所が一意に決まらない。
   同じ catch の中で名前の場所以外(worker の checkout・盤面所有の写し・view の一時 dir)に撃つ git は、その段の型
   (worker の repo の故障・写しの host の失敗・ADR 0427 決定2 の写しの資源)で名指す。名前の場所の git の失敗を Quarantine にする
   既存の決定は動かさない。
4. **盤面が名前の場所の状態を観測して投げる失敗も、名前の場所の型を持つ。** 保護ブランチの diverge・ahead、merge back の
   conflict、記録した親が commit でない、など。名前の場所を直せば通る故障で、型が無いと決定2 で盤面全体の停止に倒れる。
5. **disk が満ちた git の失敗は、出所で host の失敗の型にする。** 行き先は段ごとの host の線(ADR 0356 決定2 / ADR 0364 決定2)。
   今の判定は写す段にしか無く、その外の fetch が名前の場所の Quarantine になっていた(#3774)。
6. **名前の場所を直しても通らない不変条件の門は型を付けない。** alternates の門(ADR 0412 決定2)・task の checkout の検査・
   記録の task ref が無い、は決定2 の行き先へ行く。旧版の完了の tip を確かめられない失敗が盤面のバグか名前の場所の故障かは
   spec が判定する。
7. **例外は1つ: 人間担当の work の完了の後の merge back。** `done` を書いた後なので拒否で返せず(ADR 0401 決定1 の (3))、
   後始末の中でもないので撃ち直す runner が無い。撃ち直しの経路が workspace の Quarantine の受理(ADR 0369)しか無いので、
   盤面のバグでもその Quarantine に残す。理由の文は名前の場所の故障でなく盤面の失敗と名指し、答えればやり直すと告げる。
8. **無人 merge の最後の同期区間の盤面のバグは、`merge_failed` でなく ADR 0403 決定3 の昇格失敗 question にする。**
   `merge_failed` は gh の merge が落ちたことを言う question で、盤面のバグを「merge を直せ」と読ませる(#3771)。

## Considered Options

- **盤面のバグの側に型を付ける(門ごとの型)** —— `TypeError` のような想定外のバグは型を持てず、既定が名前の場所のまま残る。
- **git の型に path を持たせる** —— 場所が一意に決まらない段があり、段の帰責と二重になる。
- **人間担当の work の merge back も盤面全体の停止にする** —— 撃ち直す step が無く、受理が再起動まで通らない。

## 派生

- Status 追記: ADR 0342 決定1、ADR 0412 決定2、ADR 0424 決定5、ADR 0294 決定3、ADR 0403 決定3。
