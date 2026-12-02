# 完了した作業単位は後続に何を渡すべきか — 引き継ぎ記録の一次資料調査(2026-12-02 時点)

tree context(task 完了時に worker が一度だけ書き、同じ task tree の読み手が読む不変の記録)の既定欄を決めるための調査。
**事実と候補の一覧**であり、決定はしない。今の5欄(2026-07 に場当たりで決めた)は、成果物の場所、判断ログの要点への参照、
試して捨てた道とその理由、再開に要る文脈(前提・見つけた制約)、task にするほどでない既知の問題。

読み方の注記:
- **生テキストで読んだ一次資料**(引用符付きの文はここからの逐語): NEJM 2014 の abstract(Europe PMC REST API)、Joint Commission
  Sentinel Event Alert 58 の PDF(pdftotext)、Starmer 2012 Pediatrics の PDF(pdftotext)、Leonard 2004 の abstract(Europe PMC)、
  FAA JO 7110.65BB Appendix A(curl)、Claude prompting best practices の該当節、Claude Code docs の glossary / context-window /
  agent-loop(curl で .md)。
- **WebFetch の要約器を通して読んだもの**(要約器が逐語として返した句だけ引用符で示し、それ以外は言い換え): Anthropic engineering の4本、
  Google SRE book / workbook、Nygard、Google eng-practices、Malte Ubl、GitHub docs、OpenAI Agents SDK、LangChain、A2A、
  Magentic-One、Cognition、Claude Code sub-agents、ADK state、agents.md。
- **効果を測った研究は I-PASS だけ**。他は「実践の記述」か「プロトコル仕様」で、欄の効果を示す数値は無い。

## 問い

完了した作業単位が後続(修理子、統合する親、後の兄弟、成果物と証拠から採点する LLM、exemplar を抜く記憶系)に何を渡すべきか。
読み手は git の履歴と diff、盤面の判断ログ、task の title / purpose / 完了基準を読めるので、そこから再構成できるものは冗長。
1行の outcome 記録と PR 本文(人間の reviewer 向け)は別にある。次の作業は task になり、tree context には書かない。

## 出典ごと

### 1. 臨床の引き継ぎ

**I-PASS**(Starmer et al., *Pediatrics* 2012;129:201, doi:10.1542/peds.2011-2966 / Starmer et al., *NEJM* 2014,
doi:10.1056/NEJMsa1405556)

| 欄 | 防ぐ失敗(欄の名前からの筆者の読み。下位定義は未確認) |
|---|---|
| Illness severity | 受け手が危うさの度合いを知らずに優先度を誤る |
| Patient summary | 経過と現在の評価を受け手が再構成できない |
| Action list | 誰がいつ何をするかが落ちる |
| Situation awareness and contingency planning | 想定される悪化に受け手が備えていない |
| Synthesis by receiver | 送り手の意図と受け手の理解のずれが残る |

