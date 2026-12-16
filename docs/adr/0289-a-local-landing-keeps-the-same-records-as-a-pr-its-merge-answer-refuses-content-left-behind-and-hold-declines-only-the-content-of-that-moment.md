# ローカル着地も根に記録を持つ —— merge 回答は積み残しで拒み、hold が断るのはその時点の内容である

**Status 追記: 決定2 の「述語は ADR 0239 のまま」は、比べる相手で読み方が分かれた述語を指す —— ローカルのタスクブランチと比べるローカル着地の merge 回答は履歴で、GitHub が報告した head と比べる PR の回答は内容で読む([ADR 0507](0507-arrival-is-read-by-history-between-board-written-values-and-by-content-against-values-written-outside-the-board.md)、2026-12-16、issue #4762)。**

**Status 追記: hold は、question が問うた tip がもう保護ブランチに履歴で含まれていれば断られ、`merge` が名指される(merge の後・記録の前に盤面が落ちた場合)—— 載った内容に断念を刻まない。それ以外の hold を拒まない振る舞いは変わらない([ADR 0401](0401-a-death-between-an-outside-write-and-its-record-needs-only-the-post-crash-minimum-fail-closed-no-wrong-record-and-a-named-exit.md) 決定4、2026-11-22、issue #3515。判定する値は追記(2026-11-24、issue #3647)で今のタスクブランチから問うた tip に改めた)。**

**Status 追記: 決定3 の「hold が断るのはその時点の内容」の時点は、回答の時点から question が問うた時点に改める。記録は abandon promotion・PR の hold と同じ1種類になる。何を止め、いつ効かなくなるかは変わらない([ADR 0394](0394-a-merge-question-carries-what-it-asks-about-an-answer-executes-only-on-that-and-a-hold-or-abandon-declines-that-through-one-record.md) 決定5・6、2026-11-21、issue #3402)。**

**Status 追記: 決定1 の「収束が候補から外す根」は3つから4つになる —— タスクブランチが失われて着地が終わった根(効いている「ブランチが失われた」event を持ち、PR を開いていない)が足される。編集があった根は専用の記録、handoff だけの根は `nothing_to_land` で終わる。決定3 の「head が引けなければ変わったと読み、立て直す」はその根では起きず、恒久の「着地しない」が失われたブランチに限って戻る —— 届く先のブランチが無いので、決定3 が恒久を外した理由が当たらない([ADR 0375](0375-giving-up-lost-refs-also-settles-the-tasks-whose-branch-was-lost-a-task-whose-git-artifact-is-really-gone-counts-as-discarded-and-its-root-stops-landing.md) 決定7、2026-11-15、issue #3178)。**

**Status 追記: 決定2 の「workspace の quarantine 単独では拒まない」は変わらない —— ただし local 着地の merge の回答は、ref を読む同期区間の頭で名前の場所の全 ref を基準と比べ、動いていれば拒む。決定3 の hold の後の立て直しも同じ比較の後の読みから決め、hold の head の記録だけは比べずに書く(head が読めなくても hold を拒まない今の振る舞いを保つ)([ADR 0370](0370-landing-compares-every-ref-of-the-named-place-against-the-baseline-before-it-carries-or-records-and-the-acceptance-hole-goes-to-the-door-design.md) 決定1、2026-11-12、issue #3151)。**

2026-10-21 の grilling(issue #1780、発端は #1769 / ADR 0231 と #1777 / ADR 0239)で決定。purely-local の着地は、merge の
執行・hold・終わりを根に刻まず、local merge question の行が存在することを収束の除外条件にしていた(ADR 0241 帰結)。PR
着地が後から得た記録の規律(ADR 0231 / 0236 / 0242 / 0265)はローカルに写されていない。そのため、ローカル着地の merge
回答は門だけを読み、修理の merge back が conflict して workspace が quarantine に落ちた間に merge と答えると、修理を
欠いたまま保護ブランチへ merge され、解いた修理はタスクブランチに残って question も収束の撃ちも無い。hold の後に届いた
修理も同じく誰にも見えない。4つの interleaving の実測は #1780 に置く。

## 決定

1. **ローカル着地は PR 着地と同じ記録の規律に乗る。** merge の回答は、根の id に執行の記録を回答と同じ transaction で
   刻み(ADR 0265 決定1 の形)、収束はその記録で根を終わらせる。hold の回答は、その時点のタスクブランチの head を根に
   刻む(ADR 0225 決定1 の形)。収束が候補から外すのは、開いている local merge question を持つ根、hold の head から
   内容が変わっていない根、merge の記録がある根の3つで、question の行の存在では外さない(ADR 0241 帰結の線を置き換える)。
2. **ローカル着地の merge 回答も積み残しで拒む。** 述語は ADR 0239 のままで、比べる head は着地の面が merge する
   head —— PR では GitHub が報告した head(ADR 0242 決定1)、ローカル着地ではローカルのタスクブランチ。拒否は
   question を開いたまま残し、運ぶ面を名指しする(ADR 0240 決定5)。workspace の quarantine 単独では拒まない(PR の
   回答と同じ)。この読みは fetch を持たず I/O の await を挟まない —— ADR 0288 決定2 の「ローカル着地の merge は
   同期」は保つ。
3. **hold が断るのはその時点の内容である。** 刻んだ head から内容が変わっていれば(ADR 0105 の述語。head が引けなければ
   変わったと読む)、門が開いてから local merge question を立て直す(推奨は merge —— 届いた内容は求められた修理)。
   もう一度 hold と答えれば head が刻み直される。ADR 0053 決定3 の「恒久の着地しない」は改める。未着地ブランチの一覧
   (ADR 0053 が退けた受け皿)は作らない。

## Considered options

- **merge した根は内容で終わる(`nothing_to_land`)** —— merge した事実と、もともと運ぶものが無かった事実が同じ記録に
  なり、purely-local の根の着地の状態(#2138)が出せない。突きのたびに git で比べる費用も残る。
- **question の行の存在で外し続け、回答にだけ積み残しを足す** —— hold の後に merge back された修理が無言で止まる。
  ADR 0105 決定3 の「修理が無言で消える経路は残さない」に反する。
- **回答で後始末の印を読む** —— ADR 0239 決定2 が退けた、事実が閉じる前に消える代理。
- **着地の形を1つにする(purely-local の着地をやめる)** —— 写し忘れは構造的に消えるが、すべての workspace に remote を
  要求する費用に見合う利点が無い。守りは面によらず根ごとに通ると決めれば足りる。

## 帰結

- hold の後に内容が変わった根は、門が閉じていても着地を待つ完了タスク(ADR 0217 決定4 / ADR 0226)に戻る。
- 着地 question の注釈が積み残しを報せない欠け(#1779)は、ローカル着地の question にも及ぶ。
- purely-local の根の着地の状態(#2138)は、決定1 の記録から導ける。
- 積み残しの拒否文が名指しする運ぶ面に、落ちた後始末の確認 question が無い欠けは PR 側にも今日あり、別 issue に置く。
