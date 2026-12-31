# 盤面が remote から答えを得られなかっただけの失敗では人間の回答を再開の条件にしない —— 範囲を絞って確かめ直し、10分続けば知らせ、通れば盤面が閉じる

2026-12-31 の triage → grilling(issue #2727)で決定。remote の側の失敗(remote か仲介に届かない・断られる、[ADR 0443](0443-a-failure-to-reach-the-remote-or-the-broker-is-its-own-family-and-stops-the-named-place-at-pickup-and-teardown.md))は、
registry・workspace・着地のどこでも1回目で question を立て、人間の回答だけが再開の門だった。[ADR 0052](0052-registry-source-of-truth-is-the-remote-main.md) の「時間で自己回復しない」が根拠だが、
GitHub の障害は分から時間で戻る。放置して回す盤面は、数分の障害でも次に人間が見るまで止まる。同じ失敗を issue の読み([ADR 0328](0328-a-transient-issue-expansion-failure-excludes-github-reading-tasks-from-the-poll-and-raises-a-question-after-ten-minutes-and-per-task-gates-walk-with-the-head.md))と
無人 merge([ADR 0549](0549-the-unattended-merge-always-says-why-a-pr-stays-queued-and-a-failure-that-lasts-ten-minutes-asks-on-what-broke.md))は別の形で扱い、直すたびに計測の写しが増えていた。コードの読みと実盤面の数は #2727 に置く。

## 決定

1. **答えを得られなかっただけの失敗では、人間の回答を再開の条件にしない。** 盤面が確かめ直し、続けば知らせ、答えが得られれば自分で閉じる。安全を
   確かめられない間は、影響する範囲を始めない。失敗の瞬間に自己回復するかは分からないが、答えを得られたかは分かる。封じ込めの観測不能
   ([ADR 0537](0537-a-containment-check-that-got-no-answer-stops-the-harness-as-unobservable-and-the-boards-own-re-check-releases-it-while-an-observed-breach-still-waits-for-the-human.md))は同じ規則の別の実装である。逆(悪いと分かった失敗は必ず人間を待つ)は規則にしない。
2. **remote の側の失敗は、影響する範囲だけを外し、成功を挟まず10分続いたら question を立て、通れば盤面が閉じる。** 当てるのは registry の読み直し、
   pickup の workspace の fetch、後始末の fetch、着地。待っても直らないと分かるもの(ssh の origin、remote に無いブランチ)も分けない —— 失うのは
   知らせの約10分だけである。
3. **Quarantine は立てない。止めるのは「まだ通っていない」という事実で、question は知らせるだけにする。** question を停止にすると、通信の復旧で
   閉じたとき、同じ資源の question に隠れた別の故障まで消える。手元の git の故障と、読めたが壊れている registry は、今どおりすぐ Quarantine にする。
   待つ理由と始まりは、外した task の行に出す。registry なら行でなく盤面全体の停止の列挙に出す。人間の扉(`start_work`、作業台、完了)で同じ失敗が起きれば、
   理由を言って拒むだけにする —— 人間はその場で結果を見ていて、やり直せる。
4. **確かめ直しは、token の取得を含む、書き込まない非同期の到達確認を1分ごとに撃ち、通れば poll か収束を走らせる。回復とみなすのは本物の通信が通ったときだけ。**
   盤面の git の通信は同期で、無応答なら1回30秒まで盤面全体が固まる([ADR 0330](0330-github-api-round-trips-do-not-stop-the-board-gh-runs-asynchronously-and-bounded-and-git-ref-writes-stay-synchronous-with-the-same-bound.md))ので、毎分は撃てない。registry の版が動くのは今どおり pickup の瞬間だけで、
   ADR 0052 決定2 がタイマーを退けた理由に触れない。到達確認が通った後の本番も落ちたら、次の本番は10分後にする。盤面の都合で
   本番を撃てなかった時間(slot が埋まっている、など)は、続いた時間に数えない。
5. **registry に届かない間、新しい task は始めないが、収束と無人 merge は最後に取れた写しで続ける。** どちらも普段から前の pickup の写しを読む。
   引き受けること: その間に盤面の外で狭めた権限は、復旧後の pickup まで効かない。
6. **後始末の fetch の失敗は計測せず、後始末を先へ進める。** 成果はその前に名前の場所へ着いていて、同じ fetch を次の pickup がやり直す。
7. **着地の失敗は、根ごとの昇格失敗 question のままにする。** push は届いた上で中身を理由に断られることがあり、要るのはその根の `retry` か「着地を
   終える」である。この規則で立てた question が開いていても、収束はその根を撃ち続ける —— 撃たなければ復旧を観測できない。閉じるのは立てた側だけで、
   無人 merge と収束のどちらが立てたかを記録に残す。PR が読めても、push が直った証拠にはならない。
8. **計測と、question を立てて閉じる手は1つの module が持つ。** 続く poll の失敗・issue の読み・PR の読み・PR の処理も載せる。poll の失敗は盤面のバグ
   なので、共有するのは計測だけで、決定1 には入らない。封じ込めの観測不能は、question が停止そのものである形を ADR 0537 が選んだので載せない。
9. **着地を除く remote の側の失敗の question は、repo ごとに1枚にする。** 落ちている用途を本文に並べ、その repo の用途が全部通れば閉じる。計測は用途ごとに
   分けるので、片方の回復はもう片方を消さない。issue の読みの計測も repo ごとにする。
10. **計測は memory に持つ。** 起動時に、開いている question の通信を1回試し、通れば閉じ、落ちれば計測を始め直す。用途が無くなれば(workspace の削除、
    宣言 repo の変更、PR の決着、待つ task が無くなる)計測から外し、残りが無ければ question を閉じる。

## 退けた形

- **1回目で question を立て、通れば閉じる** —— 数分の障害のたびに、用の無い question が立っては消える。
- **元の issue の workspace の fetch だけを直す** —— GitHub 全体の障害では、先に registry の止まりが盤面全体を止める。
- **poll 全体を1分ごとに走らせる** —— 毎回使用量まで読み直し、本物の fetch で盤面が固まる。
- **着地の失敗も repo ごとの1枚にまとめる** —— 中身を理由に断られた根を、終える手が無い。

## 帰結

- registry と workspace の repo が違えば、GitHub の1回の障害で question は2枚以上立つ。根の question も届けられない根の数だけ並ぶ。どれも復旧すれば閉じる。
- 代理 MCP サーバに届かない失敗は今も1回目で question になる。決定1 に揃えるかは派生 issue が持つ。
