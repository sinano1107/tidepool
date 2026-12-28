# 封じ込めの検査が答えを得られなかった停止は、破れの停止と分け、盤面自身の測り直しで解く —— 破れていると分かった停止を解くのは人間の回答だけのまま

2026-12-28 の triage → grilling(issue #5336)で決定。封じ込めの検査は「成立」か「不成立」しか答えず、破れていることも測れなかったことも同じ
Quarantine になっていた。[ADR 0033](0033-worker-containment-via-harness-sandbox.md) は不成立に確認 question を立てると決めたが、測り損ねを分けては書いていない。
測れなかった停止で人間が足せる情報は無く、回答を受理する条件も同じ検査の合格である。それでも人間を待つので、無人運転
([ADR 0527](0527-the-third-gate-first-runs-dependent-issues-overnight-with-no-session-beside-the-board.md))では、壊れていない盤面が止まり続ける。
観測・実測・コードの読みは #5336 に置く。

## 決定

1. **封じ込めの観測不能を、破れの停止と別の種類の停止にする。** 測れない間はその Harness の worker を拾わない([ADR 0036](0036-human-surface-is-guarded-by-a-credential.md))ことは変えない。
   変えるのは解き方だけで、後の検査が合格すれば回答なしで決着する。同じ種類に印を足す形にしないのは、人間の回答だけが門という規則に
   例外が混ざり、session の途中で見つかった破れ(pickup の検査が問わないもの)まで合格で解けるからである。
2. **観測不能に数えるのは、検査が答えを出さずに終わったと分かる終わり方だけで、1つずつ名指す。** 時間切れ、signal での終了、応答なし、CLI からの
   読める報告なし、canary 自身の打ち切り。名指していない失敗は破れの側に残す。検査は破れの証拠も例外で返すので、逆向きに
   「破れだけを名指す」と、名指し漏れが次の合格で消える。道具が入っていないことと版の不一致は答えが出ているので、破れの側である。
3. **答えを得られなければ、停止を立てる前にその場で1回だけ撃ち直す。** 盤面自身の event loop の塞がりのような一瞬の事情は、塞がりが解けた後の
   撃ち直しで消える。破れていると分かったときは撃ち直さない。
4. **停止が開いている間は、盤面が poll の外で、前の測り直しが終わってから5分後に測り直す。起動時にも測り直す。** 合格なら決着させて pickup の契機を
   撃つ。poll の中で測り直すと、固まった CLI が別の Harness の task も待たせる。その Harness の task が無い間は、直っていても question が残る。
5. **破れていると分かれば、観測不能の question を閉じ、同時に破れの question を立てる。** 測り直しでも、人間の回答の検査でも、走っている session の
   観測でも同じである。1つの Harness で両方は開かない。
6. **観測不能の question にも回答でき、受理の前に同じ検査をする。** 待たずに再開したい人間のためで、必須ではない。model のターンを使う入れ子の skill の
   検査([ADR 0473](0473-a-skill-the-claude-cli-discovers-mid-session-stops-the-harness-and-the-vendors-withholding-is-the-ordinary-path-not-the-floor.md) 決定3)は、破れの側の回答だけに残す。
7. **通知は、最初の測り直しでも答えを得られなかったときに初めて送る。Quiet hours の中では送らない。** 停止と画面の question はすぐ出る。人間が
   何もしなくても閉じるものでは人間を呼ばない。夜は盤面が測り直しを続けており、起こしても人間にできることはほとんど増えない。
8. **Board call の口で CLI の版を読めなかったときも、同じ撃ち直しと同じ停止にする。** [ADR 0186](0186-every-harness-pins-a-verified-cli-version-and-a-mismatch-stops-pickup-and-board-calls.md) 決定3 の、呼び出しを断ることは変えない。
   黙って断るだけにすると、pickup の無い盤面で CLI が答えない事実が残らない。

## 引き受けること

- 固まった CLI では、停止を立てる poll が検査の上限の2回分まで待つ。
- 観測不能が夜通し続けば、その Harness の task は朝まで止まり、人間が知るのも朝である。
- 走っている session の init 行を読めないことは範囲に入れない。その session をもう一度測れず、CLI の出力の形が変わった疑いのほうが強いので、
  人間の回答を待つ。

## 退けた形

- **撃ち直しだけを足し、停止は人間の回答を待つ** —— 頻度は下がるが、2回続けて測り損ねた無人の盤面は同じ形で止まる。
- **10分続くまで停止の question を立てない**([ADR 0328](0328-a-transient-issue-expansion-failure-excludes-github-reading-tasks-from-the-poll-and-raises-a-question-after-ten-minutes-and-per-task-gates-walk-with-the-head.md) の形) —— 停止は question の行そのものなので、
  遅らせれば止まった事実が再起動で消える。人間を呼びすぎないことは決定7 が受け持つ。
- **event loop を塞がないことで直す** —— 塞がりは原因の1つでしかなく、別の理由の測り損ねが残る。塞がりの観測は別の issue が持つ。
