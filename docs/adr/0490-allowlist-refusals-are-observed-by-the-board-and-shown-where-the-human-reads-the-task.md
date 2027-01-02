# 許可リストの拒否は盤面が観測して記録し、人間が task を読む面に並べる —— 証拠は提供元の構造化されたものだけ、観測していない床は null

**Status 追記: 決定2 の「提供元が構造化して返すもの」に、盤面の sandbox([ADR 0556](0556-the-board-has-its-own-sandbox-for-what-a-session-keeps-running-and-gives-workers-a-browser-in-it-through-its-own-verbs.md) 決定1)の proxy が構造化して返す断りが加わる。記録では `domain` と別の鍵 `board_sandbox` に置く。`domain` は worker 自身の sandbox の通信先で、今も `null` のまま(2027-01-02、issue #5849)。**

2026-12-11 の triage → grilling(issue #4462)で決定。#1879 の門の1周で、review の worker の Bash 24 回のうち 12 回が承認待ちで拒まれ、
テストを走らせないままレビューを終えた。拒否の大半(9回)は `npx vitest run` が `review_allowed_commands` に無かったことによる。
値は人間が足した(registry `f1532c8`。足した後に review がテストを通せるかは #4564 で確かめる)。しかし人間がそれに気づけたのは transcript を読んだからで、盤面は拒否を1つも記録していない。
Claude CLI は結果の行に `permission_denials` を出すが誰も読まず、Codex の stream の読み手はコマンドの status も終了コードも読まない。値を書く人間に拒否が届かないので、
workspace が増えても、repo のテストのコマンドが変わっても、同じことが黙って繰り返される。拒否の内訳と、調べた読み手・面のコードの位置は #4462 に置く。

## 決定

1. **観測するのは、データが持ち上げられる床での拒否だけである。** 対象は Review command allowlist と Domain allowlist の2つ(GLOSSARY が
   「データが床に触れるのはここと Domain allowlist の2つだけ」とする床)で、これを**許可リストの拒否**と呼ぶ。拒否を直すのはその値を書く人間である。
   解く値の無い拒否(work の worker の承認待ち、#4071)はこの決定の外に置く。それを直すのは盤面のコードであり、届け先が違う。
2. **証拠は、提供元が構造化して返すものだけを認める。** tool の結果の文面からは拾わない。文面は CLI の版で黙って変わるからである。
   worker の自己申告にも頼らない(行の拒否、ADR 0184 と同じ線)。構造化された証拠が無い組み合わせでは推測せず、「観測していない」と記録する。
3. **記録は session ごとに、`worker_exited` の兄弟の欄として持つ。** 床ごとに3つの状態がある。
   - 配列 = 観測した結果。空なら拒否が無かった。
   - `null` = この session では観測していない。提供元に証拠が無い場合と、結果の行が無い場合(中断・異常終了)の両方を含む。
   - 欄なし = その session にその床が無い(Codex の session と、Claude の review 以外の session にはコマンドの床が無い)。
   数えるのは、値を足せば開く拒否だけである。明示の deny、盤面の hook、read-only 型の書き込みツールの拒否は、値では開けないので数えない。
4. **Codex は最初から同じ語で表す。** Codex は今も review を取れるが、許可コマンドの層を持たない(ADR 0460 決定7)。
   今の Codex の session は、コマンドの床が欄なし、通信先が `null` になる。証拠が得られる日が来たら、`null` を配列に変えるだけで済む。
5. **人間には、task を読む面に並べる。** 完了報告の行(triage の log)と、worker の session を持つ task についての question
   (escalation・failure・premise_breach・stop_reason)の本文の下である。
   表示を組み立てる関数は1つにして、それらの面で共有する。拒否が1件以上ある task にだけ出し、同じ文は回数でまとめる。観測していない床は、その欄の中の一文に留める。
   PR へのコメントには出さない(読み手が repo の公開範囲に広がる)。merge の問いの本文にも入れない(review の中身を merge の問いに入れないという今の形を保つ)。
   workspace ごとの集計は作らない。読み手は task の一覧で足りる。
6. **拒否が出ても、review は普通に完了する。** 盤面は止めず、question も立てない。判断の材料が欠けたことは、merge を決める人間が決定5 の面で読む。
   worker の verb に欄は足さない。拒否は記録から導けるからである。
7. **Claude の review の prompt に、`review_allowed_commands` の前置を並べる。** 通信先の許可リストは既に prompt に並べており、伝え方を揃える。
   ADR 0460 決定4 が伏せるのは道具立ての中身(在庫)で、許可は在庫ではないので、この線に触れない。Codex にはコマンドの層が無いので何も並べない。

## 退けた案

- **worker に許可の一覧を伝えるだけにする** — 撃ち直しは減るが、値が欠けていれば走らせられないことに変わりはない。値を書く人間には届かない。
- **拒否のたびに人間へ question を立てる / review を止める** — レビューに要らない拒否でも(今回の `gh` の1回)、人間の注意を使わせる。
- **文面からも拾う** — 拾える範囲は広がるが、版が上がると黙って外れる。外れたことにも気づけない。