- 欄の名前は Pediatrics 2012 の本文(Fig 1 の直前)から直接確認した。由来について本文は、pilot study の faculty observer が
  研修医の引き継ぎで「most commonly absent」と記録した要素(「illness severity assessment, contingency planning, and read-back by
  the receiving resident」)に焦点を当てた、と書く。**各欄の下位定義**(stable / watcher / unstable の3値、action list の
  timeline と ownership など)は AHRQ TeamSTEPPS のページ(https://www.ahrq.gov/teamstepps-program/curriculum/communication/tools/ipass.html)に
  あるが、403 で読めず検索 snippet でしか確認していない(末尾の「確かめられなかった主張」を参照)。
- **効果**(NEJM 2014 の abstract、https://europepmc.org/article/MED/25372088): 9病院の前後比較の介入研究で 10,740 入院。
  「the medical-error rate decreased by 23% … (24.5 vs. 18.8 per 100 admissions, P<0.001), and the rate of preventable adverse events
  decreased by 30% (4.7 vs. 3.3 events per 100 admissions, P<0.001)」。nonpreventable adverse events は変化なし(3.0 / 2.8、P=0.79)。
  有意な減少は9施設中6施設。書面の9要素と口頭の5要素の記載率はすべて有意に上がり(P<0.001)、口頭の引き継ぎ時間は変わらなかった
  (2.4 / 2.5 分 / 患者、P=0.55)。**abstract に信頼区間は無い**。
- **効果の帰属には注意が要る。** 介入は束で、abstract によれば「a mnemonic to standardize oral and written handoffs, handoff and
  communication training, a faculty development and observation program, and a sustainability campaign」。欄の構成だけの効果は
  分離されていない。Joint Commission も mnemonic は「only a framework」だと書く(下記)。

**Joint Commission Sentinel Event Alert 58**「Inadequate hand-off communication」(2017-09-12、
https://digitalassets.jointcommission.org/api/public/content/a05e74ef89484e2084b6511189b73a99)

- 失敗の定義: 受け手が「inaccurate, incomplete, not timely, misinterpreted, or otherwise not what is needed」な情報を受け取ると害が生じる。
  寄与因子として「insufficient or misleading information」「lack of standardized procedures」などを挙げる。2016 年の研究を引いて、
  通信の失敗が malpractice claims の 30% に少なくとも一部で関与したと書く(孫引き)。
- 最低限伝える内容: 「Sender contact information」「Illness assessment, including severity」「Patient summary … ongoing assessment,
  and plan of care」「To-do action list」「Contingency plans」、allergy / code status / medication list、「Dated laboratory tests」
  「Dated vital signs」。
- 形について: 「Synthesize information from disparate sources rather than communicating them separately.」
  「Avoid making hand-offs using solely electronic or paper communications.」「Provide ample time and opportunities to ask questions.」
  mnemonic は「only a framework, and it should be supported with other elements, such as training and cultural change」。
- 「Take opportunities to use successful hand-offs as exemplars.」— 良い引き継ぎを教材にするという、記憶系の exemplar 抽出と同じ発想。

**SBAR**(IHI のページ https://www.ihi.org/resources/tools/sbar-tool-situation-background-assessment-recommendation / Leonard, Graham,
Bonacum, *Qual Saf Health Care* 2004, doi:10.1136/qhc.13.suppl_1.i85)

| 欄 | 目的 |
|---|---|
| Situation | 何が問題かを短く |
| Background | 状況に関係する短い背景 |
| Assessment | 送り手の分析と見立て |
| Recommendation | 求める行動 |

- 事実(S, B)と送り手の解釈(A)を分ける点が tidepool に効く。Leonard 2004 の abstract は、航空のような高信頼性領域で
  「adoption of standardised tools and behaviours is a very effective strategy」と書くが、SBAR の効果の数値は無い。
- SBAR が原子力潜水艦の引き継ぎに由来する話と、1病院で有害事象が「from 90 to 40 per 1000 patient」(pdftotext の段組みで単位の続きは取れなかった)に下がった話は、
  Pediatrics 2012 が他の文献を引いたもの(**孫引き**)。IHI のページは潜水艦の由来に触れていない。

### 2. 交代と on-call の引き継ぎ

**FAA Order JO 7110.65BB Appendix A「Standard Operating Practice (SOP) for the Transfer of Position Responsibility」**
(https://www.faa.gov/air_traffic/publications/atpubs/atc_html/appendix_a.html)— 航空管制の席の交代。今回の調査でいちばん構造が近い。

- 問題意識: 「pertinent information is often forgotten or incompletely covered. Major problems occur whenever there is a heavy reliance
  upon memory, unsupported by routines or systematic reminders.」
- **自己ブリーフィング + 差分だけ口頭**: 交代する側はまず Status Information Area(状態の常設表示)を読んで自分で状況をつかむ。
  口頭で伝えるのは「the abnormal status of items not listed on the Status Information Area(s) as well as on any items of special interest
  calling for verbal explanation or additional discussion」に限られる。tidepool の「git・判断ログ・完了基準で再構成できるものは書かない」と
  同じ形をしている。
- **書くのは起きた時点**: 「each item of status information which is or may be an operational factor for the relieving specialist should be
  recorded as soon as it is operationally feasible so that it will not be forgotten or incorrectly recorded.」
- **受け手の責任**: 引き受ける前に「any unresolved questions pertaining to the operation of the position are resolved」。
  ブリーフィングの完全性と正確性は両者が「equal responsibility」で負う。
- **引き渡し後の確認**: 交代された側は残って位置を観察し、「advise the relieving specialist of known omissions, updates, or inaccuracies」。
  責任移転の瞬間は「position responsibility has been assumed」の明示と時刻で決まる。

**Google SRE**

- on-call(workbook、https://sre.google/workbook/on-call/): 交代のたびに handoff email を送り、次の担当は着任時にそれを読む。
  **email の中身の規定は無い**。「No one wants to be paged for the same issue that paged their teammate in the previous shift.」
- incident command の移譲(https://sre.google/sre-book/managing-incidents/): 口頭で明示し(「You're now the incident commander, okay?」)、
  「firm acknowledgment of handoff」を得るまで抜けない。living incident document は「keeping the most important information at the top」。
- Example Incident State Document(https://sre.google/sre-book/incident-document/)の欄: Summary、Status、Command Post(s)、
  Command Hierarchy、Current / Next Incident Commander、Detailed Status、**Exit Criteria**、**TODO list and bugs filed**、Incident timeline。
  例の TODO は3件で、bug 番号付きは1件(「Enable flux capacitor to balance load between clusters (Bug 5554823)」)、残る2件は DONE の本文行。
  Exit Criteria の例は「Within availability (99.99%) and latency (99%ile < 100 ms) SLOs for 30+ minutes」— 完了の判定条件を測れる形で書く。
- postmortem(https://sre.google/sre-book/example-postmortem/、https://sre.google/sre-book/postmortem-culture/)の欄: Summary、
  Impact、Root Causes、Trigger、Resolution、Detection、Action Items、Lessons Learned(**What went well / What went wrong /
  Where we got lucky**)、Timeline、Supporting information。目的は記録と再発防止で、blameless を前提にする。Action Items 表の列は
  Action Item / Type / Owner / Bug で、例の行は bug 番号付き(例「Plug file descriptor leak in search ranking subsystem」— Bug 5554825)と
  「n/a」の行が混在する。Where we got lucky の例は「Server logs had stack traces pointing to file descriptor exhaustion as cause for crash」。

### 3. ソフトウェア開発の慣行

- **ADR**(Michael Nygard「Documenting Architecture Decisions」2011、
  https://www.cognitect.com/blog/2011/11/15/documenting-architecture-decisions): Title、Context、Decision、Status、Consequences。
  Consequences には良い面だけでなく悪い面と中立の面も書く。動機は、後から来た人が理由の分からない決定に出会ったとき
  「blind acceptance」も「blind reversal」もしないで済むようにすること。変更しても書き換えず「superseded」と印を付ける。
- **Design docs at Google**(Malte Ubl 2020、https://www.industrialempathy.com/posts/design-docs-at-google/ — Google 社員による記述で、
  公式文書ではない): Context and scope、**Goals and non-goals**、The actual design、**Alternatives considered**、Cross-cutting concerns。
  Alternatives considered は「shows very explicitly why the selected solution is the best given the project goals」。non-goals は
  目標にもなりえたが意図して外したもの(要約器の言い換え)。
- **CL description**(Google eng-practices、https://google.github.io/eng-practices/review/developer/cl-descriptions.html):
  「a public record of change」。何をなぜ変えたか、「If there are any shortcomings to the approach, they should be mentioned.」、
  bug 番号、benchmark の結果、design doc へのリンク。リンク先が読めなくなっても分かる程度の文脈を書く。
- **PR template**(GitHub docs、
  https://docs.github.com/en/communities/using-templates-to-encourage-useful-issues-and-pull-requests/creating-a-pull-request-template-for-your-repository):
  関連 issue への参照、変更の説明、reviewer への mention を勧める。
- **対比**: CL / PR 本文の読み手は reviewer と、後で履歴を検索する開発者。何をなぜ変えたかは PR 本文と git に入る。
  tree context に残るのは、diff に現れないもの(試して捨てた道、検証していないこと)と、次の作業者向けのもの。
  shortcomings は両方に出うるので、どちらに書くかの線引きが要る(下の所見 5)。

### 4. エージェント固有の実践(人間側と同じ重さで扱う)

**Anthropic「Effective harnesses for long-running agents」**(https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents)

- 次の session のために残すもの:
  - `claude-progress.txt`: 「a log of what agents have done」
  - `init.sh`: アプリの起動方法
  - 説明的なメッセージを付けた git commit
  - feature list(JSON): 欄は `category / description / steps / passes`。後の agent が変えてよいのは `passes` だけ。
- 次の session が最初にすること: `pwd` を実行し、git log と progress file を読み、feature list から次を選ぶ。新しい作業の前に
  基本の end-to-end テストを走らせ、前の session が残した壊れを見つける。
- 防ぐ失敗:
  - 早すぎる完了宣言
  - 部分的な進捗を見て全体の完了と誤認する
  - 壊れた状態や記録されない進捗
  - 検証せずに passes を付ける(「Only mark features as 'passing' after careful testing」)
- Claude はテストせずに完了扱いにしがちで、unit test や curl では不十分だった。ブラウザ自動化で「as a human user would」テストさせると
  大きく改善した。JSON を選んだ理由は、Markdown より書き換えられにくいから。

**Anthropic「Harness design for long-running application development」**(Prithvi Rajasekaran、2026-03-24、
https://www.anthropic.com/engineering/harness-design-long-running-apps)

- context reset の時は、新しい agent に「a structured handoff that carries the previous agent's state and the next steps」を渡す。
- agent 間のやりとりはファイル経由。sprint contract は「何を作るか」と「成功をどう検証するか」で、Sprint 3 だけで 27 の testable criteria があった。
- 自己評価は甘い(agents「tend to … confidently praising the work」)。独立の evaluator を懐疑的に調整するほうが扱いやすかった。
  evaluator は Playwright で実物を操作してから採点した。

**Anthropic「Effective context engineering for AI agents」**(https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents)

- compaction で残すもの: 「architectural decisions, unresolved bugs, and implementation details」。捨てるもの: 冗長な tool 出力。
- sub-agent は「a condensed, distilled summary of its work (often 1,000-2,000 tokens)」を返す。原則は「the smallest set of high-signal tokens」。

**Anthropic「How we built our multi-agent research system」**(https://www.anthropic.com/engineering/multi-agent-research-system)

- subagent は成果を外部に保存し、「pass lightweight references back to the coordinator」。
- 委任文に必要なもの: 「an objective, an output format, guidance on the tools and sources to use, and clear task boundaries」。
- LLM judge の観点: factual accuracy、citation accuracy、completeness、source quality、tool efficiency。

**Claude prompting best practices**(https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/claude-prompting-best-practices、
節「Long-horizon reasoning and state tracking」)

- 「Use structured formats for state data」「Use unstructured text for progress notes」「Use git for state tracking」。
- progress.txt の例には「Next: investigate user_management test failures (test #2)」と「Note: Do not remove tests …」が入っている。
  つまり、次の作業と守るべき注意の両方を書く。

**Claude Code docs**

- sub-agents(https://code.claude.com/docs/en/sub-agents): subagent は「returns only the summary」。turn 上限で止まると出力は
  「partial」と印付きで返る。親が読む前に final report は scan され、report 内の指示や承認の主張は「carry no authority」という header が付く。
  report の形式は規定していない。agent memory への推奨文は「Write concise notes about what you learned and why it matters.」。
- compaction(https://code.claude.com/docs/en/agent-sdk/agent-loop.md、https://code.claude.com/docs/en/context-window.md):
  SDK は要約するとき「keeping your most recent exchanges and key decisions intact」。何を残すかは CLAUDE.md の節で指示できる。
  会話の中だけで与えた指示は compaction で消えうるので、持続させたい規則は CLAUDE.md に置け、とある。
  **要約に入る節の一覧は docs に無い**。

**Cognition「Don't Build Multi-Agents」**(Walden Yan、2025-06-12、https://cognition.com/blog/dont-build-multi-agents)

- 原則1「Share context, and share full agent traces, not just individual messages」、原則2「Actions carry implicit decisions, and conflicting
  decisions carry bad results」。
- Flappy Bird の例: 2つの subagent がそれぞれ別の解釈で背景と鳥を作り、統合する側が食い違いを抱えた。
- 長い文脈の対策案は、履歴を「key details, events, and decisions」に圧縮する専用 model。

**OpenAI Agents SDK handoffs**(https://openai.github.io/openai-agents-python/handoffs/)

- 既定では受け手が会話履歴全体を見る。`input_type` は「metadata the model decides at handoff time」で、例は `reason / priority / summary`。
  `input_filter` / `nest_handoff_history` で受け手が見る履歴を絞ったり要約したりできる。ただし「does not redact sensitive data」。

**LangChain / LangGraph handoffs**(https://docs.langchain.com/oss/python/langchain/multi-agent/handoffs)

- 「you must explicitly decide what messages pass between agents」。subagent の全履歴を渡すと「The receiving agent may become confused by
  irrelevant internal reasoning」。勧めているのは、全履歴でなく要約を ToolMessage に入れること。

**A2A protocol**(https://a2a-protocol.org/latest/specification/)

- Task は `id / contextId / status / artifacts / history / metadata` を持つ。Artifact は `artifactId / name / description / parts / metadata`。
- 「Messages SHOULD NOT be used to deliver task outputs. Results SHOULD BE returned using Artifacts associated with a Task.」
- terminal state の task は新しい message を受け付けない。artifact が不変かどうかは、読んだ範囲には書かれていない。

**Magentic-One**(arXiv 2411.04468、https://arxiv.org/html/2411.04468)

- Task Ledger は事実を4つに分ける: 「given or verified facts」、調べる事実、導出する事実、educated guesses。これに plan が付く。
- Progress Ledger の問い: 依頼は満たされたか、ループしていないか、前進しているか、次は誰か、何を指示するか。
- 停滞したときの reflection: 何がまずかったか、何を新しく知ったか、何を変えるかを考えてから Task Ledger を更新する。

**OpenAI Codex**(「Long-running work」https://learn.chatgpt.com/codex/long-running-work): 完了の引き継ぎ記録の形は書かれていない。
goal の文が「both the first prompt and the completion criteria for the task」になり、「Add tests, measurements, or review criteria that prove
the work is complete.」と勧める。途中で「status recap」を求められる。検証の証拠を完了条件に組み込む向き。

**Google ADK**(https://adk.dev/sessions/state/): `output_key` は agent の最終応答テキストを session state に保存する。state の
スコープは prefix で決まる(なし / `user:` / `app:` / `temp:`)。何を渡すべきかの規定は無い。

**AGENTS.md**(https://agents.md/): agent 向けの README。中身は build / test コマンド、code style、testing、security など。
repo 全体で長く効く指示の置き場で、task ごとの引き継ぎは扱わない。

## 統合表

由来: **人** = 人間の実践、**AI** = エージェントの実践、**両** = 両方。
読み手: 修 = 修理子、親 = 統合する親、兄 = 後の兄弟、採 = LLM 採点者、記 = 記憶系。

| 欄(概念) | 防ぐ失敗 | 出典 | 由来 | 効く読み手 | 冗長か / 必要か |
|---|---|---|---|---|---|
| 成果物の場所(参照) | 受け手が成果を探し間違える、受け渡しで内容が劣化する | A2A Artifact、multi-agent research「lightweight references」、SEA 58 の sender contact | 両 | 親・採・修 | **場合による。** 自分の branch / PR の diff は git で分かる。repo 外、他の task の branch、生成物の置き場は分からない |
| 判断とその理由 | 理由の分からない決定を盲目的に維持・反転する | ADR(Nygard)、design doc、Cognition 原則2、context engineering の「architectural decisions」 | 両 | 修・兄・親 | **判断ログにある分は冗長。** 参照で足りる。判断ログに載らない暗黙の決定(慣例・命名・解釈)は必要 |
| 試して捨てた道 | 同じ袋小路の繰り返し、却下した案の再提案 | design doc「Alternatives considered」、postmortem「What went wrong」、Magentic-One の reflection | 両 | 修・兄・記 | **必要。** commit されなかった試行は git に残らない |
| 現状の要約・経過 | 受け手が経過を再構成できない | I-PASS P、SBAR S/B、SRE Summary / Detailed Status、progress.txt | 両 | 親 | **大部分は冗長。** git log・判断ログ・outcome 記録で再構成できる |
| 危うさの度合い・確信度 | 受け手が優先度や警戒度を誤る | I-PASS I(severity)、SBAR A、Magentic-One の verified か guess か | 両 | 採・親・修 | **必要。** git も判断ログも確信度を示さない |
| 検証の証拠(何をどう確かめ、何を確かめていないか) | 検証なしの完了宣言、自己評価の甘さ | Anthropic harness 2本(passes、sprint contract の検証方法、evaluator)、Codex の「prove the work is complete」、SEA 58 の「Dated」、SRE Exit Criteria、LLM judge の citation accuracy | 両 | 採・修・親 | **必要。** CI 結果は git / PR 側にあるが、手で確かめたことと確かめていない範囲は無い |
| 前提・未検証の仮定 | 仮定が事実として伝わる | Magentic-One の 4分類、SBAR の S/B と A の分離 | 両 | 修・兄・採 | **必要** |
| 見つけた制約 | 後続が同じ壁に当たる | Claude Code の「persistent rules belong in CLAUDE.md」、agent memory の「project constraints」 | AI | 兄・修 | **task tree に閉じる制約なら必要。** repo 全体に効く制約は AGENTS.md / CLAUDE.md / ADR へ |
| 想定外の時の備え(contingency) | 悪化に受け手が備えていない | I-PASS S、SEA 58 の Contingency plans(エージェント側の出典には見当たらなかった) | 人 | 修・親 | **弱く必要。** 書くと「次の作業」の文に寄りやすい |
| 次の作業(action list / Next) | 誰がいつ何をするかが落ちる | I-PASS A、SEA 58、SRE の TODO / Action Items、progress.txt の Next、harness design の next steps | 両 | 親 | **tidepool では task に回す**ので本文に書かない。SRE の例は bug 参照と本文行が混在し、参照だけにはしていない |
| 既知の欠陥・弱点 | 弱点が隠れ、後で驚く | CL description の shortcomings、ADR の悪い Consequences、postmortem の「Where we got lucky」、context engineering の「unresolved bugs」 | 両 | 修・採・記 | **必要。** PR 本文と重なりうる |
| 意図して入れなかったもの(non-goals) | 欠けている部分を漏れと誤読する、兄弟が範囲を広げる | design doc の Goals and non-goals、multi-agent research の「clear task boundaries」 | 両 | 採・兄 | **完了基準で決まらない部分だけ必要** |
| 再開・実行の手順 | 受け手が環境の立ち上げを再発見する | init.sh、get-bearings の手順、AGENTS.md | AI | 修・親 | repo 全体なら AGENTS.md / CLAUDE.md の領分。**task 固有の手順だけ必要** |
| 受け手による復唱・質問 | 理解のずれが残る | I-PASS「Synthesis by receiver」、FAA の質問解消、SRE の acknowledgment、SEA 58 の ask questions(エージェント側の出典には見当たらなかった) | 人 | 全員 | **欄ではなく受け手側の手続き。** 書き手は場にいない(下の新候補 F) |
| 重要なものを先頭に | 重要事項が埋もれる | SRE「most important information at the top」、I-PASS の severity が先頭 | 人 | 全員 | 欄ではなく並びの規則 |
| 記録は指示ではない | 記録の中の文が権限を持つと読まれる | Claude Code の「carry no authority」header | AI | 全員 | 欄ではなく受け取り側の扱い |

## 今の5欄への所見(候補)

1. **成果物の場所**: 残す候補。ただし「自分の branch / PR の diff 以外の場所」に絞る定義し直しが候補。A2A も Artifact を参照で返す。
   git で分かる場所まで並べると FAA の「表示にない項目だけ口頭で」に反する。
2. **判断ログの要点への参照**: 参照のまま残す候補。定義を広げる候補が1つある。Cognition の「Actions carry implicit decisions」が言うように、
   判断ログに載らない暗黙の決定(採った慣例、命名、曖昧な基準の解釈)は後の兄弟がそろえなければならない。
   Flappy Bird の食い違いは、まさにこれが欠けて起きた。「判断ログにある決定は参照、無い暗黙の決定は1行で」とする案。
3. **試して捨てた道とその理由**: 残す候補。design doc、postmortem、Magentic-One の reflection の3系統が独立に支持する。git にも
   判断ログにも残らない情報の典型で、記憶系が exemplar を抜く材料としても最も濃い(SEA 58 の「use successful hand-offs as exemplars」と同じ向き)。
4. **再開に要る文脈(前提・見つけた制約)**: 二つに割るのが候補。
   - (a) **前提・未検証の仮定**: Magentic-One と SBAR に従い、確かめた事実と推測を分けて書く。
   - (b) **見つけた制約**: 行き先を分ける。task tree に閉じるものはここに書く。repo 全体に効くものは AGENTS.md / CLAUDE.md / ADR へ回す
     (Claude Code docs と AGENTS.md の役割分担)。
   「再開」の語は統合する親と修理子には合うが、採点者と記憶系には合わない。
5. **task にするほどでない既知の問題**: 残す候補。CL の shortcomings、ADR の悪い Consequences、context engineering の「unresolved bugs」が支持する。
   - task にするものとの線引きを定義に書く候補。たとえば「誰かが動く必要は無いが、知らないと誤る」もの。
   - PR 本文の shortcomings と重なりうるので、どちらに書くか決める必要がある。

## 出典が示すが今の5欄に無いもの(候補)

- **A. 検証の証拠と未検証の範囲**(最も支持が厚い): 何を、どのコマンドや手順で、どの commit に対して確かめ、結果はどうだったか。
  確かめていない範囲も書く。Anthropic の2本はどちらも自己検証の甘さを主要な失敗に挙げ、SEA 58 は検査値に日付を求める。
  採点者は「成果物と証拠から」判定するので、証拠の所在がいちばん効く読み手。自己申告は甘いので(harness design)、主張ではなく
  再現できる手順や参照として書く形が候補。outcome 記録の1行との分担は要検討。
- **B. 確信度・危うさの一語**: I-PASS の severity にならい、成果物の危うさを先頭で示す(例: 安定 / 要注意 / 不安定)。
  採点者と親が優先度を決めやすくなる。A と合わせて1欄にする案もある。
- **C. 意図して入れなかったもの(non-goals)**: 完了基準が曖昧で、worker が範囲を絞ったときだけ書く。
  採点者が漏れと読むのを防ぎ、兄弟が範囲を広げるのを防ぐ。
- **D. 暗黙の決定と採った慣例**: 所見 2 の拡張として、判断ログに入らない決定を書く。独立欄にする案もある。
- **E. task 固有の再開・実行手順**: init.sh 相当。repo 全体の手順は AGENTS.md の領分なので、この task tree でだけ要る手順に限る。
- **F. 受け手による復唱(synthesis / read-back)は欄にしない候補**:
  - 人間側の出典(I-PASS、FAA、SRE、SEA 58)はすべて書き手がその場にいて質問に答えられることを前提にしている。
    SEA 58 は書面だけの引き継ぎを避けよとすら書く。
  - tree context の書き手は完了後に居ない。だから復唱は記録の欄にできない。
  - 補う方向は2つ。記録の側では、受け手の典型的な問いに先回りして答える欄(A・B・4a)を厚くする。受け手の側では、
    「読んだ後、作業前に自分の理解を1行で復唱し、記録と合わない点を見つけたら止まる」という手続きを置く。
  - FAA の「引き渡し後に、交代された側が omissions を指摘する」に当たる仕組みは、tidepool では採点者や review が担いうる。
    ただし既存の機構と対応づけられるかは確かめていない。
- **G. 並びの規則**: 最重要を先頭に置く(SRE、I-PASS)。欄ではなく既定 template の並びとして。
- **H. 書く時点(手続きの候補)**: FAA は状態を「recorded as soon as it is operationally feasible」と求める。tree context は完了時に一度だけ
  書くので、捨てた道や仮定は完了時の再構成では落ちやすい。作業中にメモを溜め、完了時にそこから tree context を組む手続きが候補。
- **書かないもの(どの出典にもあるが tidepool では除く)**: action list / Next / TODO は tidepool では task に回る。ほぼ全出典に
  ある欄。ここで区別が要るのは、**向き付け**(どう立ち上げ、どう確かめるか =
  E と A)と**やること**(= task)。前者は記録に残し、後者は残さない。

## 確かめられなかった主張

- I-PASS の各欄の下位定義(stable / watcher / unstable の3値、action list の timeline と ownership、patient summary の下位項目):
  AHRQ ページが 403 で、検索 snippet でしか見ていない。Pediatrics 2012 の Fig 1 は図で、pdftotext では取れなかった。NEJM 本文も 403。
- I-PASS の効果の信頼区間: abstract には無く、本文は読めていない。
- SBAR の潜水艦由来と、1病院での 90→40 / 1000 patient days: Pediatrics 2012 による孫引きのみ。原典は未確認。
- SEA 58 の「30% of all malpractice claims」: SEA 58 が引く 2016 年の研究の原典は未確認。
- Google SRE workbook の handoff email の中身: workbook には規定が無い。
- A2A で terminal state の task の artifact が不変かどうか: 読んだ範囲(仕様の約 3/4)には書かれていない。
- Claude Code の compaction 要約に入る節の一覧: docs に無い。固定版 binary の要約 prompt は読んでいない。
- OpenAI Codex の docs が agent の最終報告や引き継ぎの形を定めているか: 「Long-running work」のページには無かった。他のページ(Working with agents など)は読んでいない。
- Google ADK の sub-agent 委任で受け手が見る履歴: docs の再編中で、state のページしか読めていない。
- 欄の構成そのものの効果: どの出典も測っていない。I-PASS の効果は介入の束に対するもの。
