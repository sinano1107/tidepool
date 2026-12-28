# Issue-backed task は内容を live 参照で持つ — 登録時 snapshot ではなく

**Status 追記: 「PR を伴わない完了と cancel は issue に触れない」は「閉じず、コメントもしない」と読む。盤面が付けた状態の label は、完了や cancel で外れる([ADR 0546](0546-the-board-puts-labels-on-a-delegated-issue-that-say-who-is-doing-what-derived-from-its-records-and-never-reads-them-back.md) 決定6、2026-12-28、issue #5037)。**

**Status 追記: PR の `Closes #N` は、根の issue に加えて、完了した子孫の issue も並べる(決定10)([ADR 0528](0528-a-task-waits-for-the-open-dependencies-of-its-issue-read-live-and-the-board-carries-what-it-waited-for-into-its-branch.md)、2026-12-26、issue #4735)。**

**Status 追記: 「issue = スレッド全体」は信頼できる書き手の版に限る —— agent に届くのは盤面の扉から書いた人間と repo に write 以上の権限を持つ login の版だけで、それ以外のコメントは省いたと1行で告げ、登録はタイトルと本文の版への承認になる。live 参照と使用の瞬間は変えない(ADR 0451、2026-11-29、issue #4074)。**

**Status 追記: 「workspace の焼き込み」は内容の同一性を守り切らない —— 名前は削除の扉 → 登録し直しで別の repo を指し、完了 task は削除をまたいで残る。issue の同一性は、登録の扉が issue を読んだ repo の記録が担い、issue はその記録が今の宣言と一致するときだけ読む。読まない参照は記録の repo と番号で見せ、子には読めない状態として渡す([ADR 0430](0430-an-issue-backed-task-records-the-repo-its-issue-was-read-from-at-registration-and-an-issue-is-read-only-while-that-record-matches-the-declaration.md) 決定1〜4、2026-11-27、issue #3885)。**

**Status 追記: issue つきの task を子にできるのは、木の根の場所が固定されていて(根が pickup の event か `task_branch_created` を持つ)issue の workspace と一致するときだけで、それ以外は分解元つきの根になる —— 子の workspace は親から変わらないので、issue の身元の workspace と食い違わない([ADR 0384](0384-a-child-shares-its-parents-workspace-and-work-in-another-workspace-becomes-a-root-whose-origin-delegates-only-when-it-is-plan-work.md) 決定2、2026-11-19、issue #1796)。**

**Status 追記: 「一時的失敗は Throttle と同じ fail-closed」は ADR 0110 以降の entry 除外の形で読む** —— その cycle の poll 全体ではなく、pickup で GitHub を読む task の集合をその poll から外して次の head へ進み、成功を挟まず10分続けば確認 question が立つ(ADR 0328、2026-10-30、issue #2704)。

**Status 追記: 使用の瞬間(spawn と UI 表示)は変わらないが、worker が session 中に `get_current_task` で読み直しても spawn で展開した文面が返る(ADR 0320 決定1)** —— 子が読む親の文面も子自身の pickup で展開して凍結し、RCA 子だけは材料の session が spawn で受け取った文面を記録から読む(ADR 0321) —— verb が呼ぶたびに issue を再展開していたのは決定ではなく写しだった(2026-10-28 の grilling、issue #2662)。
精緻に書かれた GitHub issue をタスクとして盤面に流すにあたり、登録時に issue の内容をタスクへコピーする案(snapshot)を退け、盤面には参照(workspace 名 + issue 番号)だけを保存し、内容(title / purpose / completion_criteria)は使用の瞬間 — spawn と UI 表示 — に issue から展開すると決めた(2026-07-13 の grilling)。「issue」はタイトル + 本文 + 全コメントのスレッド全体を指す。

根拠: source of truth を GitHub 一本に保つため。登録後に issue を磨けば pickup の瞬間に最新の内容が worker へ届き、コメント1本で追加指示が渡る。snapshot 型は登録時のコピペを省くだけで、「issue を直したのに盤面が古い」という二重管理を生む。登録ゲートの不足サジェストも人間の承認を経て issue のコメントへ追記する(盤面側に補足を持たない)のは同じ理由。

帰結のうち非自明なもの:

- **workspace の焼き込み**: 通常タスクの workspace は「使用時に解決される参照」(ADR 0009)だが、issue-backed task に限り登録時必須・確定値。issue 番号は repo とセットで初めて内容を同定するため、ここでの workspace は実行場所ではなく内容の同一性を担う — 既定 workspace の差し替えで別リポジトリの同番号 issue に黙って化けることを許さない。
- **live 参照の失敗経路**: 一時的失敗(ネットワーク・GitHub 障害)はそのサイクルの pickup skip(Throttle と同じ fail-closed の環境事象)、確定的失敗(not found・close 済み)は retry / abandon の failure question(Watchdog と同じ形)に落ちる。既存の2姿勢に写しただけで、新しい停止機構は増やしていない。
- **登録ゲートは不変条件ではない**: 「3要素を見いだせるか」の LLM 検査は登録時の一度きりで、登録後の issue 編集による劣化は防がない(Assignee の「登録時に検査、spawn 時に解決」と同型)。
- **完了の逆方向は GitHub ネイティブ**: PR 本文への `Closes #N` 自動付与だけで、盤面が issue を close する書き込み経路は持たない。PR を伴わない完了と cancel は issue に触れない。
