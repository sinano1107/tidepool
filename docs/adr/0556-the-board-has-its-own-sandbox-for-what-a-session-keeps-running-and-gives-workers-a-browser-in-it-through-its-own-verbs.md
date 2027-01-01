# 盤面は自分の sandbox を持ち、その中のブラウザを盤面の verb で worker に使わせる

2027-01-02 の grilling(issue #4860)で決定。worker は画面を見て確かめることができない。host にブラウザが無いだけではない。Harness の sandbox の中で起こしたプログラムは、そのコマンドが終わると残らないので、動かし続けて見る場所が無い。両方の CLI が持つブラウザの機能は、人間のデスクトップか vendor の cloud を前提にしていて、盤面の worker では使えない。ブラウザは開発の確認だけの道具ではなく、調べものや手続きを含むどの task でも使うものなので、repo ごとの用意に任せず盤面の機能にする。実測と試作、engine の比較は #4860 のコメントに置く。

## 決定

1. **盤面は、自分で作る sandbox(盤面の sandbox)を持つ。** Harness が作る worker の sandbox とは別のもので、session の間ずっと続けて動くものを置く。最初の中身はブラウザと、worker が起こすプログラム。後者を要しない task が普通にあるので、ブラウザだけでも成り立つ形にする。作るのは最初の呼び出しの時で、使わない session には何も作らない。session が終わる時は、盤面が成果を取り込む前に消す。
2. **届く範囲は、その session の worker の床を越えない。例外は unix socket の1点である。** 読み書きの範囲は worker と同じ型の床、通信先は workspace の `allowed_domains`、資源は session の取り分に数える。盤面の資格情報と env は渡さない。ブラウザを動かすには unix socket を許す必要があり、[ADR 0517](0517-the-worker-floor-opens-no-unix-socket-with-a-path-on-any-harness.md) が塞いだ Harness の messaging socket に届いてはならない。だから **worker の task temp は見せず、専用の一時領域を持たせる**。
   メモリと process の数には、session の取り分の内側でさらに小さい上限を付ける。当たったら盤面の sandbox だけを消し、verb が当たった上限を名指すエラーを返す。次の呼び出しで作り直せる。取り分に当たった session は回収され、pickup も止まる([ADR 0477](0477-the-floor-bounds-how-much-a-worker-consumes-and-an-allotment-hit-stops-pickup-once.md) 決定6)ので、内側の上限が無いと、重いページ1つで盤面が止まる。大きさは取り分と同じく、コードの規則がホストの大きさから導く。
3. **床が効いていることを確かめてから使う。** 作れない、または閉じているはずのものが開いている host では、verb を伏せ、伏せた事実を記録する。弱い sandbox で動かすことはしない。
4. **床は sandbox-runtime で作る。** どちらの Harness の worker にも同じものを使え、ログインが要らない。
5. **worker に見せるのは盤面の verb で、ブラウザを操作する engine は既製品に任せる。** [ADR 0450](0450-a-worker-files-and-reads-issues-through-board-github-verbs-and-what-it-may-reach-is-the-intersection-of-its-request-its-authority-ceiling-and-its-roles-ceiling.md) の GitHub と同じ形で、そこでも実行は `gh` がする。verb なら、出す操作を盤面の言葉で決められ、engine を替えても worker から見える形は変わらない。ページの中で任意の script を動かす操作は出さない。最初の engine は agent-browser とする。普段は操作できる要素だけを返せ、読む量が少ない。ページから来た文は信頼できない文として、盤面の文と区別できる印で囲む。
6. **許可は agent 定義が宣言する「使える・使えない」の1つで、既定は使えない。** クリックが送信にもなるので、操作の名前では読みと書きを分けられない。歯止めは通信先の側にある。
   - 記憶と routing の修理には出さない。ほかの役は、ブラウザとプログラムを起こす verb の両方を使える。
   - 起こせるプログラムを、コマンドの名前では絞らない。review が成果物を書き換えないことは、盤面の sandbox が書き込みを防いで保証する。`review_allowed_commands` は、Claude の sandbox で checkout を読み取り専用にできなかったための手段で([ADR 0035](0035-review-write-floor-lives-in-the-permission-layer.md))、Codex の review には無い。書き込みを防げない host では、review にプログラムを起こす verb を見せない。
   - worker の subagent が呼べば、盤面の verb なので今の規則どおり拒む。後で開けられるよう、ブラウザは名前で区別できる形にする。
7. **ログイン状態を載せる日のために、守ることだけを先に決める。** 最初の版のブラウザは、どれもログイン状態を持たない。載せる時は、盤面がサイトとアカウントの分かる名前で持つ。worker は許可されたログイン状態のブラウザを操作できるが、ログイン情報そのものは、worker にも、worker が起こしたプログラムにも読ませない。分け方と渡し方は #5840 で決める。
8. **ブラウザ・engine・sandbox-runtime の版は、盤面の checkout が固定する。** 古いブラウザで外のサイトを開き続けないよう、版を上げる手順書を置く。

## 帰結

- 通信先は `allowed_domains` に限るので、行き先を前もって挙げられない調べものは、このブラウザではできない。それは検索と取得の道具の仕事で、#5837 が持つ。
- repo が版を決めるテスト用のブラウザは、ここでは扱わない。repo の依存として、依存の用意を盤面の sandbox で走らせる #5838 に含める。
- 画面を画像で見て座標で操作する道具(computer use)は、同じ sandbox に後から載せられる(#5839)。

## 退けた形

- **worker の sandbox の中で、worker がブラウザを用意して動かす** —— コマンドが終わると続かず、ブラウザを入れる手順がどの session にも要る。
- **CLI のブラウザの機能を使う** —— 上に書いた前提が盤面の worker に合わない。
- **代理 MCP(ADR 0327)で既製の MCP を見せる** —— 代理 MCP は、盤面の外のサーバを人間が登録して使わせる形である。盤面が自分で備えるものに、登録も URL も資格情報も要らない。
- **`codex sandbox` で床を作る** —— 試した設定では unix socket が塞がったままで、通常版の Chrome も仮想の画面も起きなかった。
- **bubblewrap を直接組む** —— 通信先の制限を自作することになる。
- **Playwright MCP を engine にする** —— 動いたが、盤面が MCP の接続を保ち、返る量を自分で削ることになる。agent-browser が実際に困りものになれば替える。
