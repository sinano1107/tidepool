# Claude の worker のコマンドにも task temp の下の書ける `HOME` を渡し、床を測る検査は worker の区画の checkout で走らせる

2026-12-22 の triage(issue #5006)で決定。[ADR 0518](0518-codex-worker-commands-get-a-writable-home-in-the-task-temp-and-the-harness-home-stays-unwritable.md) 決定3 は、Claude の sandbox の中の `HOME` は「在って書ける」として、揃えるかを保留した。
この前提は盤面の置き場では成り立たない。`HOME` が在ったのは checkout をホームの下に置いて測ったからで、本物の checkout の在る worker の区画([ADR 0477](0477-the-floor-bounds-how-much-a-worker-consumes-and-an-allotment-hit-stops-pickup-once.md) 決定4)では、`HOME` の dir そのものが床の中に無い。
worker のコマンドが見る `HOME` を盤面が決めておらず、CLI の sandbox の組み方の副作用に任せていた。版上げの適合試験も checkout をホームの下に置いていたので、同じ理由で見逃した。測定は issue #5006 にある。

## 決定

1. **盤面は Claude の worker の起動ごとにも空の `<task temp>/home` を作り、worker のコマンドの `HOME` にする。** ADR 0518 決定1 と同じ性質(書ける、session の中で残る、session を閉じると消える)で、task type を問わない。CLI 本体の `HOME` は credentials の置き場なので変えない。コマンドにだけ届ける手段は、CLI の `CLAUDE_ENV_FILE` が指すファイルである。ファイルは盤面が起動の前に書き、worker が書けない session の dir に置く —— 盤面が決めた値を worker が替えられないようにする。ADR 0518 決定3 はこの決定で置き換える。
2. **床を測る検査の checkout も、spawn と同じく worker の区画に置く。** [ADR 0519](0519-checks-that-measure-the-worker-sandbox-take-their-shape-from-the-spawn-and-floor-rows-live-in-the-cli-conformance-test.md) 決定1 の「spawn と同じ組み立て」に、checkout の置き場を含める。settings・フラグ・env・task temp が同じでも、checkout の置き場だけで床の中の答えが変わった。
3. **効き目は CLI の版上げの適合試験で測る。** worker のコマンドの `HOME` が `<task temp>/home` で書けることと、そこに置いた rc が sandbox の外で実行されないことを、プロファイルごとに確かめる(ADR 0519 決定4)。CLI は env のファイルを読めなくても止まらず、元の `HOME` のまま走るので、版上げで効かなくなっても他の行には理由が出ない。

## 退けた対案

- **落ちたテストだけを直す**:`$HOME` に書く道具は repo ごとにあり、一般解にならない(ADR 0518 と同じ)。
- **CLI 本体の `HOME` を床で書けるように開ける**:盤面の `HOME` は credentials と host の設定の置き場で、sandbox の外で走る CLI 自身が読む。worker が書けると、ADR 0518 決定2 が塞いだ経路と同じ形になる。
- **checkout をホームの下へ戻す**:区画は、worker の消費を盤面のディスクから隔てるための置き場である(ADR 0477)。副作用で現れる `HOME` のために戻す理由は無く、そこに書いたものは Bash の呼び出しをまたいで残らない。
