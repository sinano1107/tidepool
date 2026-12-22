# Codex の worker のコマンドには task temp の下の書ける `HOME` を渡し、Codex 本体の `HOME` は worker に書かせない

**Status 追記: 決定3 は置き換える —— Claude の `HOME` が「在って書ける」のは checkout をホームの下に置いたときだけで、worker の区画の checkout では存在しない。Claude の worker のコマンドにも `<task temp>/home` を渡す([ADR 0521](0521-claude-worker-commands-also-get-a-writable-home-in-the-task-temp-and-floor-checks-run-from-a-checkout-in-the-worker-area.md) 決定1)(2026-12-22、issue #5006)。**

2026-12-21 の grilling(issue #4911)で決定。Codex の worker の sandbox の中では、worker の `HOME`(盤面の家の `codex-homes` の下、[ADR 0512](0512-the-codex-per-spawn-home-lives-in-the-board-home-outside-tmp.md))が存在しない。`$HOME` や `os.homedir()` の下に書く道具とテストは、repo を問わず ENOENT で落ちる(tidepool では、CI では通るテストが4件落ちた)。
[ADR 0460](0460-a-workers-toolchain-is-a-property-of-the-host-supplied-by-the-human-who-prepares-it-and-its-home-writes-go-to-the-task-temp.md) 決定3 は「根は worker の `$HOME` が書けない」と認めたうえで、XDG と npm の書き込み先を task temp へ向け、`HOME` そのものは付け替えなかった。`$HOME` に直接書く道具は、その形では救えない。
測定は issue #4911 にある。

## 決定

1. **盤面は Codex の起動ごとに空の `<task temp>/home` を作り、worker のコマンドの `HOME` にする。** Codex 本体の `HOME` は今のまま([ADR 0510](0510-the-board-never-splits-what-it-delivers-per-spawn-by-closing-a-shared-place-the-harness-rereads-and-codex-gets-a-per-spawn-home.md) / ADR 0512)にする。コマンドにだけ届ける手段は Codex の shell の env の設定で、sandbox の外で走る hook には届かない。task type は問わず、preflight の観測も spawn と同じ設定で走る([ADR 0259](0259-harness-specific-checkout-properties-stop-only-the-harness-workspace-pair-and-codex-enumerates-its-own-skills.md) 決定3)。ADR 0460 決定3 の「`HOME` そのものは付け替えない」は、Codex の worker のコマンドについて改める。Claude の credentials のための理由は、Codex には当たらない。task temp の下に置くので、session を閉じるときに消え、task をまたいで共有されない(ADR 0460 決定6)。
2. **Codex 本体が読む `HOME` は worker に書かせない。** 理由は2つある。1つは skill の写しの置き場である(ADR 0510 / 0512)。もう1つは shell snapshot で、Codex は thread の環境を写すために `HOME` の rc を読む login shell を sandbox の外で起こす。worker が書ける `HOME` に置いた rc は、sandbox の外で実行された。
3. **Claude の worker の `HOME` は、この決定では変えない。** Claude の sandbox の中では、盤面の `HOME` は Bash の呼び出しごとに使い捨ての層で、在って書けるが、次の呼び出しには残らない。session の中で残る決定1 とは性質が揃わない。CLI 本体の `HOME` は credentials の置き場なので付け替えられないが、CLI には Bash のコマンドにだけ env を渡す `CLAUDE_ENV_FILE` がある。それで揃えるかは、盤面の床で効き目を測ってから決める(issue #4936)。
4. **ADR 0510 決定2 の「`HOME` は worker に読みだけを開ける」は、写しの root だけを開けると読む。** `HOME` そのものは開けない。決定1 の後は、worker のコマンドが Codex 本体の `HOME` を読む理由も無い。
5. **CLI の版上げの適合試験([ADR 0186](0186-every-harness-pins-a-verified-cli-version-and-a-mismatch-stops-pickup-and-board-calls.md) 決定7)で効き目を測る。** 対照として Codex 本体の `HOME` の rc が snapshot で実行されることを確かめたうえで、worker のコマンドの `HOME` が `<task temp>/home` で書けること、そこに置いた rc が sandbox の外で実行されないことを確かめる。壊れうるのは snapshot や shell の env の設定の挙動が変わる版上げのときだからである。

## 退けた対案

- **`HOME` を書けるようにし、`$HOME/.agents` だけを読み取りのみにする**:ADR 0512 が恐れた付け替えは Linux では起きなかった(読み取りのみの mount を動かせない)。しかし決定2 の snapshot の経路で、worker の rc が sandbox の外で実行される。塞ぐには login shell と Codex 本体が `HOME` の下で読むものを全部数える必要があり、閉じ漏れが残る側になる。
- **`HOME` を読み取りだけ開ける(ADR 0510 決定2 の字面どおり)**:dir は見えるが書けないので、ENOENT が EROFS に変わるだけである。
- **repo 側(tidepool のテスト)を直す**:`$HOME` に書く道具は repo ごとにあり、一般解にならない。
