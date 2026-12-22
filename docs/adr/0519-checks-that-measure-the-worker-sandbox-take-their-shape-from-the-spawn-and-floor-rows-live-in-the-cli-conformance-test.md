# worker の sandbox を測る検査は spawn と同じ組み立てから形を取り、床の行は版上げの適合試験に置く

**Status 追記: 決定1 の「spawn と同じ組み立て」には checkout の置き場も含める —— 床を測る検査の checkout は worker の区画に置く。置き場だけで床の中の答えが変わった([ADR 0521](0521-claude-worker-commands-also-get-a-writable-home-in-the-task-temp-and-floor-checks-run-from-a-checkout-in-the-worker-area.md) 決定2)(2026-12-22、issue #5006)。**

**Status 追記: 決定5 の行は、Harness の版上げのほかに、盤面の node の版上げ(両方の適合試験を丸ごと)と 道具立ての node の既定の版の更新でも走らせる。spawn の env が原因の失敗は床と無関係と読まれるので、CI で worker の env の下でテストを走らせて検知する([ADR 0520](0520-the-boards-node-is-pinned-by-the-checkout-and-kept-apart-from-the-toolchain-node-and-floor-only-failures-are-caught-where-board-owned-inputs-change.md) 決定4〜6、2026-12-21、issue #4970)。**

2026-12-21 の grilling(issue #4931)で決定。canary は、主に「塞がるべきものが塞がるか」を測ってきた。#4910 の unix socket の `EPERM` は canary ではなく worker の review で偶然見つかり、Codex の permission canary は worker の spawn と違う形(network proxy 無し)で測っていたので、同じ listen が通って見えた(#4912)。
spawn の形の写しは、Codex だけで少なくとも3箇所あった —— spawn の本物、permission canary、適合試験の egress の行 —— そのうち2箇所が spawn とずれていた。Claude の適合試験の worker の形の走行も、env が worker と違っていた。測定(どの `-c` が答えを分けるか、`codex sandbox` と `codex exec` の比較)は issue #4931 にある。

## 決定

1. **worker の sandbox の中で通るか塞がるかを測る検査は、worker の spawn と同じ組み立てから形を取る。** permission canary、適合試験の sandbox の行、deploy の canary のすべてが対象。Codex は `spawnConfig()` の `-c` の全部、Claude は worker の起動と同じ settings・tools・フラグ・env(`CLAUDE_CONFIG_DIR` を含む)の組み立て。task temp も盤面と同じ作り方にする。
   [ADR 0147](0147-the-codex-preflight-probes-read-the-board-owned-user-config-and-only-fail-open-skew-is-closed.md) の「検査を厳しくする向きのずれは許す」はこの検査には当てはまらない。通るべき行と塞がるべき行を両方持つ検査では、どちらの向きのずれもどちらかの側を緩める —— proxy が無ければ、unix socket の塞がるべき行は偽の失敗に、通るべき行は偽の合格になる。
2. **Codex の検査は `codex sandbox` のまま走らせる。** spawnConfig の `-c` を全部渡せば、床の性質は `codex exec` の shell tool と同じ答えになった。違ったのは許可外ドメインで worker に何が見えるか(tool の呼び出しごとの失敗)だけで、それは床の行ではない。
3. **行の置き場は、答えを決めるもので分ける。** CLI の版と盤面の設定だけで答えが決まる行は、版上げの適合試験([ADR 0186](0186-every-harness-pins-a-verified-cli-version-and-a-mismatch-stops-pickup-and-board-calls.md) 決定7)に置き、版上げ手順書の「Premises that depend on the pin」の表に1行ずつ載せる。host や盤面の家の置き場で答えが変わる行は、起動時と pickup ごとの検査に置く。
   CLI は pin されていて、挙動が変わるのは版を上げたときだけである。Containment capability の「宣言を検証した版でだけ保証する」と同じ線になる。spawn ごとの preflight に行を足すと、放置運用の盤面で偽の Quarantine が増える。
   [ADR 0517](0517-the-worker-floor-opens-no-unix-socket-with-a-path-on-any-harness.md) 決定3の後半(「繋げないことの検査は、canary が spawn と同じ形で測るようになってから足す」)はこの決定で置き換える —— 繋げないことの行は適合試験に置く。
4. **行を持つ基準は ADR の決定である。** 床について「worker はこれができる/できない」と書いた ADR の決定1つにつき、その決定が及ぶ Harness × プロファイルごとに、通るべき行か塞がるべき行を1つずつ持つ。床を開け閉めする決定が出たら、行が要ることが記録から追える。
5. **未知の「通るべき行」は、tidepool 自身のテストを worker の形で走らせる行で検知する。** 走らせるのは一式か、子 process・socket・ネットワークなど床に触る性質で選んだ部分集合。適合試験に、sandbox の中と外で同じテストを走らせ、中でだけ落ちるテストがあれば不合格とする行を1本持つ。列挙は知っている行しか写さず、#4910 を見つけたのは worker が repo のテストを走らせたことだった。tidepool のテストを正当な作業の代表にするのは、ADR 0517 決定2(他の repo のツールは床の制約として受ける)と同じ線である。

## 退けた対案

- **床ごとの行の一覧を新しい置き場に1つにまとめる**:版上げの適合試験と手順書の表が既に行ごとの合否を持っており、置き場を増やすとまた散らばる。
- **Codex の検査を `codex exec`(偽の Responses endpoint)に替える**:床の答えは変わらず、偽の endpoint の手間と、拒否された egress でコマンドが途中で殺される競合が増える。
- **通るべき行も spawn ごとの preflight に足す**:CLI の版が変わらない限り答えは変わらないのに、毎 spawn の負荷と偽の Quarantine だけが増える(#711)。
