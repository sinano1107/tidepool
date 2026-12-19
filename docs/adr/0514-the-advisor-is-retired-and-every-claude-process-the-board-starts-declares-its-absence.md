# advisor は退役する —— 盤面が起動する Claude の process はどれも不在を宣言する

2026-12-19 の triage(issue #4853)で決定。Claude Code が advisor を deprecated とし、停止日を表示するようになった。
停止後も盤面が advisor を pin し続けると、付いていない advisor が `worker_spawned` と学習器のセルに残る。確かめた事実と
実運用の盤面の件数は #4853 に置く。

## 決定

1. **advisor を能力ごと削除する。** agent の宣言、盤面の上限、main からの導出、spawn の `--advisor`、相談と消費分の記録、Precedent の
   マーカー、配分評価と routing meta-review の入力、画面と管理MCP の欄のすべて。実行設定と学習器のセルは (provider, model, effort) になる。
2. **盤面が起動する Claude の process は、worker session も Board call も `CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1` を常に渡す。** 固定版の CLI には
   advisor が残っていて、worker が読む project 層の設定の `advisorModel` から付きうる。外すのは、advisor の無い版に固定版を上げるとき。
3. **agent の `provider` は省略・文字列・文字列の配列の3つの綴りにする。** entry の object は advisor を運ぶためだけの形だった。
   残った `advisor` のための拒否文や読み替えは足さない。トップレベルに schema に無いキーを拒む門(#2694)は、綴り違いの `providers:` が
   省略と読まれて全 Provider に展開されるのを防ぐものなので残す。
4. **過去の記録は移行も読み分けもしない。** event は残り、学習器では pin の有無を区別せず (provider, model, effort) の実績に数える。
   `learner_shadow` の導出の版(ADR 0470)も上げない —— 既存の行は2件で、どちらも推薦と実際が同じセルである。

## 帰結

- 世代と系列の読みのうち、effort の規則が使う具体 id の正規化と、表の行が alias を拒む検査は残る。
- model の差し替えと拒否の記録(ADR 0215 / ADR 0317)、全 session に掛かる stream の timeout 2本(ADR 0041)は残る。
- Throttle が model 固有の窓に照合するのは main の model だけ、という ADR 0489 決定1 は、advisor が無くなって自明になる。
- 配備の順: 盤面の上限を `off` にし、registry の provider entry から advisor を外してから、削除した版に上げる(#4852)。object の entry が
  残っていると registry の読み込みが失敗する。
- 他の ADR が advisor に触れる文は、その時点の記録として残る。

## 退けた形

- **上限を `off` に固定してコードを残す** —— 上流で消える機能の世代表と記録の経路を、版上げのたびに照合し続けることになる。
- **advisor を付けて走った session を学習器から外す** —— 4件のために、退役した欄を読むコードが残る。
