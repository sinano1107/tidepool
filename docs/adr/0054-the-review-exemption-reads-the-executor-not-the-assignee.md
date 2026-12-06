# レビューの免除が問うのは Assignee ではなく Executor である

**Status 追記: 実行の事実の「最新の `task_completed`」は「最新の `completion_reported`」(完了を出した記録)に置き換わる —— `task_completed` は task が完了した状態の移り変わりだけを持ち、出した主体を持たない。無ければ pickup の順は変わらない([ADR 0466](0466-reporting-a-completion-and-the-task-completing-are-separate-records-and-the-board-never-reports-one.md) 決定5、2026-12-06、issue #4342)。**

**Status 追記: 担当が空の子の担い手を読むとき(系譜の既定と異議の修理の写し)だけ、人間の work の作業開始(`task_work_started`)も実行の事実に数える —— review の時点の Executor の読み(完了、無ければ pickup)は変えない([ADR 0459](0459-a-child-that-continues-or-repairs-an-artifact-defaults-to-that-artifacts-executor-and-a-copy-that-cannot-take-asks-a-human-instead-of-falling-to-the-default.md) 決定2、2026-12-05、issue #4249)。**

**Status 追記: 「task type が profile を上書きする」は「役が欄ごとに上限を掛ける」に言い直された。`assignable_to: []` との交わりは空なので、この ADR の結果は変わらない([ADR 0450](0450-a-worker-files-and-reads-issues-through-board-github-verbs-and-what-it-may-reach-is-the-intersection-of-its-request-its-authority-ceiling-and-its-roles-ceiling.md) 決定5、2026-11-29、issue #4045)。**

**Status 追記: `task_completed` / `task_picked_up` の `worker_id` は `actor_id` に改名済み**(2026-10-26、issue #2581)。Executor を記録から読む意味は変わらない。

**Status 追記(2026-10-21 の grilling、issue #2369 / ADR 0292):** 「列に値があれば両者は一致する」の前提は、実行済みの task が `todo` に戻った窓で Edit が列を書き換えると崩れていた。ADR 0292 決定1 が pickup 済みの task の assignee / workspace の Edit を拒むことで、この前提は門で保証されるものになった。読みの順序は変わらない。

issue #217 で決定。ADR 0013 の免除 —— レビューの修理子は被レビュータスクの実行者を常に名指してよい
(「that's part of what a review *is*」)—— の実装(`reviewedTaskAssignee`、`src/tasks.ts:1576`)は、
親タスクの `assignee` **列を素で**読んでいた。ADR 0011 により未指定の assignee は「その時の盤面の
既定エージェントへの参照」であって不在ではないため、assignee を空欄で登録したタスクのレビューでは
免除が `undefined` に落ち、**同じ tako が実行した2本のタスクが、人間が assignee 欄に打ったか空欄に
したかだけで decompose の挙動を変える**。

重大度は「免除が効かないと不便」ではない。`attributedAuthority`(`src/mcp.ts:259`)は review タスクに
対して常に `REVIEWER_AUTHORITY_PROFILE` を返し、その `assignable_to` は `[]`(`src/mcp.ts:217`)。
ADR 0013 の設計どおり task type が profile を上書きするため、**review の decompose で assignee を
名指せる道はこの免除ただ1本**であり、registry 側では緩められない。免除が落ちたレビューは指摘の数だけ
人間承認 question を積む。

## 決定

**免除は `assignee` を読まない。event log が持つ歴史的事実を読む。**

被レビュータスクの **executor** は次の順で解決する:

1. そのタスクの `task_completed` を書いた worker
2. 無ければ、そのタスクを**最後に** `task_picked_up` した worker

`assignee` 列に値があるときはその値をそのまま返す(従来どおり)—— 列が埋まっているタスクの
executor は、盤面がその値として走らせた者であり、両者は一致する。event を引くのは**列が NULL の
ときだけ**である。

用語として **Executor(実行者)** を Assignee の隣に立てる(CONTEXT.md)。関数も
`reviewedTaskExecutor` に改名する —— 名前が概念とずれていたことが、この不具合を書きやすくした。

## 根拠

**1. Assignee と Executor は別の概念であり、免除が問うているのは後者である。**
Assignee は**前を向いた**値 —— 「誰が実行することになるか」であり、未指定はその時の盤面のポインタへの
生きた参照(ADR 0011)。Executor は**後ろを向いた**値 —— 「誰が実行したか」であり、event log が持つ
確定値。列が設定されているとき両者が一致するので、同じものに見えていた。免除の文言は "the reviewed
task's own **executor**" であって "assignee" ではない。

**2. 生きたポインタを読むと免除の正当化が壊れる。** 被レビュータスクの実行後に既定エージェント
ポインタを差し替えた盤面では、現在のポインタは当時の実行者ではない。ポインタ読みの免除は、その
タスクに**一度も触れていないエージェント**へ修理を振ることを許してしまう。免除が正当化されるのは
「レビューとは対象を実行した者に直させるものだ」という一点であり、その一点が成り立たない相手に
広げれば、それはもう免除ではなく `assignable_to` の空洞化である。

**3. CONTEXT.md は既にこの語彙を持っていた。** Review の節に「当事者レビューの『self』は歴史的
事実 —— 異議されたログエントリを実際に書いた worker —— であり、ポインタへの参照ではなく確定値」と
ある。これは Executor の定義そのものだが、Review の節に埋まっていて Assignee の隣に立っていなかった。
ADR 0020(当事者レビューに**当時版**の agent 定義を注入する)も同じ筋 —— 盤面は既に「実行の事実は
歴史から引く」を採っている。免除だけがそこから外れていた。

## 全域性

この2段解決は**全域**である —— ただし「どちらも無い」が起こらないからではなく、**「まだ実行者が
存在しない」もこの規則の正当な答え**(`undefined` = 免除は成立しない)だからである。

`reviewedTaskExecutor` が呼ばれるのは、親を持つ review タスクの decompose 時に限られる。親を持つ
review の入口は3つ:

- **完了時レビュー**(`completeTask` の中で登録される、`src/tasks.ts:740`)—— 親は必ず
  `task_completed` を持つ。1段目で解決する。
- **異議由来の RCA review**(`bundleObjections`、`src/triage.ts:195`)—— objection の対象になれる
  log entry は `decision_logged | task_completed` の2種だけ(`src/triage.ts:114`)。`decision_logged` は
  worker session が書くものなので、その親は必ず pickup されている。1段目か2段目で解決する。
- **人間が親を名指して直接登録した review 子**(`src/human-verbs.ts:160`、ADR 0049 が数える4つ目の
  付帯子)—— `type: "review"` は `humanDecomposeTask` を通らないので、**一度も pickup されていない
  親**に付けられる。既定エージェントが quarantine されて親が止まっている間に、健全な Auditor へ
  解決される review 子が先に走る、という到達経路がある。

3つ目で `undefined` になるのは正しい。**誰もそのタスクを実行していないのだから、実行者は存在
しない。** 免除は「レビューとは対象を実行した者に直させるものだ」という一点で正当化されており、
その者が居ないなら免除も無い —— 修理子は通常どおり人間承認 question になる。ルート review
(親なし)が `undefined` になるのと同じ理由である。

## #223 との関係

被レビュータスクは work とは限らない。`log_decision` は task type で絞られておらず
(`src/mcp.ts:448`)、`HUMAN_FACING_KINDS` は `decision_logged` を含む(`src/events.ts:286`)ため、
**review タスクの決定ログにも異議は打て**、RCA review の親が review になりうる。

したがって本 ADR の実装は issue #223 に**部分的に依存する**。

- **1段目(`task_completed`)は汚染されていない。** worker MCP の完了は
  `attributedWorkerId`(`src/mcp.ts:224`)を通り、review type を Auditor へ解決している。
- **2段目(`task_picked_up`)は review 親について汚染されている。** `src/scheduler.ts:179` が
  type-aware でないため、未設定 assignee の review は既定エージェント名で記録される(#223)。

噛むのは「**未完了の review を親に持つ RCA review**」という狭い交差だけだが、#223 を先に直す。
#223 は3件で最も軽く(server boundary テストのみ、ハーネス不要)、順序に無理がない。

**既に書かれてしまった誤った `task_picked_up` は直さない。** event log は append-only であり、
盤面の原則は「自己申告に依らない機械観測」—— 観測した内容が誤っていた事実自体も記録である。
遡及修正は、修正の正しさを誰も機械観測できないという、より悪い性質を持ち込む。

`task_completed.worker_id` が `human` になることもない。人間が完了を書ける経路は2本
(`src/api.ts:1125`、`src/management-mcp.ts:470`)で、どちらも `assignee === 'human'` でなければ
409 で弾く。つまり human 完了のタスクは列に `'human'` が明示されており、event を引く経路に来ない。

## 到達する状態は3つとも実在する

RCA review の親は完了しているとは限らない。CONTEXT.md の Objection(ADR 0049)が
「**走行中タスクへの異議もその完了を塞がない**」と定めているため、review が decompose する時点の
親の状態は **done / todo / cancelled** の3つを踏む。todo と cancelled では `task_completed` が無く、
2段目の `task_picked_up` が引かれる —— これは辺縁ではなく、異議が付くのは判断が怪しいタスクであり、
そういうタスクほど escalate も abandon もする。

## Considered options

- **現在の既定エージェントポインタへ解決する(生きたポインタ読み)** —— SQL 一発で済み、
  `typeAwareDefaultAgentSql` を足すだけで直る。根拠2で却下。
- **最後の `task_picked_up` を第一の出所にする** —— 「実行した」の最も素朴な読み。しかし
  レビューされているのは**成果物**であり、それを完了として提出した者が免除の相手として正しい。
  加えて完了時レビューは `completeTask` の中で生成されるので、レビューの生成と帰属の出所が同じ
  瞬間になる。両者が食い違うのは親が未完了のときだけであり、そこでは 2段目として採る。
- **全 pickup の worker の集合(いずれかなら免除)** —— 一度触って escalate しただけの worker まで
  後発のレビューが修理先に指名できてしまう。免除は「距離のないレビュアーに認める例外」なので
  狭いほうが筋が通る。
- **免除を諦め、被レビュータスクを assignee 明示で登録する運用に倒す** —— 登録の作法で不具合を
  避けるだけで、ADR 0011 が「未指定は不在ではない」と決めた線を実質的に取り消す。

## 波及

`assigneeNeedsApproval`(`src/tasks.ts:1587`)は `list_agents` のロスター表示
(`src/mcp.ts:369` / ADR 0014)とも共有されているため、同じ修正でロスターが executor 本人を
「承認が要る」と誤って印付ける問題も直る。

registry の authority profile `auditor` に置いた `assignable_to: ["tako"]` は、この不具合の回避を
意図したものだったが `REVIEWER_AUTHORITY_PROFILE` に上書きされて**そもそも効いていない**。
修正後は `[]` が正直な値である。

## 追記(2026-10-21 の grilling、issue #2374 / ADR 0295)

決定の「`assignee` 列に値があるときはその値をそのまま返す」は ADR 0295 決定1 で消えた。Executor は review の session の spawn を
時点として event log だけから読む。列は pickup 前は前を向いた札で実行者ではなく、未実行の親の pickup の埋めや Edit で後から動く。
全域性の節の「異議由来の RCA の親は必ず pickup されている」は人間 decompose(人間名義の `decision_logged`)で外れており、盤面が
実行前の親の下に立てる auditor RCA も `undefined`(まだ居ない)が正しい答えになる。
