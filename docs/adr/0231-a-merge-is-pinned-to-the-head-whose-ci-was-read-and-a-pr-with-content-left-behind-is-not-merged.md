# merge は CI を読んだ head に固定し、積み残しのある PR は merge しない

**Status 追記: 決定1 の固定は head だけでなく、CI が試した head と保護ブランチの組に広がる —— 保護ブランチが進んでいれば、盤面は取り込んで CI を走らせ直し、人間の `merge` 回答は拒んで緑の後に答え直させる([ADR 0529](0529-a-merge-is-pinned-to-the-head-and-protected-branch-its-ci-tested-and-a-stale-pair-is-caught-up-and-retested.md)、2026-12-26、issue #4625)。**

**Status 追記: 決定の「盤面の push した先に無い内容を持つ(ADR 0105 の内容の述語で測る)」は、盤面が push した値と比べるときは履歴で読む —— 比べる2つがどちらも盤面が書く値だからである。GitHub が報告した head と比べるときは今どおり内容で読む([ADR 0507](0507-arrival-is-read-by-history-between-board-written-values-and-by-content-against-values-written-outside-the-board.md)、2026-12-16、issue #4762)。**

**Status 追記: 決定4 の「盤面の外で push された head」は断定でなくなり、「盤面の記録に無い head」と読む —— push の後・記録の前に盤面が落ちると、盤面自身の push が記録に無い head になる。`pr_head_observed` は誰が push したかを言わない([ADR 0401](0401-a-death-between-an-outside-write-and-its-record-needs-only-the-post-crash-minimum-fail-closed-no-wrong-record-and-a-named-exit.md) 決定3、2026-11-22、issue #3515)。**

**Status 追記: 決定1 の「読んだ後に head が動けば、無人 merge はキューに残って次の tick で新しい head の CI を読む」は、盤面が push した head へ動いたときだけ残る —— 盤面が最後に push した sha と違う head(書き換え・巻き戻しを除く)は、キューを外して推奨 hold の merge question に倒し、人間の `merge` は盤面がその commit を伝えるまで1回拒む([ADR 0387](0387-the-board-merges-unattended-only-the-head-it-last-pushed-and-a-human-merge-on-a-head-the-board-did-not-push-is-refused-once.md) 決定1・2、2026-11-20、issue #3210)。**

**Status 追記: 決定3 の人間の merge 回答と無人 merge は、積み残しを読む同期区間の頭で名前の場所の全 ref を基準と比べる(fetch の await の後は比べ直す)—— 動いていれば、回答は拒まれて question は開いたまま残り、無人 merge はキューに残り、どちらも workspace の Quarantine を登録する([ADR 0370](0370-landing-compares-every-ref-of-the-named-place-against-the-baseline-before-it-carries-or-records-and-the-acceptance-hole-goes-to-the-door-design.md) 決定1、2026-11-12、issue #3151)。**

**Status: 決定2 の測り方は ADR 0239 で改められた — 積み残しは後始末の印ではなく、分解ツリーの done の work それぞれを merge される head と内容で比べて測る**

**Status: 決定3 の読む場所は ADR 0242 で改められた — 回答時と merge 時(GitHub が報告した head と比べる)に加え、収束の push 判定と push 後(盤面が最後に push した head と比べる)でも読む。盤面の外の push が内容を落とした head は、キューに残さず推奨 hold の merge question に倒す**

2026-10-10 の grilling(issue #1625、発端は #1392 / ADR 0217)で決定。無人 merge と人間の merge 回答は、CI を読んでから
head を指定せずに merge していた。そのため、CI を読んでいない head が merge されうる窓が2つあった。CI を読んでから
merge するまでに head が動く窓と、修理(付帯子)が done になってから、その内容が後始末の merge back と再発火の push を
経て PR に載るまでの窓である。後者では head が動かないので、head を固定しても塞がらない。経路と時系列は #1625 に置く。

## 決定

1. **merge は CI を読んだ head に固定する。** 無人 merge と人間の merge 回答の両方で、CI と同じ読み取りで head を読み、
   その head と一致するときだけ GitHub に merge させる。無人 merge の失敗の後の読み直し(ADR 0229 決定2)も head を
   返す。読み直した head が CI を読んだ head と違えば、失敗は ADR 0229 決定3 の「開いたまま失敗」に落とさず、キューに
   残す — head が動いたことは次の tick で新しい head の CI を読む理由であって、人間に問うことではない。失敗の文面で
   見分けないのは、gh のメッセージは盤面の契約ではないからである。
2. **積み残しのある PR は merge しない。** 付帯子の決着と、その内容が PR に載ったことを区別する(CONTEXT.md「積み
   残し」)。積み残しは2区間を覆う — 分解ツリーに後始末が未了のタスクがある(merge back 前)、またはタスクブランチが
   盤面の push した先に無い内容を持つ(push 前。ADR 0105 の内容の述語で測り、盤面の外の push で先へ進んだ側を
   積み残しと読まない向きに比べる)。
3. **積み残しは回答時と merge 時に読み、門には混ぜない。** 無人 merge はキューに残り、人間の merge 回答は拒まれて
   question は開いたまま残る。登録時の着地は積み残しを運ぶ側なので、門(登録時・回答時・merge 時の3時点で読む決着の
   述語)に入れれば永久に運べない。後始末中の付帯子だけを門に入れる案も、門の定義を「決着」から変えるので取らない。
4. **盤面の外で push された head の猶予の起点は、盤面がその head を初めて読んだ時点である。** 盤面は自分が push した
   head を記録に刻み、記録に無い head を読んだら観測として刻む。起点は ADR 0227 決定2(この grilling でその場で
   改訂)に置く。起点を無人 merge キューの行に持たないのは ADR 0227 と同じ理由 — `escalate` の PR には行が無い。

## Considered options

- **head を固定するだけ** — done から push までの窓では head が動かないので、古い head の緑をその head に固定して
  merge できてしまう。
- **区別せず、続く着地が merge 済みを検出するのに任せる** — tick の merge が着地の merge 済み検査と push の間に入ると、
  修理は保護ブランチに届かず question も立たない(ADR 0105 決定3 の穴)。
- **盤面の外の push は起点が無いので猶予を過ぎたとみなす(ADR 0227 の旧決定2)** — 人間が push した直後の head が、
  check の報告前に merge されうる。

## 帰結

- 後始末を終えた後、push の前に盤面が落ちると、積み残しは自動では運ばれず、merge されないまま残る(fail-closed)。
  運ぶ再発火は #1766 が決める。
