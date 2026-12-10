# 祖先の cancel は完了時レビューを倒して RCA だけ残し、捨てられた成果の下に work は生えず、cancel の面は捨てる done の work を見せる

**Status 追記: 親を塞ぐ子は親の生死に従う(決定3)の例外が1つ —— ブランチ外の作業の取り置きの question は、親の cancel を生き延びて `acknowledge` だけになり残る。走らず成果を持たないので、完了時レビューが倒れる線と死んだ系譜の族(#2163)は変わらない([ADR 0481](0481-work-beyond-the-task-branch-is-named-at-the-gates-and-never-folded-silently-at-release.md) 決定5、2026-12-10、issue #3259)。**

**Status 追記: 2026-11-24 の Status 追記(cancel の扉が registry の提案に承認を問う)は対象を失う —— registry の提案は無くなった([ADR 0410](0410-an-agents-default-tier-is-held-by-the-board-and-lowering-or-renaming-a-tier-writes-nothing-to-the-registry.md) 決定4、2026-11-24、issue #3758)。**

**Status 追記: 決定1 の「成果が捨てられた」は今どおり `parent_id` で読み、分解元(別の workspace に置かれた根を分解した task)を越えない —— 分解元が cancel されても、done の根の完了時レビューは倒れず、根は自分の保護ブランチへ着地する。計画の work が分解元の未決着の根は、成果ではなく計画が死んだことを理由に、分解元の cancel で一緒に倒れる。付帯子とその子孫(RCA と同じく宛先が親の生死に依らない)が分解元の根は倒れない([ADR 0384](0384-a-child-shares-its-parents-workspace-and-work-in-another-workspace-becomes-a-root-whose-origin-delegates-only-when-it-is-plan-work.md) 決定4、2026-11-19、issue #1796)。**

**Status 追記: 決定1 の判定は「cancelled の work の祖先を挟む」の1条件でなくなる —— タスクブランチが失われて「死んだ」`done` の work(効いている「ブランチが失われた」event を持ち、「透明」(作成時から動いていない、または内容が着地済み)に当たらないもの)であるか、自分の系譜が数える祖先にそれを持つ task も数える。cancelled の祖先は今どおり `parent_id` で読み、失われた側は系譜で読む。git は読まない線はそのまま。決定2 の床と決定3 の cascade は、祖先の cancel に加えて、Quarantine の選択肢「失われた ref を諦めて基準へ戻す」の受理でも同じ対象(完了時レビュー・人間登録の review 子・work の修理子を倒し、RCA と `memory_repair`・`routing_repair` は残す —— 追記、ADR 0279 決定4)に当たる([ADR 0375](0375-giving-up-lost-refs-also-settles-the-tasks-whose-branch-was-lost-a-task-whose-git-artifact-is-really-gone-counts-as-discarded-and-its-root-stops-landing.md) 決定4、[ADR 0380](0380-a-lost-task-branch-is-read-through-the-lineage-as-transparent-or-dead-the-board-fetches-the-lost-sha-from-origin-before-counting-and-the-cancel-term-stays-on-the-tree.md) 決定1・2・6、2026-11-15、issue #3178)。**

**Status 追記: 決定4 の括弧「(agent が実行したもの)」は「ブランチに成果を持つもの」に替わる —— agent が実行した done の work に加えて、タスクブランチ(`task_branch_created`)を持つ人間担当の done の work も見せる([ADR 0374](0374-a-human-assigned-work-has-a-task-branch-its-completion-door-takes-the-workbench-tip-in-and-fires-the-merge-back-and-a-human-root-always-lands-through-a-merge-question.md) 決定17、2026-11-15、issue #3178)。**

**Status 追記: 決定3 の cascade の前に、扉(直接 cancel と failure の abandon)は範囲の registry の提案に承認の commit を問い、registry に載ったものは倒さず適用済みとして閉じる。問えなければ cancel を断る([ADR 0401](0401-a-death-between-an-outside-write-and-its-record-needs-only-the-post-crash-minimum-fail-closed-no-wrong-record-and-a-named-exit.md) 追記、2026-11-24、issue #3635)。**

2026-10-17 の grilling(issue #2152)で決定。ADR 0268 決定4 で cancel の cascade が review の付帯子を残すようになり、
abandon / 直接 cancel された祖先の下の **done の子に付いた完了時レビュー** も残る。実測(#2152 のコメント)で、残った review は
pickup され、`decompose` で修理 work を立て、修理は pickup されて完了し、その成果は **cancelled の根のブランチへ merge back
されて PR も question も立たず、誰にも知らされない**。done の子の成果が祖先の cancel で捨てられること自体は ADR 0239 決定1
「abandon で捨てられた判断の内側に残った内容は、運ぶ相手がいない」の決定済みの線で、ADR 0268 が足したのは、捨てた成果の上で review と
修理の worker が走ることだった。issue が high の根拠にした「修理が着地の根になる」は起きない。

## 決定

1. **成果が捨てられたことの判定は「task と root の間に cancelled の work の祖先を挟む」。** ADR 0239 決定1 と同じ線で、git は読まない。
   ADR 0268 決定3 の「task 自身が cancelled」をこれに広げる —— done の子の成果は完了時の merge back で祖先のブランチに載っており、
   祖先が cancelled ならその帰り先は確実に死んでいる。帰り先の生死を系譜(閉じた根・revert)で判定する一般形は root issue へ(帰結)。
2. **捨てられた成果の下に work は生えない。** 床は domain —— `registerTask` が、決定1 に当たる task を親にする work の登録を扉を問わず
   拒む(ADR 0268 決定5 と同じ形。人間の登録・人間 decompose も含む)。worker 面はそこで走る review から `decompose` / `redecompose`
   を伏せ(ADR 0122 決定2 の差し替え)、「成果は祖先の cancel で捨てられている、修理は立たない、findings だけ書け」の1行を注入する ——
   伏せるだけでは reviewer の guidance「findings become repair tasks」が宙に浮く。異議の commit は修理を飛ばし、帰責と RCA は立てる
   (決定3 の cancelled の扱いと同じ)。
3. **cancel の cascade は、cancel が祖先に届いた done の work に付いた完了時レビューと人間登録の review 子を倒し、RCA review だけを
   残す。** ADR 0268 決定4 の線「review は成果を持たないので親の生死で仕事が変わらない」は RCA には成り立つが完了時レビューには成り立たない
   —— 宛先(修理・配分評価)が両方とも親の計画と一緒に死ぬ。捨てた基準への適合度を配分評価の注釈にすればノイズになり、修理は着地しない。
   線は **仕事の宛先が親の生死に依らない付帯子だけ残る** に引き直す: RCA の宛先は帰責(ADR 0115)で、異議は人間が「この判断は誤り」と名指し
   した行為だから、成果が消えても判断の誤りは消えない。ADR 0198 決定3 が完了時レビューを守った理由「抜けば root がレビュー無しで着地する」
   は、着地しない root には当たらない。兄弟の abandon(親は生きて再計画)では done の兄弟は範囲に入らず、その review は残る ——
   成果は親と一緒に着地するので正しい。
4. **cancel の面は、捨てられる done の work(agent が実行したもの)の件数と題を見せる。** 直接 cancel の確認と failure question の表示が
   表示時に同じ読み口で読む(question の本文に焼き込まない —— 答えるまでに done の子は増える)。gate にはしない: cancel は人間の判断で、
   盤面は材料を見せるだけ(ADR 0198 の「判断の主」)。使用量・所要時間は添えない。
5. **管理MCP の `cancel_task` は通したうえで、ack に同じ欄を載せ、`get_task` / `list_board` にも出す**(ADR 0082 決定1 の形)。
   確認を agent に肩代わりさせる引数は作らない。ADR 0088 が確認を WebUI に閉じた理由(worker の素材に仕込まれた指示が権限拡大に着地する)は
   cancel には当たらない —— cancel は権限を広げず、その危険は今日の `cancel_task` にも同じだけある。

## 退けた形

- **完了時レビューを残し、修理だけ止める** —— review の token は回収できず、配分評価には捨てた基準への適合度が入る。
- **RCA も倒す** —— ADR 0198 決定3「規則が要求する入力」を cancel 経由で越え、人間が異議で頼んだ学びを捨てる。
- **修理を立てて pickup が飛ばす** —— ADR 0268 が退けた形。cancelled の根には reopen の道が無い。
- **捨てる done の work があれば拒んで WebUI へ案内する(ADR 0088 の形)** —— 対話中の人間が最も使う「分解ツリーを捨てる」操作だけが
  MCP で詰まる。
- **判定を lineage の帰り先で行う** —— 閉じた根(#2121)・revert(#2120)も捕まえられるが登録時に git を読む。root issue の問いに置く。

## 帰結

- ADR 0268 決定3 の述語と決定4 の線はこの ADR が改める(0268 / 0048 / 0198 に追記)。
- cancelled の祖先の下で残る review は RCA だけになるので、#2151(残った review が親のブランチの片づけ後に spawn できるか)は RCA に限る。
- 「帰り先が死んだ系譜の上で付帯子が立ち・走る」の族(#2120 / #2121 / #1855)は root issue に寄せ、述語の一般形はそこで決める。

## 追記(2026-10-17 の grilling、issue #2150 / ADR 0272)

決定1 の述語が止めるのは判断の行への work の修理子で、記憶の書き込みの行への修理子(`memory_repair`、第4の task type)は祖先の cancel を
問わず立つ —— 成果の帰り先が記憶の店で、祖先のブランチと一緒には死なないため。決定2 の床は work を拒むので、記憶の修理子はそのまま通り、
異議の commit は捨てられた成果の task でも記憶の行には修理子を立てる。決定3 の線「仕事の宛先が親の生死に依らない付帯子だけ残る」は RCA と記憶の
修理子の両方に当たる。

## 追記2(2026-10-22 の grilling、issue #2505 / ADR 0301)

決定2 の床と決定3 の cascade は同じ問いに別々に答えていた: 床は祖先をたどって RCA の下も「捨てられた」と判定し、cascade は生き延びる
RCA で止まってその下を丸ごと残した —— cancel の前に RCA が分解で立てた work は倒れずに pickup され、その下の承認 question は approve で
床に当たる(#2177)。決定1 の判定は ADR 0301 決定1 の帰り先の述語の (b) になり、床・cascade・cancel の面(決定4)は同じ表(宛先がブランチに
依存する task —— 同 決定2)を読む。決定3 の線は1段ずつ引かれ、生き延びた RCA の下の work は倒れる。決定2 の注入の1行は外れ、そこで
走る RCA は Authority 節も Roster 節も持たない(同 決定5)。床は別 workspace への分解子(registry の編集の提案)も拒んでいたが、これは検討されていなかった
(#2510)。
