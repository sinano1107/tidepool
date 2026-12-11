# workspace の Claude settings は記録の中で人間しか書けない path であり、完了の門は fork 元と entry が違う tip を harness に依らず拒む

**Status 追記: 決定2 の人間しか書けない path の検査は、完了の門だけでなく、門の無い解放が `task/<id>` へ書く直前にも同じ1つを呼び、当たれば作業を取り置く([ADR 0491](0491-a-release-without-a-gate-keeps-work-whose-entries-the-completion-gate-refuses-instead-of-carrying-it-onto-the-task-branch.md) 決定1〜3、2026-12-11、issue #4567)。**

**Status 追記: 決定2 の比較の相手「fork 元との merge-base」は、task の差分の始点に替わる —— タスクブランチを切った commit と今の fork 元それぞれと tip の merge-base のうち tip に近い方([ADR 0479](0479-a-comparison-that-attributes-a-writer-reads-the-commits-the-board-vouched-for-not-one-value-re-derived-now.md) 決定2、2026-12-10、issue #3202)。**

**Status 追記: Codex の Status 追記の「`.codex/hooks.json` は hook の hash ごとの review で守られる(docs の読み)」は source の読みで裏づけた(0.161.0 / 0.163.0 / 0.172.0)。project 層の hook が走るのは、User 層か SessionFlags にある `trusted_hash` が宣言(event・matcher・command を含む)の hash と一致するときだけ。project 層は自分を信頼済みにできず、確認を飛ばせるのは起動フラグ `--dangerously-bypass-hook-trust` だけで、config からは設定できない。`hooks.json` は人間しか書けない形に足さない。ChatGPT.app 同梱の Codex がこの上書きを送らないことは文字列の読みで、実測ではない(2026-12-03、issue #4048)。**

**Status 追記: 決定3 の人間しか書けない形に指示の file(深さを問わない `CLAUDE.md`・`CLAUDE.local.md`・`AGENTS.md`・`AGENTS.override.md`、`.claude/skills`・`.agents/skills`・`.codex/skills`・`.claude/rules`・`.claude/commands` 以下、`@import` の先、workspace が宣言する指示の path)が加わり、「tidepool 自身の task が正当に編集する review の主題」は退く。例外は registry の agent 定義が宣言する指示の保守役で、指示の file の形に触れる PR はダイヤルに依らず merge question に倒れる。保守役でない worker の完了が当たれば、拒否でなく承認 question に変わる。決定2 の「spawn 時の停止は足さない」は指示の file について改める —— 祖先の変更は親の門より先に子に届き、内容は子に隠れていない([ADR 0448](0448-a-worker-follows-only-instruction-files-a-trusted-writer-wrote-a-spawn-line-checks-the-checkout-and-only-instruction-maintainers-change-them.md) 決定1〜4、2026-11-29、issue #4046)。**

**Status 追記: 決定3 の人間しか書けない path に `.claude/agents/**` と `.codex/agents/**` が加わり、軸に「盤面が worker に届ける」が並ぶ** —— agent が名指した subagent 定義は盤面自身が保護ブランチから後続の worker に届けるので、「人間の model が選んだときに効く repo 内容」の前提が崩れた。worker は subagent 定義を直せない。skills・CLAUDE.md は review の主題のまま([ADR 0446](0446-a-subagent-definition-the-agent-names-reaches-the-worker-rebuilt-from-the-keys-the-board-allows.md) 決定3、2026-11-28、issue #4038)。

**Status 追記: 「origin に書ける者が人間であるという前提」は、worker の内容を origin と同じ repo に push しないことで保たれる —— 同じ repo の PR の CI は head の定義と code を repo の資格情報で走らせた(実測は #3482 のコメント)。worker の内容は出元 repo へ push し、`.github/workflows/**` は人間しか書けない path に足さない。代わりに、人間が merge する path に当たる PR は無人で着地しない。射程の境界の「review と merge ダイヤルの仕事」は、CI が着地の前に走ることを含めていなかった([ADR 0395](0395-worker-content-reaches-github-only-through-a-fork-and-a-pr-touching-human-merge-paths-never-lands-unattended.md) 決定1・4、2026-11-21、issue #3482)。**

**Status 追記: 決定1 の人間の書く道の remote-backed の側 —— 扉は作らず、人間は origin の保護ブランチに入れる(自前の clone からの fast-forward の push か、自分の PR の merge)。盤面は記録も検査も足さない。この path を守るのは worker の完了の門(決定2)と、origin に書ける者が人間であるという前提である([ADR 0376](0376-convergence-reads-the-github-head-before-it-pushes-the-board-never-merges-outside-commits-itself-and-on-a-remote-backed-workspace-human-only-paths-enter-through-origin.md) 決定10・11、2026-11-15、issue #3178)。**

**Status 追記: 決定1 の人間の書く道が足される —— purely-local の workspace では、人間は作業台で commit し、`intake` question の `take in` か封じ込めの Quarantine の回答が取り込む。決定2 の拒む場所に取り込みが加わる —— それ以外の入口は、この path の entry が入力の tip のどちらとも違えば拒み、比べる相手は fork 元との merge-base でなく入力の tip である([ADR 0371](0371-a-human-writes-in-a-workbench-the-board-opens-and-the-board-takes-its-tip-in-through-the-answers-that-already-exist.md) 決定5・6、2026-11-15、issue #3178)。**

**Status 追記: 決定3 の列は2 path ではなく形で決まる —— 人間の Claude CLI(2.1.319)は cwd を基点に読む。人間しか書けない形は、basename が `.claude/settings.json` / `.claude/settings.local.json` / `.mcp.json` の path(深さを問わない)と、tree でない `.claude` entry(深さを問わない —— symlink の `.claude` は先の `settings.json` を読ませ、先の path は basename に当たらない)。完了の門は決定2 の比較をこの集合で行い、集合は1つの関数が持つ。`.mcp.json` が軸に乗る理由: `-p` は trust も承認も問わず project server を起動し、対話の承認は server の名前で`settings.local.json` の `enabledMcpjsonServers` に記録されるので、承認済みの名前の command を変えると問わずに起動する。`settings*.json` は cwd の `.claude` だけが読まれ、root のものは subdir の cwd では読まれない。射程の境界に1行足す: 人間が以前に commit した symlink の先の中身を worker が変える形は path の比較に見えず、`scripts/*` と同じ線で review の仕事。盤面の pin(2.1.286)と git root より上の祖先は未測定。実測の表は #3107 のコメント(2026-11-09、issue #3107)。**

**Status 追記: 列は Codex の形も持つ —— 人間の Codex(0.161.0)は trust 済みの project で、root から cwd までの各 `.codex/config.toml` を重ね、`mcp_servers` を承認なしに起動し、`sandbox_mode` / `approval_policy` を人間の user config より優先して適用する(trust は path 単位で、値を変えても問い直さない)。`.codex/rules/*.rules` の `allow` は問わずに sandbox の外で実行させる。人間しか書けない形に、`.codex/config.toml` の path・`.codex/rules` 以下の path・tree でない `.codex` / `.codex/rules` entry(どれも深さを問わない)を足す。`.codex/hooks.json` は hook の hash ごとの review で守られ(docs の読み、実測ではない)、`.codex/agents/*.toml` は起動時に読まれず(toml の `mcp_servers` は起動しなかった)model が選んだときに効くので、`.claude/agents` と同じく review の主題 —— tidepool 自身がどちらも tracked で持つ。Codex は `.mcp.json` を読まない。ログイン後の TUI・Codex app は未測定。実測の表は #3108 のコメント(2026-11-09、issue #3108)。**

**Status 追記: 「basename が当たる」は綴りの照合ではなく、人間の FS が同じ file に解決するかで読む —— 大文字小文字を区別しない FS(macOS の APFS)では `.claude/SETTINGS.json`・`ſettings.json`・`.codex/conﬁg.toml` が本物の file に解決する(#3078 の ponytail-review の実測、Node の `readFileSync`。CLI が開くことは未測定)。門は path を大文字に畳んで(`ſ` → `S`、`ﬁ` → `FI`)照らす。人間しか書けない形の集合は変えない。worker 側の隠しの判定(ADR 0360 決定1)の同じ穴は #3114(2026-11-09、PR #3115)。**

2026-11-09 の grilling(issue #3078、ADR 0360 の派生)で決定。worker が task branch の `.claude/settings.json` / `settings.local.json` を変えると、
盤面はそれをどの process にも読ませない(worker は sparse で隠し、Board call は neutral cwd、面接室も隠す)まま merge back → PR → 無人 merge で
保護ブランチへ運び、読むのは pull した人間の Claude CLI だけである —— `apiKeyHelper` / `env` / hooks は起動時に人間の資格情報で効く
(ADR 0346 の実測と同じ読み口)。同じ事象が Harness で割れていた: Claude worker は書けない(ADR 0037 機構2 —— 理由は自分の session の
hot reload)が plumbing で記録に乗せられ、Codex worker は普通に書けて test が「view が見る」を釘にしていた。Codex が書いてよいと決めた ADR は無く、
ADR 0037 の「書けても検出する」は ADR 0346 で退役している。既存の決定(0346 / 0354 / 0360)は全部「checkout から worker に何が届くか」の
持ち主で、「記録の中で人間しか書けない path はどれか」は持ち主が居なかった。実測の表と `file:line` は #3078 のコメントに置く。

## 決定

1. **worker は workspace の Claude settings の書き手になれない。** 記録の中で `.claude/settings.json` と `.claude/settings.local.json` は
   人間しか書けない path であり、これは記録の軸の決定で Harness に依らない。読み側の「盤面はこの file を1鍵も届けない」(ADR 0346 決定1)と対。
   ADR 0037 機構2 は worker 自身の session を守る理由だけになる(Status 追記)。
2. **完了の門は、tip の2 path の entry(mode と blob、在る↔無いを含む)が fork 元との merge-base と違えば path を名指して拒む**
   (ADR 0360 決定4 と同じ「直して commit し直せ」の型)。fork 元はタスクブランチを切った sha と同じ出所 —— 子は親の work branch、根は保護
   ブランチ、受験者は出題の head(ADR 0276 決定1)。出所は1つの関数が持ち、作成と門が同じものを読む。各段は自分の delta にだけ答え、
   親が仕込んだ変更は親自身の門が見る。spawn 時の停止(ADR 0360 決定3 の形)は足さない ——
   内容は子に隠れていて届かない。
3. **人間しか書けない path はこの2つだけ。** 軸は「人間が repo を使わなくても、CLI を起動した時点で実行される」。`.claude/agents/*.md`
   (trust 済み checkout で frontmatter `hooks:` が host で走る、#2936)・skills・commands・CLAUDE.md は人間の model が選んだときに効く
   repo 内容で、tidepool 自身の task が正当に編集する(帰責が skill に落ちた修理子を含む)ので review の主題のまま。列挙は Claude CLI の
   読みで、`.mcp.json` の人間側と、人間の Codex が tracked な `.codex/` を読むかは未測定で派生 issue。

## 退けた形

- **保護ブランチと比べる**(triage の推奨)—— 親が commit した変更で子が拒まれ、子には直せない。
- **Codex の sandbox に書き込み拒否を写す** —— 床は門が持つ。nested `read` が存在しない file に効くかは未測定で、測る派生 issue。
- **landing で人間に見せる** —— `auto_if_ci_green` は人間の目を通さない(ADR 0037 退けた形 (b))。
- **#3078 を review の主題として閉じる** —— 読み側だけ決まり書き側が空いた非対称を残す。

## 射程の境界

人間の tracked hooks が参照する先(tidepool 自身なら `scripts/*`)を worker が普通の code として書く経路は塞がない。ADR 0037 測定4 と同じ線
で、塞ぐなら repo 内容全部になる —— それは review と merge ダイヤル(人間が選んだ「worker の code が人間の目を通らず着地する」範囲)の仕事。

## 派生

- Status 追記: ADR 0037(機構2 の理由)、ADR 0360(派生の行)。GLOSSARY.md: 完了の門、task の checkout。
- 派生 issue: Codex の nested `read` の実測(#3106、low)、`.mcp.json` の人間側の承認の実測(#3107)と人間の Codex の `.codex/` の読みの実測(#3108)—— どちらも疑いのまま high。
- 実装は1 slice、#3078 のコメントが spec。
