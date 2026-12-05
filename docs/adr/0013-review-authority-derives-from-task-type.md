# review の権限はエージェントではなくタスク型に由来する: 強制床はコードに置く

**Status 追記: Executor の例外は、既存の成果物を続ける・直す子の範囲で、担い手(成果物の Executor、まだ実行されていなければ割当)との名前の一致に広がる —— work の親を分解した agent が自分の名前を写す場合も門に掛からない。範囲外の review(RCA など)では今のまま([ADR 0459](0459-a-child-that-continues-or-repairs-an-artifact-defaults-to-that-artifacts-executor-and-a-copy-that-cannot-take-asks-a-human-instead-of-falling-to-the-default.md) 決定4、2026-12-05、issue #4249)。**

**Status 追記: 「タスク型が profile を上書きする」は「役が欄ごとに上限を掛け、効く値は profile との交わり」に言い直す —— 既存の欄の結果が変わらないことは spec の交わりの表で確かめる。散文の `guidance` だけは今どおり役の文に差し替える([ADR 0450](0450-a-worker-files-and-reads-issues-through-board-github-verbs-and-what-it-may-reach-is-the-intersection-of-its-request-its-authority-ceiling-and-its-roles-ceiling.md) 決定5、2026-11-29、issue #4045)。**

**Status 追記: reviewer profile の `allowed_workspaces: []` は欄ごと消える —— 子は workspace を持たず、別の workspace への分解は権限の内外を問わず承認 question を経て根になるので、レビューの出力を人間の承認に通す経路は変わらない ([ADR 0384](0384-a-child-shares-its-parents-workspace-and-work-in-another-workspace-becomes-a-root-whose-origin-delegates-only-when-it-is-plan-work.md) 決定1・3 と帰結、2026-11-20、issue #1796)。**

**Status 追記: 次の追記の「registry clone の origin と同じ repo を origin に持つ workspace」は「宣言 `repo` が同じ repo の workspace」に替わる。子登録の承認は登録時点の同意で、後から保護が付いても遡らない —— registry の中身を守る不変条件は、着地の時点で保護を読み直す merge の門が持つ([ADR 0381](0381-the-registry-floor-is-judged-from-the-declared-repo-the-same-value-the-network-destination-comes-from-never-the-checkouts-origin.md) 決定1・6、2026-11-16、issue #3279)。**

**Status 追記: 「registry 自身は保護 workspace」は置き換わる —— registry clone は workspace にならず、「registry の変更は常に人間 merge」の床は、registry clone の origin と同じ repo を origin に持つ workspace の全部に掛かる。保護は entry の flag と、この origin の比較の和で判定する([ADR 0377](0377-the-registry-clone-is-not-a-workspace-it-is-a-fixed-point-no-workspace-may-overlap-and-the-registry-floor-is-keyed-by-repository-identity.md) 決定1・5・6、2026-11-15、issue #3178)。**

issue #15 layer 2 のグリリングで決定。read-only は「review という行為の性質であって行為者の性質ではない」(CONTEXT.md の Review)— したがって review タスクは、実行エージェントが誰であっても(fix-forward RCA の self review を含め)、エージェント本来の authority profile ではなく**盤面固定の reviewer profile で spawn される**。task 型が profile を上書きする、権限モデルで唯一の場所である。

reviewer profile は registry の YAML ではなく**コード定数**とする。この profile はエージェントへの授権ではなく盤面自身の強制装置(branch discipline・quarantine と同じ側)であり、registry に置けば Condensation ループが自分の強制床への diff を提案できる位置に入る。また `outsideAuthority` は fail-open(allowlist 未記載 = 無制限)なので、床をデータの状態に依存させない。コード定数の `allowed_workspaces: []` により、明示された workspace への子登録はすべて人間への承認 question に変換される(workspace 未指定の修理タスクは親から継承するので変換されない — これがレビューの正規の出力経路)。

対で、registry 自身は**保護 workspace** とする: 保護 workspace を名指しする子登録は登録者の profile に関係なく無条件で承認 question に変換され、そこへの PR は merge ダイヤルに関係なく常に人間が merge する。「authority 変更は常に人間承認」は profile 側の状態(誰に何が許可されているか)から独立した、資源側の不変条件である。

同じコード定数は `assignable_to: []` も持つ — 明示された assignee への子登録も既定ではすべて承認 question に変換される。ただし唯一の例外として、review の分解子(修理タスク)がレビュー対象タスク(review の `parent_id` の先)自身の assignee と同じ宛先を指定する場合だけは、この allowlist に関わらず常時許可される(issue #15 の出力経路の設計判断: 「宛先はレビュー対象の実行者 — この割当だけ assignable_to に依らず常時許可(レビューという行為の定義の一部)」)。修理の宛先を委任ではなくレビューという行為自体の一部とみなすための exemption であり、assignee の一致だけを見る — workspace や risk_flag の検査には一切影響しない。

追記(2026-07-15 の grilling): reviewer profile というコード定数は authority の散文だけでなく **spawn 時のハーネスフラグの差も運ぶ**。review タスクの spawn は `--disallowedTools` に Edit / Write / NotebookEdit と Bash の書き込み系パターンを足し、書き込みをツール層で構造的に塞ぐ(現状の spawn は `--permission-mode auto` で日常操作を自己承認するため、散文だけでは read-only の構造保証がなかった)。読み取りの workspace 外逸脱はツール層では封じられない(`cat` は読み取りコマンド)— v1 は stream-json 監査ログ + meta-review が捕捉し(ADR 0010 の統治パターン)、OS サンドボックス(sandbox-exec / bwrap)による完全封じ込めは post-v1。「書けないが覗ける、覗けば残る」が v1 の線。

追記(2026-08-09): task-type override を system prompt の authority 散文と roster にも届ける決定は ADR 0056 を参照。

追記(2026-10-19、issue #2217): 冒頭の「task 型が profile を上書きする、権限モデルで唯一の場所」はもう唯一ではない。memory_repair も
spawn の文面の Authority 節と Roster 節を type が持つ(ADR 0272 追記3)。

Considered options:

- **専用 reviewer エージェントを registry に立て、review タスクを全部そこへ割り当てる** — read-only の保証が割当の正しさに依存する。致命的なのは self RCA: self の実行者は定義上元のエージェントであり、この案では self review を read-only にする手段が存在しない。
- **instructions の散文だけで「直すな」を課す** — エージェントの判断が信用できなかった場面(異議)で走る RCA が善意頼みになる。構造保証ゼロ。
- **reviewer profile を registry の YAML として置く**(当初案)— 強制床が、その床が守るはずのデータの中に入る。registry-edit の連鎖で床自体を編集できてしまい、fail-open と合わさって「必ず承認を通る」が成立しない。
