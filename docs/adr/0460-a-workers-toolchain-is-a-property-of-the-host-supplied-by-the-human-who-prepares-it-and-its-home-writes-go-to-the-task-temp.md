# worker の道具立ては host の性質で、host を用意する人間が供給する —— `$HOME` の下の書き込みは task temp へ向け、read-only を運ぶ型もテストを回せるようにする

**Status 追記: 決定3 の「`HOME` そのものは付け替えない」は、Claude の worker のコマンドについても改める —— 盤面は Claude の起動ごとにも空の `<task temp>/home` を作り、コマンドにだけ `HOME` として渡す。CLI 本体の `HOME` は変えない。下の追記の「issue #4936 で決めるまで変えない」はこれで決着した([ADR 0521](0521-claude-worker-commands-also-get-a-writable-home-in-the-task-temp-and-floor-checks-run-from-a-checkout-in-the-worker-area.md) 決定1)(2026-12-22、issue #5006)。**

**Status 追記: 盤面自身の node は道具立てに含めない —— worker のコマンドは道具立ての node で走り、盤面が worker の中に置くプログラムは盤面の node を絶対 path で指す。道具立ての node の既定の版は checkout のファイルに置き、VM は起動のたびにその正確な版を入れる。決定2(版は host に1つ)を repo ごとの選択へ開け直すかは issue #4977 で決める([ADR 0520](0520-the-boards-node-is-pinned-by-the-checkout-and-kept-apart-from-the-toolchain-node-and-floor-only-failures-are-caught-where-board-owned-inputs-change.md) 決定2・5、2026-12-21、issue #4970)。**

**Status 追記: 決定3 の「`HOME` そのものは付け替えない」は、Codex の worker のコマンドについても改める —— 盤面は Codex の起動ごとに空の `<task temp>/home` を作り、worker のコマンドの `HOME` にする。`$HOME` に直接書く道具は、XDG と npm の付け替えでは救えなかった。Claude の `HOME` は、揃えるかを issue #4936 で決めるまで変えない([ADR 0518](0518-codex-worker-commands-get-a-writable-home-in-the-task-temp-and-the-harness-home-stays-unwritable.md) 決定1・3、2026-12-21、issue #4911)。**

**Status 追記: 決定3 の「`HOME` そのものは付け替えない」は、Codex の起動では改める —— Codex の起動には、盤面が spawn ごとに作る `HOME` を渡し、解錠の列の写しをその下の `.agents/skills` に置く。道具が `$HOME` の下に書く先を task temp へ向ける土台と、Claude に盤面の `HOME` を渡すことは変わらない([ADR 0510](0510-the-board-never-splits-what-it-delivers-per-spawn-by-closing-a-shared-place-the-harness-rereads-and-codex-gets-a-per-spawn-home.md))。**

**Status 追記: 決定7 の Codex の機構「checkout の中にしか置けない依存の dir にだけ書き込みを開ける」は改める —— 依存の dir を入れ子の書ける root にすると、Codex がその直下に重ねる mountpoint で `npm ci` が落ちる。checkout の根を書けるようにし、spawn の時点で根の直下に在る entry をすべて読むだけに束縛する。決定7 の目的と Claude の側は変わらない([ADR 0464](0464-codex-read-only-types-write-only-what-was-absent-from-the-checkout-root-at-spawn.md) 決定1、2026-12-06、issue #4326)。**

2026-12-05 の grilling(issue #4304)で決定。#4250 で、worker が tidepool の checkout で `npm ci` とテストを回せるかを調べるうちに、もっと根の問題が見えた。worker が使える道具は、VM の image が盤面自身を動かすために入れたものだけである。workspace が「自分には何が要るか」を言う場所は無い。node の workspace で worker が動くのは、node がたまたま盤面と同じ道具だからである。実測の表と現状の調査は #4304 のコメントに置く。

## 決定

1. **道具立て(GLOSSARY.md)は host の性質であり、供給するのは host を用意する人間である。** workspace も worker も道具立てを足せない。人間が足す道具は、worker の読みの床の内側に置く(ADR 0257 が開け直す OS の場所。`/opt` と `$HOME` の下は worker から見えない)。image を持つ実行先へ移る案(#3116 / #4112 / #457)は、それらの結論が出たときの別の決定とする。
2. **版は道具ごとに host に1つだけ置く。** workspace の版の指定(`.nvmrc` など)には応えない。版の管理ツールは扱わない。版の管理ツールは `$HOME` の下に入り、網からダウンロードするので、決定1 に反する。
3. **道具が `$HOME` の下に書く先は、共通の env の土台で task temp に向ける。** XDG の4変数をまとめて付け替え、XDG に従わない道具の固定値も同じ土台に置く。提供元ごとには分けない。`HOME` そのものは付け替えない。盤面の `HOME` を渡しているのは Claude の credentials の置き場のためである(ADR 0358 決定2 / ADR 0354)。Codex の `npm_config_offline` は、Codex に外への到達が無かった頃の名残として消す。
4. **worker には、道具立ての規則だけを伝え、何が入っているかの一覧は伝えない。** 伝える規則は3つである。道具立ては host が固定している。言語の実行環境・版の管理ツール・system のパッケージを自分で入れようとしない。要る道具が無ければ、回り道せずに止まって報告する。依存(workspace ごとの中身)を入れることは、道具立てを足すことと区別する。
5. **網は ADR 0072 のまま、workspace ごとに人間が開ける。** 決定1 で道具立てに宣言の場所を作らないので、そこから要るドメインを導く元が無い。
6. **道具の cache は task をまたいで共有しない。** 書ける共有の cache は、1つの worker が書いた中身を、別の task が検証しないまま使う(多くの道具は cache の中身を信じる)。さらに、別の workspace が取ってきたものを読めるようにする(ADR 0256 決定1 の理由)。容量は溜まらない。task temp は session を閉じるときに消え、slot は1つだからである。盤面が持ち、検証できた中身だけを読み取り専用で見せる共有は、将来の仕事とする。
7. **read-only を運ぶ型(review と `memory_repair` / `routing_repair`)も、テストを回せるようにする(ADR 0033 追記 #146 を保つ)。** Claude では、依存を入れるコマンドを許すかを、人間が `review_allowed_commands` で決める。書き込みは OS の層で checkout の中に閉じ、床は permission 層のままである(ADR 0035)。Codex には許可コマンドの層が無く、profile が書き込み床のすべてなので、checkout の中にしか置けない依存の dir にだけ書き込みを開ける。env で checkout の外へ向けられる依存の置き場は、この一覧に入れない。

## 退けた案

- **workspace が道具立てを宣言し、盤面が入れる** —— sandbox の外で入れるなら、ADR 0072 が `prepare_command` を退けた理由(worker が仕込んだものを、次の pickup で盤面が sandbox の外で実行する経路)に当たる。sandbox の中で入れるなら、system のパッケージに要る root が無い。
- **npm の固定値だけを土台へ移す** —— 道具ごとに同じ穴を埋めることになる。根は「worker の `$HOME` が書けない」ことである。
- **Codex の reviewer に checkout 全体の書き込みを開ける** —— Codex の review の書き込み床が丸ごと消える。
- **Codex の reviewer はテストを回さない** —— 単一の提供元でワークフローが完結すること、という前提に反する。
