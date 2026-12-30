# 人間面から変わる盤面の設定は値と一緒に event を書き、pickup は判定に使った使用量を残す

2026-12-30 の triage(issue #5643)で決定。Spend-down・Pause・オフセット・取り分の残し方・Quiet hours・盤面のタイムゾーン・表示言語は、
今の値を上書きするか消すだけで、変えたことを残さなかった。実行設定・記憶・meta-review の設定は event を残していた。設定を変えたら残すという
決まりがどこにも無く、書き手ごとに任されていたためである。Spend-down の失効が event に残らないと書いた #5184 の実装が、新しい設定を
同じ欠けのまま足した([ADR 0532](0532-when-the-human-share-of-a-short-window-is-kept-is-a-setting-and-while-the-human-sleeps-the-board-may-spend-up-to-the-line-at-waking.md))。また、使用量の観測は Provider ごとに最新の1件しか持たないので、ある pickup がなぜ
通ったかを後から説明できない。観測は #5643 に置く。

## 決定

1. **人間面の API から変わる盤面の設定は、値と event を同じ transaction で書く。** 「人間が変える」とは限らない —— タイムゾーンはブラウザが
   自動で報告する([ADR 0022](0022-board-timezone-is-reported-by-the-browser.md))。実効値が変わらなければ event は書かない。event は盤面スコープで、push 通知・決定ログ・judge の入力には載せない。
2. **Spend-down は、行を書き換える4つの出来事(有効化・窓への結び付け・解除・失効)をすべて残す。** event だけで状態の移り変わりをたどれる。
   失効の event の時刻は、盤面が窓の交代に気づいた時刻である。使用量は候補があるときしか読まないので、線が戻った時刻とは何時間もずれうる。
   線が戻った時刻は、event が運ぶ結んだ窓の reset から読む。
3. **pickup の event は、その poll が読んだ Provider ごとの使用量と、判定に使った上限を持つ。** 読めなかった Provider は、その状態と理由を持つ ——
   別の Provider に回った理由になる。上限も残すのは、後の読み手に今の答えとして読ませるためでなく、その時の判定の記録だからで、
   窓が閉じているかを保存しない [ADR 0530](0530-whether-a-window-is-closed-is-derived-at-each-read-and-an-unobservable-record-is-re-read-by-the-call-a-human-waits-on.md) 決定1 は変わらない。Quarantine や封じ込めで外れた Provider は question が残るので、載せない。
4. **漏れはテストで止める。** 人間面の API の書き込みの口を実装から数え上げ、設定の口は event が増えることを確かめ、それ以外は対象外の理由を
   書かせる。口を足して分類しなければ落ちる。

## 退けた形

- **設定の event だけを残す** —— その時の使用率が無いので、なぜ通ったかを説明できない。
- **pickup の記録だけを残す** —— Spend-down がいつ・なぜ消えたかに答えない。
- **今の値を event から組み立て直す** —— 値の読み手は困っておらず、欠けているのは変更の記録だけである。
- **盤面の token で API を叩いた AI を、人間と分けて記録する** —— サーバからは見分けられず、分けるには自己申告に頼る。回答や cancel など
  人間面の操作すべてに同じことが言えるので、設定だけで決めない。

## 帰結

- pickup が起きなかった時間の理由は、直接は残らない。設定の event から推測できるが、待っていた間の使用率は残らない。
- 決定4 のテストは HTTP の口だけを数える。管理MCP だけに設定の口を足すと見つからない。今の管理MCP の設定の口は、どれも HTTP と同じ書き手を通る。
