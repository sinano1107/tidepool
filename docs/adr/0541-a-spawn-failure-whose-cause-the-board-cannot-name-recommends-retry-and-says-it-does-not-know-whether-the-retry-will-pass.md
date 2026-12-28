# 原因を名指せない spawn の失敗は retry を勧めたまま、retry が通るかを盤面は知らないと1枚目から言う

2026-12-28 の triage(issue #643)で決定。[ADR 0118](0118-a-pickup-whose-worker-never-ran-enters-teardown-at-the-moment-of-failure-and-a-session-begins-when-its-container-is-opened.md) 決定4 が retry を勧めたのは、この族に残る fs / git の失敗が一過性でありうるからだった。
その後、資源の故障の多くは資源の停止へ移り(ADR 0274 / 0331 / 0433)、代わりに帰属の分からない例外と盤面のバグがここへ来るようになった
([ADR 0294](0294-an-unexpected-poll-exception-never-fells-the-board-and-is-reported-by-a-row-then-a-rerun-checked-question-or-enters-teardown-when-the-slot-is-held.md) 決定3、[ADR 0433](0433-only-a-typed-resource-failure-stops-a-resource-and-a-board-bug-in-an-unattended-process-goes-where-its-stage-sends-an-unattributable-failure.md) 決定2)。一過性の失敗も残っているが、盤面は見分けられない。それでも question は
「retry すれば新しい session が続ける」とだけ言い、通る見込みがあるように読めた。実運用の観測は #643 に置く。

## 決定

1. **原因の型を持たない spawn の失敗の question は、retry の説明の前に2つの事実を言う** —— 一過性かどうかを盤面は知らないこと、原因が
   残っていれば retry は同じところで落ちること。retry がどこから続くか(既存の task branch、作業は保持)の説明は残す。ADR 0118 決定4 の
   「断言は3つだけ」をこの2つだけ広げる。原因の所在を推測しない線は変わらない。
2. **推奨は retry のままにする。** question は選択肢の1つを推奨しなければならず、捨てるものが無いのは retry である。abandon は同じ分解判断の
   未完了の兄弟も捨てる(ADR 0048)ので、原因を直して retry すべき失敗では作業を失わせる。
3. **範囲は worker が1度も走らなかった、型の無い失敗だけである。** 同じ失敗になると分かっている失敗は型を持ち、既に abandon を勧める
   (ADR 0360 決定3)。worker が走った後の failure question は、次の session の結果が変わりうるので触れない。

## Considered Options

- **同じ例外での連続を数え、2枚目から事実を足して推奨を abandon に変える**(#643 の元の案)—— 分かるのは無駄な retry を1回押した後で、
  1枚目の誤解は残る。2枚目の abandon も決定2 の理由で誤りうる。例外の文には pickup ごとに変わる path が入り、一致の判定にも規則が要る。
  代償として、盤面は前回と同じ例外だと知っていても言わない。retry を繰り返しても原因に気づけなかった例が観測されたら決め直す。
- **盤面が1度だけ自動で retry する** —— リトライの判断は常に人間のものである(GLOSSARY.md「Watchdog」)。型の無い失敗には盤面のバグも来る。
- **この question だけ推奨を無くす** —— 推奨を必須にする登録の検査に例外が要る。文で足りる。
