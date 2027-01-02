/** Numeric drafts use the same parsed value for validation and submission. */
function readNumericDraft(value: string | number | undefined): number {
  return typeof value === 'number' ? value : value?.trim() ? Number(value) : NaN;
}

/** 面全体で編集中のカードは高々1枚(issue #204 決定4)。その1枠を配る口。 */
interface SettingsEditSlot {
  isOpen: (id: string) => boolean;
  /** `prime` は下書きを record から満たす。parked なら人間が答えるまで走らない。 */
  open: (id: string, prime?: () => void) => boolean;
  close: () => void;
  requestClose: () => boolean;
  setDirty: (dirty: boolean) => void;
}

/** 設定面が読むサーバ応答の行 —— 形の正本は wire の契約(ADR 0138)。 */
type SettingsWorkspace = WireContract['GET /api/workspaces']['workspaces'][number];
type SettingsBaseDir = WireContract['GET /api/workspaces']['workspacesBaseDir'];
type SettingsAgents = WireContract['GET /api/agents'];
type SettingsAgent = SettingsAgents['agents'][number];
type SettingsProfile = WireContract['GET /api/profiles']['profiles'][number];
type SettingsExecution = WireContract['GET /api/settings/execution'];
/** 書ける行の欄(読み口の `quarantine_question_id` は盤面が添えるもので、書き戻さない)。 */
type SettingsExecutionRow = Omit<SettingsExecution['table'][number], 'quarantine_question_id'>;
type SettingsTier = SettingsExecution['tiers'][number];

// ADR 0018 の規約(基点 + 名前)を表示のために合成する。ADR 0082 決定1: 解決その
// ものは server 側の1点に残り、ここは「その1本の規約を読み上げる」だけである。
function landingPath(baseDir: { path: string }, name: string) {
  return `${baseDir.path.replace(/\/+$/, '')}/${TidepoolRules.normalizeText(name)}`;
}

// The head of a record card (issue #204): identity on the left, Edit on the
// right while viewing. At most one card on the settings surface is in edit mode
// at a time, so the button asks the screen for that slot rather than flipping
// local state.
function RecordCardHead({ children, editing, onEdit }: {
  children: React.ReactNode;
  editing: boolean;
  onEdit?: () => void;
}) {
  const { Button } = window.TidepoolDesignSystem_8a0ead;
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 26 }}>
      {children}
      {!editing && onEdit && (
        <div style={{ marginLeft: 'auto' }}>
          <Button variant="ghost" size="sm" onClick={onEdit}>Edit</Button>
        </div>
      )}
    </div>
  );
}

// Every edit and create form on the settings surface ends the same way (issue
// #204 決定6): Save always present but inert until the draft is both changed
// and sendable, Cancel always available so an opened card is never a trap.
function EditActions({ dirty = true, ok = true, busy, saveLabel, onSave, onCancel }: {
  dirty?: boolean;
  ok?: boolean;
  busy: boolean;
  saveLabel: string;
  onSave: () => void;
  onCancel: () => void;
}) {
  const { Button } = window.TidepoolDesignSystem_8a0ead;
  return (
    <React.Fragment>
      <Button variant="primary" size="lg" full disabled={busy || !dirty || !ok} onClick={onSave}>
        {busy ? 'Working…' : saveLabel}
      </Button>
      <Button variant="ghost" size="lg" full disabled={busy} onClick={onCancel}>Cancel</Button>
    </React.Fragment>
  );
}

// Keeps the screen's single edit slot informed of this card's draft state, so
// anything that would leave it — another card, a back, a tab switch — can ask
// before discarding (issue #204 決定4).
function useDirtySignal(edit: SettingsEditSlot, open: boolean, dirty: boolean) {
  React.useEffect(() => { if (open) edit.setDirty(dirty); }, [open, dirty]);
}

// Free-entry-only chip list for workspace allowlists. Grammar is re-checked
// server-side before write; this stays a plain free-text add.
function FreeEntryAllowlistInput({
  values,
  onChange,
  label = 'Review allowed commands',
  description = 'command prefixes a review session in this workspace may run beyond the read-only default. Empty means review stays read-only (confirmed on save if non-empty).',
  placeholder = 'command prefix — e.g. "npm test"',
}: {
  values: string[];
  onChange: (values: string[]) => void;
  label?: string;
  description?: string;
  placeholder?: string;
}) {
  const { Input, Button, Tag } = window.TidepoolDesignSystem_8a0ead;
  const [free, setFree] = React.useState('');
  const addFree = () => {
    const v = free.trim();
    if (TidepoolRules.whyBlank(v) || values.includes(v)) return;
    onChange([...values, v]);
    setFree('');
  };
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <span style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.08em' }}>
        {label}
      </span>
      <p style={{ margin: 0, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
        {description}
      </p>
      {values.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
          {values.map((v) => (
            <button key={v} type="button" title="remove" onClick={() => onChange(values.filter((x) => x !== v))}
              style={{ border: 'none', background: 'none', padding: 0, cursor: 'pointer' }}>
              <Tag color="tide" mono>{v} ✕</Tag>
            </button>
          ))}
        </div>
      )}
      <div style={{ display: 'flex', gap: 6, alignItems: 'flex-start' }}>
        <div style={{ flex: 1 }}>
          <Input value={free} mono onChange={(e) => { setFree(e.target.value); }}
            placeholder={placeholder} />
        </div>
        <Button variant="secondary" disabled={!!TidepoolRules.whyBlank(free)} onClick={addFree}>Add</Button>
      </div>
    </div>
  );
}

type ItemRow = import('../src/task-log').ItemToAnswer;

/** The declaration as editable rows. The registry holds it as written, so a hand-edited one may not be a list of items. */
function itemRows(declared: unknown): ItemRow[] {
  if (!Array.isArray(declared)) return [];
  return declared.map((row) => ({ item: String(row?.item ?? ''), question: String(row?.question ?? '') }));
}

// The items a completing worker has to answer here (ADR 0551 決定4). What makes a declaration valid is checked server-side before the write.
function ItemsToAnswerInput({ rows, onChange }: { rows: ItemRow[]; onChange: (rows: ItemRow[]) => void }) {
  const { Button, Input } = window.TidepoolDesignSystem_8a0ead;
  const change = (at: number, patch: Partial<ItemRow>) => onChange(rows.map((row, i) => (i === at ? { ...row, ...patch } : row)));
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <span style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.08em' }}>
        Items to answer
      </span>
      <p style={{ margin: 0, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
        What a worker is asked when it completes a work task here, in this order. With no item listed, the board's seven default items apply.
      </p>
      {rows.map((row, i) => (
        <div key={i} style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingBottom: 8, borderBottom: '1px dashed var(--border-hairline)' }}>
          <Input label={`Item ${i + 1} name`} mono value={row.item} onChange={(e) => change(i, { item: e.target.value })} placeholder="lower-case letters, digits and underscores" />
          <Input label={`Item ${i + 1} question`} multiline rows={2} value={row.question} onChange={(e) => change(i, { question: e.target.value })} placeholder="what the worker is asked" />
          <Button variant="ghost" size="sm" onClick={() => onChange(rows.filter((_, at) => at !== i))}>Remove item {i + 1}</Button>
        </div>
      ))}
      <Button variant="secondary" size="sm" onClick={() => onChange([...rows, { item: '', question: '' }])}>Add an item</Button>
    </div>
  );
}

/** The declared form as the edit form's two inputs, a blank one being absent. The registry holds it as written, so it may not be a mapping. */
function prBodyInputs(declared: unknown): { skill: string; text: string } {
  const { skill, text } = (declared ?? {}) as { skill?: unknown; text?: unknown };
  return { skill: typeof skill === 'string' ? skill : '', text: typeof text === 'string' ? text : '' };
}

// The purely-local → remote-backed door (ADR 0066 決定2/8, issue #285). No
// confirmation step: publish is not one of ADR 0061's dangerous values — it
// widens nothing an agent may do — and the destination being a URL the human
// types every time is itself the shape of consent. The board creates nothing
// on GitHub: the repository is one the human prepared and invited the bot to.
function PublishWorkspace({ ws, say, onPublished }: {
  ws: SettingsWorkspace;
  say: AppSay;
  onPublished: () => Promise<void> | void;
}) {
  const { Button, Input } = window.TidepoolDesignSystem_8a0ead;
  const [repo, setRepo] = React.useState('');
  const [busy, setBusy] = React.useState(false);

  const submit = async () => {
    setBusy(true);
    try {
      const { message } = await api('POST /api/workspaces/:name/publish', { params: { name: ws.name }, body: { repo: TidepoolRules.normalizeText(repo) } });
      setRepo('');
      say('success', 'workspace published — the protected branch is on the remote', message);
      await onPublished();
    } catch (err) {
      // a failed publish leaves no trace (the board rolls its own `remote add`
      // back), so "fix the cause and press it again" is honest — the refusal's
      // message already carries the one-line repair when it is an access one
      say('danger', 'publish failed — nothing landed, safe to retry', String((err as Error).message || err));
    }
    setBusy(false);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <span style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.08em' }}>Publish</span>
      <p style={{ margin: 0, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
        give this purely-local workspace a remote source of truth — its protected branch is pushed to an
        empty repository you created and invited the bot to. The board creates nothing on GitHub.
        Task branches go to the head repo (a fork) you set afterwards.
      </p>
      <Input value={repo} onChange={(e) => setRepo(e.target.value)}
        placeholder="the destination repository URL — must be empty" />
      <Button variant="secondary" size="sm" disabled={busy || !!TidepoolRules.whyBlank(repo)} onClick={submit}>
        Publish — pushes the protected branch, then commits to the registry
      </Button>
    </div>
  );
}

const workspaceProtectionCaptions = {
  registry_repository: "shares the registry's repository — protection stays on",
  unreadable_registry_origin: "the registry clone's origin could not be read — protection stays on",
};

// One workspace as a record card (issue #57 phase 3, restructured by #204):
// read-only until Edit, then notes + protection as a single draft — the Switch
// no longer PATCHes the moment it is touched. path/repo/branch re-point the
// entry at a different checkout, which stays a manual registry edit, so they
// are shown but never editable here.
function WorkspaceRecord({ ws, baseDir, say, onChanged, edit }: {
  ws: SettingsWorkspace;
  baseDir: SettingsBaseDir | null;
  say: AppSay;
  onChanged: () => Promise<void>;
  edit: SettingsEditSlot;
}) {
  const { Button, Card, FieldRow, Input, Switch, Tag } = window.TidepoolDesignSystem_8a0ead;
  // ADR 0066 決定2: publish は編集ではなく状態遷移なので、Edit の下書きには入らない
  // — purely-local な workspace だけがこの扉を持つ
  const publishable = !ws.repo;
  const sharesRegistryRepo = ws.protectionReason === 'registry_repository';
  const id = `workspace:${ws.name}`;
  const open = edit.isOpen(id);
  const [notes, setNotes] = React.useState(ws.notes ?? '');
  const [prot, setProt] = React.useState(!!ws.protected);
  const [cmds, setCmds] = React.useState(ws.review_allowed_commands ?? []);
  const [domains, setDomains] = React.useState(ws.allowed_domains ?? []);
  const [fetchAnySite, setFetchAnySite] = React.useState(!!ws.web_fetch_any_site);
  const [mergePaths, setMergePaths] = React.useState(ws.human_merge_paths ?? []);
  const [originalMergePaths, setOriginalMergePaths] = React.useState(ws.human_merge_paths ?? []);
  const [instructionPaths, setInstructionPaths] = React.useState(ws.instruction_paths ?? []);
  const [originalInstructionPaths, setOriginalInstructionPaths] = React.useState(ws.instruction_paths ?? []);
  // null → untouched: an unreadable hand-edited declaration is never rewritten by an edit of another field
  const [items, setItems] = React.useState<ItemRow[] | null>(null);
  const [prBody, setPrBody] = React.useState<{ skill: string; text: string } | null>(null);
  const declaredPrBody = prBodyInputs(ws.pr_body);
  const shownPrBody = prBody ?? declaredPrBody;
  const [headRepo, setHeadRepo] = React.useState(ws.head_repo ?? '');
  // issue #3563: setting the same head repo again re-sends the task branches, so a touched non-empty field travels even when unchanged
  const [headRepoTouched, setHeadRepoTouched] = React.useState(false);
  const sendHeadRepo = headRepo.trim() !== (ws.head_repo ?? '') || (headRepoTouched && headRepo.trim() !== '');
  const [stateLabels, setStateLabels] = React.useState(!!ws.issue_state_labels);
  const origin = ws.repo ?? ws.path;
  const dirty = notes.trim() !== (ws.notes ?? '')
    || prot !== !!ws.protected
    || !sameStrings(cmds, ws.review_allowed_commands ?? [])
    || !sameStrings(domains, ws.allowed_domains ?? [])
    || fetchAnySite !== !!ws.web_fetch_any_site
    || !sameStrings(mergePaths, originalMergePaths)
    || !sameStrings(instructionPaths, originalInstructionPaths)
    || items !== null
    || prBody !== null
    || stateLabels !== !!ws.issue_state_labels
    || sendHeadRepo;
  useDirtySignal(edit, open, dirty);
  const { busy, save: submit, dialog } = useWorkspaceSave(say, async () => { edit.close(); await onChanged(); });

  const startEdit = () => edit.open(id, () => {
    setNotes(ws.notes ?? ''); setProt(!!ws.protected); setCmds(ws.review_allowed_commands ?? []);
    setDomains(ws.allowed_domains ?? []);
    setFetchAnySite(!!ws.web_fetch_any_site);
    setMergePaths(ws.human_merge_paths ?? []);
    setOriginalMergePaths(ws.human_merge_paths ?? []);
    setInstructionPaths(ws.instruction_paths ?? []);
    setOriginalInstructionPaths(ws.instruction_paths ?? []);
    setItems(null);
    setPrBody(null);
    setHeadRepo(ws.head_repo ?? '');
    setHeadRepoTouched(false);
    setStateLabels(!!ws.issue_state_labels);
  });
  // Notes always travels; dangerous fields join only when actually changed —
  // untouched fields stay absent from the partial patch (ADR 0061 決定2).
  const save = () => {
    const body: Partial<Pick<SettingsWorkspace, 'notes' | 'protected' | 'review_allowed_commands' | 'allowed_domains' | 'web_fetch_any_site' | 'human_merge_paths' | 'instruction_paths' | 'items_to_answer' | 'pr_body' | 'head_repo' | 'issue_state_labels'>> & { expected_human_merge_paths?: string[]; expected_instruction_paths?: string[] } = { notes: notes.trim() };
    if (prot !== !!ws.protected) body.protected = prot;
    if (!sameStrings(cmds, ws.review_allowed_commands ?? [])) body.review_allowed_commands = cmds;
    if (!sameStrings(domains, ws.allowed_domains ?? [])) body.allowed_domains = domains;
    if (fetchAnySite !== !!ws.web_fetch_any_site) body.web_fetch_any_site = fetchAnySite;
    if (!sameStrings(mergePaths, originalMergePaths)) {
      body.human_merge_paths = mergePaths;
      body.expected_human_merge_paths = originalMergePaths;
    }
    if (!sameStrings(instructionPaths, originalInstructionPaths)) {
      body.instruction_paths = instructionPaths;
      body.expected_instruction_paths = originalInstructionPaths;
    }
    if (items !== null) body.items_to_answer = items.length > 0 ? items : null;
    if (prBody !== null) {
      const filled = Object.fromEntries(Object.entries(prBody).filter(([, value]) => !TidepoolRules.whyBlank(value)));
      body.pr_body = Object.keys(filled).length > 0 ? filled : null;
    }
    if (stateLabels !== !!ws.issue_state_labels) body.issue_state_labels = stateLabels;
    // ADR 0395 決定2: sent only when changed or touched — every send asks GitHub and, when non-empty, a confirmation
    if (sendHeadRepo) body.head_repo = headRepo.trim();
    submit(async (confirm) => { await api(`/api/workspaces/${encodeURIComponent(ws.name)}`, { ...body, ...confirm }, 'PATCH'); }, 'updated', ws.name);
  };

  return (
    <Card style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <RecordCardHead editing={open} onEdit={startEdit}>
        <span style={{ fontFamily: 'var(--font-mono)', fontWeight: 600, fontSize: 'var(--text-sm)' }}>{ws.name}</span>
        {sharesRegistryRepo && <Tag color="tide" mono>registry</Tag>}
        {ws.protected && <Tag color="sun">protected</Tag>}
      </RecordCardHead>
      {ws.protectionReason && (
        <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
          {workspaceProtectionCaptions[ws.protectionReason]}
        </div>
      )}
      {!open && (
        <React.Fragment>
          <FieldRow label={ws.repo ? 'repository' : 'path'} kind={origin ? 'mono' : 'unset'}
            value={origin ? `${origin}${ws.branch ? ` · ${ws.branch}` : ''}` : ''}
            unsetLabel="not recorded on the entry" />
          {/* ADR 0082 決定3: path を持たないエントリの着地先は origin とは別の行で。
              エントリに書かれた値ではなく規約から導かれた値だと分かる形で見せる */}
          {!ws.path && baseDir && (
            <FieldRow label="checkout (derived)" kind="mono" value={landingPath(baseDir, ws.name)} />
          )}
          <FieldRow label="notes" kind={ws.notes ? 'text' : 'unset'} value={ws.notes ?? ''} unsetLabel="—" />
          <FieldRow label="protected" kind="bool" checked={!!ws.protected}
            onLabel="changes here always need human approval" offLabel="not protected" />
          <FieldRow label="review allowed commands" kind={(ws.review_allowed_commands ?? []).length ? 'tags' : 'unset'}
            tags={ws.review_allowed_commands ?? []} unsetLabel="no extra commands allowed — review stays read-only" />
          <FieldRow label="allowed domains" kind={(ws.allowed_domains ?? []).length ? 'tags' : 'unset'}
            tags={ws.allowed_domains ?? []} unsetLabel="commands reach no external domain" />
          <FieldRow label="fetch any site" kind="bool" checked={!!ws.web_fetch_any_site}
            onLabel="the web fetch tool may open any site" offLabel="the web fetch tool opens only the allowed domains" />
          <FieldRow label="human merge paths" kind={(ws.human_merge_paths ?? []).length ? 'tags' : 'unset'}
            tags={ws.human_merge_paths ?? []} unsetLabel="built-in workflow and CODEOWNERS paths only" />
          <FieldRow label="instruction paths" kind={(ws.instruction_paths ?? []).length ? 'tags' : 'unset'}
            tags={ws.instruction_paths ?? []} unsetLabel="built-in instruction files only" />
          <FieldRow label="items to answer" kind={itemRows(ws.items_to_answer).length ? 'tags' : 'unset'}
            tags={itemRows(ws.items_to_answer).map(({ item }) => item)}
            unsetLabel={ws.items_to_answer === undefined ? "the board's default items" : 'the declaration in the registry lists no item'} />
          {ws.tree_context !== undefined && (
            <FieldRow label="tree context fields" kind="text" value="No longer read, and work here is stopped until this is removed. Saving the items to answer removes it." />
          )}
          <FieldRow label="PR body form" kind={declaredPrBody.skill || declaredPrBody.text ? 'text' : 'unset'}
            value={[declaredPrBody.skill && `skill ${declaredPrBody.skill}`, declaredPrBody.text].filter(Boolean).join(' · ')}
            unsetLabel={ws.pr_body === undefined ? 'rendered by the board from the task log' : 'the declaration in the registry names no form'} />
          {ws.repo && (
            <FieldRow label="head repo" kind={ws.head_repo ? 'mono' : 'unset'} value={ws.head_repo ?? ''}
              unsetLabel="no fork declared" />
          )}
          {ws.repo && (
            <FieldRow label="issue labels" kind="bool" checked={!!ws.issue_state_labels}
              onLabel="the board puts state labels on delegated issues" offLabel="the board puts no state labels on issues" />
          )}
          {publishable && <PublishWorkspace ws={ws} say={say} onPublished={onChanged} />}
        </React.Fragment>
      )}
      {open && (
        <React.Fragment>
          <Input label="Notes" value={notes} onChange={(e) => setNotes(e.target.value)}
            placeholder="setup hints for humans — e.g. run npm install before first use" />
          <Switch label="protected — changes here always need human approval" checked={prot}
            disabled={busy || !!ws.protectionReason} onChange={(next) => setProt(next)} />
          <FreeEntryAllowlistInput values={cmds} onChange={setCmds} />
          <FreeEntryAllowlistInput values={domains} onChange={setDomains}
            label="Allowed domains"
            description="Domains that commands in this workspace's worker sessions may reach. Unless fetch any site is on, the web fetch tool is held to them too. Empty lets commands reach no external domain (confirmed on save if non-empty)."
            placeholder='domain — e.g. "registry.npmjs.org"' />
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <Switch label="fetch any site — agents that may use the web can open a page on any site with the web fetch tool"
              checked={fetchAnySite} disabled={busy} onChange={setFetchAnySite} />
            <p data-testid="fetch-any-site-note" style={{ margin: 0, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
              A worker can send this workspace's content out in a URL it opens, and may also reach https services on this host or your tailnet.
              Commands still reach only the allowed domains. This has no effect on Codex's web tool (confirmed on save when turned on).
            </p>
          </div>
          <FreeEntryAllowlistInput values={mergePaths} onChange={setMergePaths}
            label="Human merge paths"
            description="Repository-relative globs for additional paths that require a human merge. Name any leading dot explicitly. .github/workflows/** and CODEOWNERS in the root, .github and docs always require a human merge."
            placeholder='path glob — e.g. "deploy/**"' />
          <FreeEntryAllowlistInput values={instructionPaths} onChange={setInstructionPaths}
            label="Instruction paths"
            description="Repository-relative globs for more files agents read as instructions in this workspace. Name any leading dot explicitly. Only an instruction maintainer may change them; another worker's change waits for your approval. CLAUDE.md, AGENTS.md and the skill, rules and command folders always count (removing a path is confirmed on save)."
            placeholder='path glob — e.g. "docs/agents/**"' />
          <ItemsToAnswerInput rows={items ?? itemRows(ws.items_to_answer)} onChange={setItems} />
          {(ws.items_to_answer !== undefined || ws.tree_context !== undefined) && (
            <Button variant="ghost" size="sm" onClick={() => setItems([])}>Use the default items</Button>
          )}
          <Input label="PR body skill" mono value={shownPrBody.skill} onChange={(e) => setPrBody({ ...shownPrBody, skill: e.target.value })}
            placeholder="name of a skill in the repository that says how to write PR bodies" />
          <Input label="PR body text" multiline rows={3} value={shownPrBody.text} onChange={(e) => setPrBody({ ...shownPrBody, text: e.target.value })}
            placeholder="or the instructions themselves — fill in one of the two; with neither, the board renders the PR body" />
          {ws.repo && (
            <Input label="Head repo" value={headRepo} onChange={(e) => { setHeadRepo(e.target.value); setHeadRepoTouched(true); }}
              placeholder="owner/name of the fork task branches go to — empty removes it (confirmed on save if set)" />
          )}
          {ws.repo && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <Switch label="state labels — delegated GitHub issues say who is working on them and when a human must act"
                checked={stateLabels} disabled={busy} onChange={setStateLabels} />
              <p data-testid="state-labels-note" style={{ margin: 0, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                In a public repository anyone can see the agents' names, when they are running, and how long the work has waited for a human.
                GitHub Actions workflows in the repository that run on label events will be started. Turning this off takes the board's labels off again.
              </p>
            </div>
          )}
          <EditActions dirty={dirty} busy={busy} saveLabel="Save — commits to the registry"
            onSave={save} onCancel={() => edit.close()} />
        </React.Fragment>
      )}
      {dialog}
    </Card>
  );
}

// Default icon picker rows (issue #72): sea life first, then land animals —
// the fixed order is the worldview convention (GLOSSARY.md's "tidepool
// dweller" naming), not cosmetic, so it must never be reordered or trimmed.
const AGENT_ICON_SEA = ['🐙', '🦀', '🦐', '🦞', '🦑', '🦪', '🐚', '🐡', '🐠', '🐟', '🐬', '🐳', '🦈', '🦭', '🐢', '🪼', '🪸'];
const AGENT_ICON_LAND = ['🦦', '🐕', '🐈', '🦊', '🐻', '🐼', '🐨', '🦁', '🐯', '🐮', '🐷', '🐸', '🐵', '🐔', '🐧', '🦉', '🦅', '🐴', '🦋', '🐝'];

// A grid of the default icons plus a free-input escape hatch (issue #72's AC:
// "加えて任意の絵文字の自由入力欄") — #52's loader already enforces the
// single-Twemoji-grapheme shape server-side, so this stays a plain text
// field rather than duplicating that check in the browser.
function AgentIconPicker({ value, onChange }: { value?: string; onChange: (icon: string) => void }) {
  const { Input } = window.TidepoolDesignSystem_8a0ead;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <span style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.08em' }}>
        Icon
      </span>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
        {[...AGENT_ICON_SEA, ...AGENT_ICON_LAND].map((emoji) => (
          <button key={emoji} type="button" onClick={() => onChange(emoji)}
            style={{
              width: 32, height: 32, padding: 0, borderRadius: 'var(--radius-md)', cursor: 'pointer', fontSize: 16,
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              border: value === emoji ? '2px solid var(--tide-4)' : '1px solid var(--rock-3)',
              background: value === emoji ? 'var(--tide-1)' : 'none',
            }}>
            {emoji}
          </button>
        ))}
      </div>
      <Input label="Custom icon" value={value ?? ''} onChange={(e) => onChange(e.target.value)}
        placeholder="paste any single emoji, or pick one above" />
    </div>
  );
}

// The agent fields an edit or a creation resubmits (agent-create.ts's
// UpdateAgentInput), pulled off a record as one draft. `name` is absent on
// purpose: it is the file name, offered at creation and never editable
// afterwards (parent issue #54).
/** 編集・作成が出し入れするエージェントの下書き(agent-create.ts の
 *  UpdateAgentInput)。`name` はファイル名なので入っていない(親 issue #54)。 */
interface AgentDraft {
  icon: string;
  description: string;
  systemPrompt: string;
  authority: string;
  provider: string;
  skills: string[];
  injectSkills: string[];
  unlockSkills: string[];
  instructionMaintainer: boolean;
}
type AgentDraftValue = AgentDraft[keyof AgentDraft];
/** Select が受け取る選択肢(サーバが返す value+label)。 */
interface SettingsOption {
  value: string;
  label: string;
}

function agentDraftOf(agent: SettingsAgent): AgentDraft {
  return {
    icon: agent.icon ?? '', description: agent.description,
    systemPrompt: agent.systemPrompt, authority: agent.authority,
    provider: agent.provider,
    // GET /api/agents already returns skills (ADR 0025)
    skills: agent.skills,
    injectSkills: agent.injectSkills ?? [],
    unlockSkills: agent.unlockSkills ?? [],
    instructionMaintainer: agent.instructionMaintainer === true,
  };
}

// ADR 0025 決定7 / issue #106: the default agent (tako) is ["@workspace"], so a
// new agent starts there too — a visible field, not a hidden default: the
// author sees it and edits it before creating.
const NEW_AGENT_DRAFT: AgentDraft = {
  icon: '', description: '', systemPrompt: '', authority: '',
  provider: '', skills: ['@workspace'], injectSkills: [], unlockSkills: [], instructionMaintainer: false,
};

// The API body those fields make. The optional ones drop out when blank, so a
// cleared field round-trips to absent rather than to an empty string.
function agentBody(d: AgentDraft) {
  return {
    authority: d.authority,
    description: TidepoolRules.normalizeText(d.description),
    provider: d.provider,
    icon: d.icon.trim() || undefined,
    skills: d.skills,
    injectSkills: d.injectSkills.length ? d.injectSkills : undefined,
    unlockSkills: d.unlockSkills.length ? d.unlockSkills : undefined,
    systemPrompt: d.systemPrompt,
    instructionMaintainer: d.instructionMaintainer || undefined,
  };
}

// Whether the draft differs from what it was primed with. The skills
// comparison is order-sensitive (sameStrings, matching the server's no-op
// detection) — a reorder is a real edit.
function agentDraftDirty(d: AgentDraft, base: AgentDraft) {
  return d.icon !== base.icon
    || TidepoolRules.normalizeText(d.description) !== base.description
    || d.systemPrompt !== base.systemPrompt
    || d.authority !== base.authority
    || d.provider !== base.provider
    || d.instructionMaintainer !== base.instructionMaintainer
    || !sameStrings(d.injectSkills, base.injectSkills)
    || !sameStrings(d.unlockSkills, base.unlockSkills)
    || !sameStrings(d.skills, base.skills);
}

// The provider select's leading entry (ADR 0097): provider is required, so
// this is "not chosen yet", not a default — Save stays disabled until one is
// picked (the same shape as MERGE_OPTIONS below). The value+label options
// themselves are server-supplied over GET /api/agents (registry.ts's
// PROVIDER_OPTIONS) so the client never duplicates the enumeration.
const PROVIDER_PLACEHOLDER = { value: '', label: 'choose one — provider is required' };

// A tier select's options: the board's list (ADR 0200 決定1), server-supplied on GET /api/settings/execution, shown as
// "name — description" (ADR 0200 決定3), after a blank entry. The agents' default tiers card, Register and the triage
// amendment select use it, each with its own blank entry.
function tierOptions(tiers: readonly SettingsTier[], blank = 'board default'): SettingsOption[] {
  return [{ value: '', label: blank }, ...tiers.map((tier) => ({ value: tier.name, label: `${tier.name} — ${tier.description}` }))];
}

// Those fields as controls, shared by the record card and the create form so
// the two never drift — the agent analogue of ProfileFields.
// The agent's default tier is not here: the board holds it, set on the agents' default tiers card (ADR 0410 決定3).
function AgentFields({ draft, set, authorityOptions, providerOptions, hostSkills, hostSkillsDegraded }: {
  draft: AgentDraft;
  set: (key: keyof AgentDraft, value: AgentDraftValue) => void;
  authorityOptions: (string | SettingsOption)[];
  providerOptions: SettingsOption[];
  hostSkills: string[];
  hostSkillsDegraded: boolean;
}) {
  const { Checkbox, Input, Select } = window.TidepoolDesignSystem_8a0ead;
  return (
    <React.Fragment>
      <AgentIconPicker value={draft.icon} onChange={(v) => set('icon', v)} />
      <Input label="Description" value={draft.description} onChange={(e) => set('description', e.target.value)}
        placeholder="when a delegating agent should pick this one" />
      <Input label="Specialty — persona, perspective, or this agent's own steps (optional; the worker protocol itself is injected separately, not written here)"
        multiline rows={4} value={draft.systemPrompt} onChange={(e) => set('systemPrompt', e.target.value)} />
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
        <Select label="Authority" options={authorityOptions} value={draft.authority} onChange={(e) => set('authority', e.target.value)} />
        <Select label="Provider" options={[PROVIDER_PLACEHOLDER, ...providerOptions]} value={draft.provider} onChange={(e) => set('provider', e.target.value)} />
      </div>
      <SkillListInput candidates={hostSkills} degraded={hostSkillsDegraded} values={draft.skills} onChange={(v) => set('skills', v)} />
      <FreeEntryAllowlistInput values={draft.injectSkills} onChange={(v) => set('injectSkills', v)}
        label="Inject skills" description="These workspace skills are included in the worker prompt. A missing skill pauses this agent in that workspace."
        placeholder="workspace skill name" />
      <FreeEntryAllowlistInput values={draft.unlockSkills} onChange={(v) => set('unlockSkills', v)}
        label="Unlock skills" description="Workers can call these workspace skills even when the skill turns off model invocation. A missing skill is skipped and noted on the spawn."
        placeholder="workspace skill name" />
      {/* ADR 0448 決定3: turning it on is confirmed on save */}
      <Checkbox label="instruction maintainer — this agent may change the files agents read as instructions (CLAUDE.md, AGENTS.md, skills, rules, commands, the workspace's instruction paths)"
        checked={draft.instructionMaintainer} onChange={() => set('instructionMaintainer', !draft.instructionMaintainer)} />
    </React.Fragment>
  );
}

// One agent as a record card (issue #72, restructured by #204),
// WorkspaceRecord's twin: read-only until Edit, and then the draft above,
// prefilled from the GET /api/agents list. `name` is shown via AgentChip only —
// renaming isn't offered here at all (it's the file name, parent issue #54).
function AgentRecord({ agent, authorityProfiles, providerOptions, hostSkills, hostSkillsDegraded, say, onChanged, edit }: {
  agent: SettingsAgent;
  authorityProfiles: string[];
  providerOptions: SettingsOption[];
  hostSkills: string[];
  hostSkillsDegraded: boolean;
  say: AppSay;
  onChanged: () => Promise<void>;
  edit: SettingsEditSlot;
}) {
  const { Card, FieldRow } = window.TidepoolDesignSystem_8a0ead;
  const { AgentChip } = window.TidepoolDesignSystem_8a0ead;
  const id = `agent:${agent.name}`;
  const open = edit.isOpen(id);
  const [draft, setDraft] = React.useState(() => agentDraftOf(agent));
  const set = (key: keyof AgentDraft, value: AgentDraftValue) => setDraft((d) => ({ ...d, [key]: value }) as AgentDraft);
  const { busy, save: submit, dialog } = useAgentSave(say, async () => { edit.close(); await onChanged(); }, 'PATCH /api/agents/:name 409');

  const dirty = agentDraftDirty(draft, agentDraftOf(agent));
  const ok = !TidepoolRules.whyBlank(draft.description) && !!draft.authority && !!draft.provider;
  useDirtySignal(edit, open, dirty);

  const startEdit = () => edit.open(id, () => setDraft(agentDraftOf(agent)));

  const save = () =>
    submit(async (confirm) => { await api(`/api/agents/${encodeURIComponent(agent.name)}`, { ...agentBody(draft), ...confirm }, 'PATCH'); }, 'updated', agent.name);

  return (
    <Card style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {/* a built-in has no registry file to edit (ADR 0117 決定2) — the door
          is left out rather than offered and refused; creating a same-named
          agent is how it gets shadowed, and that door announces itself */}
      <RecordCardHead editing={open} onEdit={agent.builtin ? undefined : startEdit}>
        {/* while editing, the chip previews the draft icon — picking one
            confirms itself immediately, as it did on the flat surface */}
        <AgentChip name={agent.name} icon={open ? draft.icon : (agent.icon ?? '')} />
      </RecordCardHead>
      {!open && (agent.builtin || agent.shadowsBuiltIn) && (
        <FieldRow label="definition" kind="text"
          value={agent.builtin
            ? 'built-in — no registry file; create an agent with this name to shadow it'
            : 'shadows built-in — this entry wins; delete it to fall back to the board\'s own'} />
      )}
      {!open && (
        <React.Fragment>
          <FieldRow label="description" kind={agent.description ? 'text' : 'unset'} value={agent.description} unsetLabel="—" />
          <FieldRow label="specialty" kind={agent.systemPrompt ? 'text' : 'unset'} value={agent.systemPrompt}
            unsetLabel="no specialty — worker protocol only" />
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <FieldRow label="authority" kind={agent.authority ? 'mono' : 'unset'} value={agent.authority} unsetLabel="—" />
            <FieldRow label="provider" kind={agent.provider ? 'mono' : 'unset'} value={agent.provider} unsetLabel="—" />
          </div>
          <FieldRow label="default tier" kind={agent.tier ? 'mono' : 'unset'} value={agent.tier ?? ''} unsetLabel="board default" />
          <FieldRow label="skills" kind={agent.skills.length ? 'tags' : 'unset'} tags={agent.skills}
            scheme="skills" wildcardHint="every skill" unsetLabel="no skills allowed" />
          <FieldRow label="injected skills" kind={agent.injectSkills?.length ? 'tags' : 'unset'} tags={agent.injectSkills}
            scheme="skills" unsetLabel="no skills injected" />
          <FieldRow label="unlocked skills" kind={agent.unlockSkills?.length ? 'tags' : 'unset'} tags={agent.unlockSkills}
            scheme="skills" unsetLabel="no skills unlocked" />
          <FieldRow label="instruction maintainer" kind={agent.instructionMaintainer ? 'mono' : 'unset'} value={agent.instructionMaintainer ? 'yes' : ''}
            unsetLabel="no — its changes to instruction files wait for your approval" />
        </React.Fragment>
      )}
      {open && (
        <React.Fragment>
          <AgentFields draft={draft} set={set} authorityOptions={authorityProfiles}
            providerOptions={providerOptions}
            hostSkills={hostSkills} hostSkillsDegraded={hostSkillsDegraded} />
          <EditActions dirty={dirty} ok={ok} busy={busy} saveLabel="Save changes — commits to the registry"
            onSave={save} onCancel={() => edit.close()} />
        </React.Fragment>
      )}
      {dialog}
    </Card>
  );
}

// The server's machine reason codes (profile-create.ts's dangerousValues,
// workspace-create.ts's dangerousWorkspaceValues) rendered as prose for the
// confirmation dialog (issue #78, generalized to workspaces by ADR 0061 決定1).
// The board never decides on its own what counts as dangerous — it only
// translates the codes the 409 hands back, so the danger definition stays
// single-sourced on the server (ADR 0027). An unrecognized code (server added
// a reason the WebUI hasn't caught up to) falls back to the raw string rather
// than being dropped — see DANGEROUS_REASON_LABEL[r] ?? r below.
const DANGEROUS_REASON_LABEL: Record<string, string> = {
  merge_auto_if_ci_green:
    'Merge is auto_if_ci_green — a PR under this authority merges unattended once CI is green, with no human in the loop.',
  assignable_to_wildcard:
    'Assignable-to carries the wildcard "*" — an agent with this authority may delegate to any agent.',
  unprotect:
    'Protection is being removed. Its PRs will follow the merge dial.',
  review_allowed_commands_set:
    'Review-allowed commands is non-empty — review sessions in this workspace gain Bash access to those command prefixes, beyond the read-only default.',
  allowed_domains_set:
    'Allowed domains is non-empty — worker sessions in this workspace gain an external data-transfer path to those domains.',
  web_fetch_any_site_set:
    "Workers may fetch any site — a worker can send this workspace's content out in a URL it opens, and may also reach https services on this host or your tailnet.",
  human_merge_paths_removed:
    'Human merge paths are being removed. Changes matching those paths may become eligible for unattended merge.',
  head_repo_set:
    "The head repo is being set — the fork this workspace's task branches go to and its PRs are opened from.",
  instruction_paths_removed:
    'Instruction paths are being removed. Workers may change those files without your approval, and later workers follow them as instructions.',
  instruction_maintainer_set:
    'This agent becomes an instruction maintainer — its changes to CLAUDE.md, AGENTS.md, skills and other instruction files pass without your approval.',
};

// issue #383 の信号コード。DANGEROUS_REASON_LABEL とは別の表である — この族は
// エージェントの権限を1ミリも広げず、守っているのは人間自身の作業ツリーのほう
// なので、GLOSSARY.md「危険な値」の列挙に混ぜない(混ぜると ADR 0088 の
// 「確認は WebUI 専用」がこの族まで及ぶと読める)。訳すだけという性質は同じで、
// 判定はサーバ単一正本(ADR 0027)。
const LIVE_CHECKOUT_SIGNAL_LABEL: Record<string, string> = {
  uncommitted_changes:
    'The checkout has uncommitted changes or untracked files — someone is working in this tree right now.',
  worktree_unreadable:
    'The checkout has no readable working tree — the board could not tell whether work is in progress there.',
  claude_settings_local:
    'The checkout has .claude/settings.local.json — host-local state a human put there for their own sessions.',
  claude_settings_hooks:
    'The checkout\'s .claude/settings.json carries hooks — the shape of a development checkout, not a disposable one.',
  claude_settings_untracked:
    'The checkout has an untracked .claude/settings.json — host-local settings that live only in this tree, not in the repository.',
  claude_subagents:
    'The checkout has subagent definitions in .claude/agents — workers do not use this checkout\'s subagent definitions.',
};

// The merge dial (registry.ts): required and three-valued since ADR 0079, so
// the leading entry is "not chosen yet", not a default — Save stays disabled
// until one of the three is picked. auto_if_ci_green is the dangerous one.
const MERGE_OPTIONS = [
  { value: '', label: 'choose one — the dial is required' },
  { value: 'escalate', label: 'escalate — always ask a human before merging' },
  { value: 'auto_if_ci_green', label: 'auto_if_ci_green — merge unattended once CI is green' },
  { value: 'external', label: 'external — the merge lives on GitHub, off the board' },
];

// The outward ceiling (ADR 0450 決定4, values ADR 0495 決定4): required like the merge dial, so the same
// "not chosen yet" lead and no default.
const OUTWARD_CEILING_OPTIONS = [
  { value: '', label: 'choose one — the ceiling is required' },
  { value: 'read', label: 'read — only read outside the board' },
  { value: 'external_append', label: 'external_append — also add to outside services, never changing what others wrote' },
  { value: 'external_write', label: 'external_write — also change what others wrote in outside services' },
  { value: 'workspace_or_host_write', label: 'workspace_or_host_write — also change a workspace or the host' },
];

// Order-sensitive content equality — the profile save payload's arrays compare
// by contents, not reference (mirrors profile-create.ts's sameStringArray so
// the edit card's dirty flag and the server's no-op detection agree).
function sameStrings(a: string[], b: string[]) {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

// A list field for a profile's assignable_to (issue #78):
// picks from the registry's existing agents,
// so a value can't be a typo for a name that doesn't exist. Selected entries
// render as removable Tags; the wildcard "*" rides as its own option — it is
// exactly what the server flags as dangerous, so it stays selectable and the
// judgment is left to the save-time dialog. Values already on the profile are
// shown even when absent from `candidates` (an entry can outlive the agent or
// workspace it named) — the picker only constrains what you can newly add.
function ProfileListInput({ label, hint, candidates, wildcardHint, values, onChange }: {
  label: string;
  hint?: string;
  candidates: string[];
  wildcardHint: string;
  values: string[];
  onChange: (values: string[]) => void;
}) {
  const { Select, Tag } = window.TidepoolDesignSystem_8a0ead;
  // the wildcard is an addable option too — the placeholder must count it, or
  // it reads "no more to add" while `*` still sits selectable below
  const addable = candidates.filter((c) => !values.includes(c));
  const wildcardAddable = !values.includes('*');
  const options = [
    { value: '', label: addable.length || wildcardAddable ? 'add…' : 'no more to add' },
    ...addable.map((c) => ({ value: c, label: c })),
    ...(wildcardAddable ? [{ value: '*', label: `* — ${wildcardHint}` }] : []),
  ];
  const pick = (e: React.ChangeEvent<HTMLSelectElement>) => { if (e.target.value) onChange([...values, e.target.value]); };
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <span style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.08em' }}>
        {label}
      </span>
      {hint && <p style={{ margin: 0, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>{hint}</p>}
      {values.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
          {values.map((v) => (
            <button key={v} type="button" title="remove" onClick={() => onChange(values.filter((x) => x !== v))}
              style={{ border: 'none', background: 'none', padding: 0, cursor: 'pointer' }}>
              <Tag color={v === '*' ? 'sun' : 'tide'} mono>{v} ✕</Tag>
            </button>
          ))}
        </div>
      )}
      {/* value is pinned to '' so the control always shows the placeholder and
          snaps back after each pick — it is an add-picker, not a bound field */}
      <Select value="" options={options} onChange={pick} />
    </div>
  );
}

// Duplicate entries are a picker concern; grammar belongs to the shared leaf.
function skillAddError(entry: string, existing: string[]) {
  const v = entry.trim();
  if (existing.includes(v)) return 'already added';
  return TidepoolRules.whyInvalidSkillAllowlist([...existing, v]) ?? null;
}

// The agent skills allowlist picker (issue #106 / ADR 0025), ProfileListInput's
// sibling: selected entries render as removable Tags; a Select adds a scope word
// (@workspace/@host) or an enumerated @host skill; a free-entry field adds
// anything the picker can't offer (a workspace-specific name, a "plugin名:*"
// glob). `candidates` is the enumerated @host set from GET /api/skills; the
// scope words and the "*" wildcard are this component's own additions. When the
// enumeration degraded, `degraded` shows a one-line note — the scope words and
// free entry still work, so the picker never hard-fails.
function SkillListInput({ candidates, degraded, values, onChange }: {
  candidates: string[];
  degraded: boolean;
  values: string[];
  onChange: (values: string[]) => void;
}) {
  const { Input, Button, Select, Tag } = window.TidepoolDesignSystem_8a0ead;
  const [free, setFree] = React.useState('');
  const [freeError, setFreeError] = React.useState<string | null>(null);
  // scope words first, then the enumerated @host skills, then the bare wildcard
  // — offer only entries the grammar would currently accept (this drops "*"
  // once anything else is selected, drops everything once "*" is, and hides
  // already-selected entries), so the Select can add without its own gate
  const offerable = ['@workspace', '@host', ...candidates, '*'].filter(
    (c) => skillAddError(c, values) === null,
  );
  const options = [
    { value: '', label: offerable.length ? 'add a scope or skill…' : 'no more to add' },
    ...offerable.map((c) => ({ value: c, label: c === '*' ? '* — every skill' : c })),
  ];
  const pick = (e: React.ChangeEvent<HTMLSelectElement>) => { if (e.target.value) onChange([...values, e.target.value]); };
  const addFree = () => {
    const err = skillAddError(free, values);
    if (err) { setFreeError(err); return; }
    onChange([...values, free.trim()]);
    setFree(''); setFreeError(null);
  };
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <span style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.08em' }}>
        Skills
      </span>
      <p style={{ margin: 0, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
        which skills this agent may use — a scope (@workspace / @host), an enumerated host skill, "plugin-name:*", or "*" for all. Free entry adds a workspace-specific name the picker can't list.
      </p>
      {degraded && (
        <p style={{ margin: 0, fontSize: 'var(--text-xs)', color: 'var(--text-secondary)' }}>
          host skill list unavailable — scope words and free entry still work.
        </p>
      )}
      {values.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
          {values.map((v) => (
            <button key={v} type="button" title="remove" onClick={() => onChange(values.filter((x) => x !== v))}
              style={{ border: 'none', background: 'none', padding: 0, cursor: 'pointer' }}>
              <Tag color={v === '*' ? 'sun' : v.startsWith('@') ? 'grass' : 'tide'} mono>{v} ✕</Tag>
            </button>
          ))}
        </div>
      )}
      {/* value pinned to '' so the control snaps back after each pick */}
      <Select value="" options={options} onChange={pick} />
      <div style={{ display: 'flex', gap: 6, alignItems: 'flex-start' }}>
        <div style={{ flex: 1 }}>
          <Input value={free} mono error={freeError || undefined}
            onChange={(e) => { setFree(e.target.value); setFreeError(null); }}
            placeholder='free entry — e.g. a workspace skill name or "plugin-name:*"' />
        </div>
        <Button variant="secondary" onClick={addFree}>Add</Button>
      </div>
    </div>
  );
}

// The editable profile fields, shared by the edit card and the create
// form so the two never drift (the profile analogue of the duplication the
// agent card and its create form carry field-by-field).
function ProfileFields({ agentNames, guidance, setGuidance, assignableTo, setAssignableTo, merge, setMerge, outwardCeiling, setOutwardCeiling }: {
  agentNames: string[];
  guidance: string;
  setGuidance: (guidance: string) => void;
  assignableTo: string[];
  setAssignableTo: (names: string[]) => void;
  merge: string;
  setMerge: (merge: string) => void;
  outwardCeiling: string;
  setOutwardCeiling: (outwardCeiling: string) => void;
}) {
  const { Input, Select } = window.TidepoolDesignSystem_8a0ead;
  return (
    <React.Fragment>
      <Input label="Guidance — prose injected into the agent's system prompt at spawn"
        multiline rows={4} value={guidance} onChange={(e) => setGuidance(e.target.value)}
        hint={'name the act you want stopped — offering it as one example of a category ("irreversible or outward-facing") leaves the category call to the reader. And guidance is never a floor: a boundary that must hold goes in Assignable to, or in a protected workspace — never in a flag, which declares rather than gates'}
        placeholder="how an agent carrying this authority should act" />
      <ProfileListInput label="Assignable to"
        hint={'who this authority may delegate to — a registered agent or the human, or "*" for any (confirmed on save)'}
        candidates={agentNames.includes('human') ? agentNames : [...agentNames, 'human']}
        wildcardHint="any agent"
        values={assignableTo} onChange={setAssignableTo} />
      <Select label="Merge authority" options={MERGE_OPTIONS} value={merge} onChange={(e) => setMerge(e.target.value)} />
      <Select label="Outward ceiling" options={OUTWARD_CEILING_OPTIONS} value={outwardCeiling} onChange={(e) => setOutwardCeiling(e.target.value)} />
    </React.Fragment>
  );
}

// The record-level delete door (ADR 0087 / issue #205). WebUI-only (ADR 0088):
// the management MCP has no delete verb at all. Two-phase like every other
// dangerous action — the first request omits `confirm`, the server's 409
// `confirm_required` opens the dialog, and accepting resends the same request
// with the flag. A 409 that carries `blocked` instead is a refusal no
// confirmation can buy (referenced by unsettled tasks, the board's default);
// it lands on the ordinary failure toast, whose message
// already spells out the count / agent names the server counted.
/** registry 由来の3節(issue #204)。一覧・節・record の3段が同じ形で読む。 */
type SettingsSectionKey = 'workspaces' | 'agents' | 'profiles';
/** 3節の行が共有する欄 —— 段の側はこの形だけを読む。 */
interface SettingsRecord {
  name: string;
  builtin?: true;
}
/** 1節の定義。関数値の欄をメソッド記法で書くのは、行の型が違う3節を
 *  `SettingsSection<SettingsRecord>` の1つの形で受けるため(メソッドの引数は双変)。 */
interface SettingsSection<R extends SettingsRecord> {
  title: string;
  singular: string;
  note: string;
  items: R[] | null;
  unavailable: boolean;
  footnote: string;
  indexSummary(items: R[]): string;
  rowIdentity(item: R): { label?: string; agentName?: string; agentIcon?: string };
  rowSummary(item: R): string;
  record(rec: R): React.ReactNode;
  createForm(): React.ReactNode;
  reload(): Promise<void>;
  deleteNote: string;
  deleteLead: string;
  /** 削除の要求。既定は `DELETE /api/<節>/<name>` を送るだけで、応答を読む節だけが持つ。 */
  remove?(confirm: Record<string, true>, name: string): Promise<string | void>;
  /** 削除の確認の 409 から、ダイアログに足す一行(workspace の着地が終わる task、ADR 0421 決定1)。 */
  deleteConfirmNote?(err: unknown): React.ReactNode;
}

function DeleteRecord({ section, sectionKey, name, say, onDeleted }: {
  section: SettingsSection<SettingsRecord>;
  sectionKey: SettingsSectionKey;
  name: string;
  say: AppSay;
  onDeleted: () => Promise<void> | void;
}) {
  const { Button, Card } = window.TidepoolDesignSystem_8a0ead;
  const { busy, save, dialog } = useDangerousSave(say, onDeleted, {
    noun: section.singular,
    confirmKey: 'confirm',
    dialogTitle: `Delete this ${section.singular}?`,
    // 削除の確認に理由コードは無い(危険な値と違い「消す」1つきり)ので、
    // ダイアログの本文がそのまま資源ごとの説明である
    dialogLead: section.deleteLead,
    confirmLabel: 'Delete',
    confirmOf: (err) => (apiErrorDetail(err, `DELETE /api/${sectionKey}/:name 409`)?.confirm_required ? { reasons: [], note: section.deleteConfirmNote?.(err) } : null),
  });
  const remove = section.remove
    ?? (async (confirm: Record<string, true>) => { await api(`/api/${sectionKey}/${encodeURIComponent(name)}`, confirm, 'DELETE'); });
  return (
    <Card>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
        <p style={{ margin: 0, fontSize: 'var(--text-sm)', color: 'var(--text-secondary)' }}>
          {section.deleteNote}
        </p>
        <Button variant="danger" size="sm" disabled={busy}
          onClick={() => save((confirm) => remove(confirm, name), 'deleted', name)}>
          Delete {section.singular}
        </Button>
      </div>
      {dialog}
    </Card>
  );
}

// The two-phase confirmed save (issue #78, #55 phase 3; generalized to
// workspaces by ADR 0061 決定1), shared by every door whose first attempt can
// come back 409 `confirm_required`. Most of those doors carry a dangerous
// value; issue #383's register gate does not (it shows the human what their
// own checkout looks like), which is why the reason codes and their labels are
// per-door rather than one table. The first attempt omits the confirm flag; when the payload
// grants broad power the server answers 409 confirm_required with the machine
// reason codes (issue #77). We surface those in a dialog and, once the human
// accepts, resend the very same body with the flag set. The board makes no
// pre-judgment of danger — the 409 is the only trigger. `confirmKey` is the
// flag name the door reads (`confirmDangerous` for profiles, `confirm` for
// workspaces — ADR 0061 決定1 kept the workspace door's existing flag name
// rather than adding a second boolean). Returns the busy flag, the save
// entrypoint, and the dialog element the caller renders inline.
/** 409 confirm_required を開く扉ごとの文言と旗の名前。 */
interface DangerousSaveOptions {
  noun: string;
  confirmKey: string;
  dialogTitle: string;
  dialogLead: string;
  confirmLabel?: string;
  failDetail?: string;
  labels?: Record<string, string>;
  /** その扉の 409 を契約のエラー行で読む —— 確認で買える拒否なら、ダイアログが列挙する
   *  理由コードと、その扉だけが持つ一行(issue #383 の clone 入口の着地先など)を返す。 */
  confirmOf: (err: unknown) => { reasons: string[]; note?: React.ReactNode } | null;
  /** 保存の後に落ちた失敗なら、その見出し(issue #3563 —— 出元 repo へ送れなかったタスクブランチ)。 */
  savedOf?: (err: unknown) => string | null;
}
function useDangerousSave(
  say: AppSay,
  onDone: () => Promise<void> | void,
  { noun, confirmKey, dialogTitle, dialogLead, confirmLabel, failDetail, labels = DANGEROUS_REASON_LABEL, confirmOf, savedOf }: DangerousSaveOptions,
) {
  const { Button } = window.TidepoolDesignSystem_8a0ead;
  const [busy, setBusy] = React.useState(false);
  const [confirm, setConfirm] = React.useState<{ reasons: string[]; note?: React.ReactNode; resend: () => void } | null>(null); // null while safe
  // `send` は扉ごとの要求そのもの(確認の旗を本文へ混ぜて出す)。返す文字列は完了表示の
  // 名指し —— workspace の削除だけが「残る checkout の場所」を返す(ADR 0087 決定4)
  const save = async (send: (confirm: Record<string, true>) => Promise<string | void>, verb: string, name: string) => {
    const attempt = async (confirmed: boolean) => {
      setBusy(true);
      try {
        const detail = await send(confirmed ? { [confirmKey]: true } : {});
        setConfirm(null);
        say('success', `${noun} ${verb} — committed to the registry`, detail || name);
        await onDone();
      } catch (err) {
        // the #77 confirmation 409 is distinguished from any other failure
        // (bad input, a push that never landed — ADR 0052 決定1) by its
        // confirm_required flag — only that one opens the dialog for a resend
        const asked = confirmOf(err);
        const saved = savedOf?.(err);
        if (asked) {
          setConfirm({ ...asked, resend: () => attempt(true) });
        } else if (saved) {
          setConfirm(null);
          say('warn', saved, String((err as Error).message || err));
          await onDone();
        } else {
          setConfirm(null);
          // `not ${verb}` であって `${verb} failed` ではない — verb は過去分詞
          // (added / deleted / updated)なので、後者は「workspace added failed」に崩れる
          say('danger', `${noun} not ${verb}${failDetail ? ` — ${failDetail}` : ''}`, String((err as Error).message || err));
        }
      }
      setBusy(false);
    };
    await attempt(false);
  };
  const dialog = (
    <PortalDialog open={!!confirm} title={dialogTitle} onClose={busy ? undefined : () => setConfirm(null)}
      footer={
        <React.Fragment>
          <Button variant="secondary" disabled={busy} onClick={() => setConfirm(null)}>Cancel</Button>
          <Button variant="danger" disabled={busy} onClick={() => confirm && confirm.resend()}>{confirmLabel ?? 'Save anyway'}</Button>
        </React.Fragment>
      }>
      <p style={{ margin: '0 0 8px', fontSize: 'var(--text-sm)' }}>{dialogLead}</p>
      <ul style={{ margin: 0, paddingLeft: 18, fontSize: 'var(--text-sm)', display: 'flex', flexDirection: 'column', gap: 6 }}>
        {(confirm?.reasons ?? []).map((r: string) => (
          <li key={r}>{labels[r] ?? r}</li>
        ))}
      </ul>
      {/* 理由コードの列挙の下に、その扉だけが持つ一行(issue #383 の clone 入口の
          着地先など)。出せるものが無ければ何も描かない */}
      {confirm?.note}
    </PortalDialog>
  );
  return { busy, save, dialog };
}

/** 危険な値の 409 を契約のその扉の行で読む(ADR 0061 決定1)。 */
function dangerousValuesOf(key: 'PATCH /api/workspaces/:name 409' | 'POST /api/profiles 409' | 'PATCH /api/profiles/:name 409' | 'POST /api/agents 409' | 'PATCH /api/agents/:name 409') {
  return (err: unknown) => {
    const detail = apiErrorDetail(err, key);
    return detail?.confirm_required ? { reasons: detail.dangerous_values } : null;
  };
}

function useProfileSave(say: AppSay, onDone: () => Promise<void> | void, conflict: 'POST /api/profiles 409' | 'PATCH /api/profiles/:name 409') {
  return useDangerousSave(say, onDone, {
    noun: 'profile', confirmKey: 'confirmDangerous',
    dialogTitle: 'Save a profile with broad power?',
    dialogLead: 'This profile grants broad power. Review before saving:',
    confirmOf: dangerousValuesOf(conflict),
  });
}

// The agent twin of useProfileSave: declaring an instruction maintainer is a dangerous value (ADR 0448 決定3).
function useAgentSave(say: AppSay, onDone: () => Promise<void> | void, conflict: 'POST /api/agents 409' | 'PATCH /api/agents/:name 409') {
  return useDangerousSave(say, onDone, {
    noun: 'agent', confirmKey: 'confirmDangerous',
    dialogTitle: 'Save an agent with broad power?',
    dialogLead: 'This agent gains broad power. Review before saving:',
    confirmOf: dangerousValuesOf(conflict),
  });
}

// The workspace twin of useProfileSave (ADR 0061 決定1). Replaces the old
// client-side pre-confirm (issue #57's "off→on asks before sending") — that
// path never actually hit the server's 409 (src/api.ts's comment on the
// confirm_required branch used to say as much), and it recomputed danger
// itself, which is exactly the single-source-on-the-server posture ADR 0027
// and DANGEROUS_REASON_LABEL's own comment rule out. Every dangerous save now
// round-trips through the same 409 the direct API gets.
function useWorkspaceSave(say: AppSay, onDone: () => Promise<void> | void) {
  return useDangerousSave(say, onDone, {
    noun: 'workspace', confirmKey: 'confirm',
    dialogTitle: 'Save a change that widens what agents may do?',
    dialogLead: 'This change widens what agents may do here. Review before saving:',
    confirmOf: dangerousValuesOf('PATCH /api/workspaces/:name 409'),
    savedOf: (err) => apiErrorDetail(err, 'PATCH /api/workspaces/:name 502')?.saved ? 'workspace updated — its task branches need a look' : null,
  });
}

// One authority profile as a record card (issue #78, restructured by #204),
// AgentRecord's twin: read-only until Edit, then the four editable fields
// prefilled from GET /api/profiles. `name` is the file name
// (authority/<name>.yaml), not renameable here, same as agents. No delete: an
// agent referencing this profile would break at spawn (parent issue #55).
function ProfileRecord({ profile, agentNames, agentIcons, say, onChanged, edit }: {
  profile: SettingsProfile;
  agentNames: string[];
  agentIcons: Record<string, string>;
  say: AppSay;
  onChanged: () => Promise<void>;
  edit: SettingsEditSlot;
}) {
  const { Card, FieldRow } = window.TidepoolDesignSystem_8a0ead;
  const id = `profile:${profile.name}`;
  const open = edit.isOpen(id);
  const [guidance, setGuidance] = React.useState(profile.guidance);
  const [assignableTo, setAssignableTo] = React.useState(profile.assignable_to ?? []);
  const [merge, setMerge] = React.useState(profile.merge ?? '');
  const [outwardCeiling, setOutwardCeiling] = React.useState(profile.outward_ceiling);
  const { busy, save, dialog } = useProfileSave(say, async () => { edit.close(); await onChanged(); }, 'PATCH /api/profiles/:name 409');

  // Per-field, because the wire body carries exactly the changed fields
  // (ADR 0086 決定4) — one source for the dirty flag and for what travels, so
  // an untouched value can never sneak into the danger judgment.
  const changed = {
    guidance: guidance !== profile.guidance,
    assignable_to: !sameStrings(assignableTo, profile.assignable_to ?? []),
    merge: (merge || '') !== (profile.merge ?? ''),
    outward_ceiling: outwardCeiling !== profile.outward_ceiling,
  };
  const dirty = Object.values(changed).some(Boolean);
  useDirtySignal(edit, open, dirty);

  const startEdit = () => edit.open(id, () => {
    setGuidance(profile.guidance);
    setAssignableTo(profile.assignable_to ?? []);
    setMerge(profile.merge ?? '');
    setOutwardCeiling(profile.outward_ceiling);
  });

  const submit = () => {
    const body: Partial<Record<'guidance' | 'merge' | 'outward_ceiling', string> & Record<'assignable_to', string[]>> = {};
    if (changed.guidance) body.guidance = guidance;
    if (changed.assignable_to) body.assignable_to = assignableTo;
    if (changed.merge) body.merge = merge;
    if (changed.outward_ceiling) body.outward_ceiling = outwardCeiling;
    save(async (confirm) => { await api(`/api/profiles/${encodeURIComponent(profile.name)}`, { ...body, ...confirm }, 'PATCH'); }, 'updated', profile.name);
  };

  return (
    <Card style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <RecordCardHead editing={open} onEdit={startEdit}>
        <span style={{ fontFamily: 'var(--font-mono)', fontWeight: 600, fontSize: 'var(--text-sm)' }}>{profile.name}</span>
      </RecordCardHead>
      {!open && (
        <React.Fragment>
          <FieldRow label="guidance" kind={profile.guidance ? 'text' : 'unset'} value={profile.guidance} unsetLabel="—" />
          <FieldRow label="assignable to" kind={(profile.assignable_to ?? []).length ? 'tags' : 'unset'}
            tags={profile.assignable_to ?? []} agentIcons={agentIcons} wildcardHint="any agent"
            unsetLabel="nobody — this authority can't be delegated" />
          <FieldRow label="merge authority" kind="mono" value={profile.merge} />
          <FieldRow label="outward ceiling" kind="mono" value={profile.outward_ceiling} />
        </React.Fragment>
      )}
      {open && (
        <React.Fragment>
          <ProfileFields
            agentNames={agentNames}
            guidance={guidance} setGuidance={setGuidance}
            assignableTo={assignableTo} setAssignableTo={setAssignableTo}
            merge={merge} setMerge={setMerge}
            outwardCeiling={outwardCeiling} setOutwardCeiling={setOutwardCeiling} />
          <EditActions dirty={dirty} ok={!!merge && !!outwardCeiling} busy={busy} saveLabel="Save changes — commits to the registry"
            onSave={submit} onCancel={() => edit.close()} />
        </React.Fragment>
      )}
      {dialog}
    </Card>
  );
}

// The footnote under a settings screen — where its edits actually land.
const settingsFootnote = { margin: 0, fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: 'var(--text-muted)' };

// The mono-caps label a settings card wears in place of a heading — also the
// Board level's `board state` subheading (#691).
const settingsCardLabel = {
  margin: 0, fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: 'var(--text-muted)',
  textTransform: 'uppercase', letterSpacing: '0.08em',
};

// GitHub login state (ADR 0093 決定5). Read-only on purpose: logging in writes a
// credential, and that door stays on the terminal — this card only says whether
// the board has one, and names the command that makes it.
// `loggedIn` null means the read failed (the card is only mounted once the read settled).
function GitHubLoginCard({ loggedIn }: { loggedIn: boolean | null }) {
  const { Card, FieldRow } = window.TidepoolDesignSystem_8a0ead;
  return (
    <Card style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <span style={settingsCardLabel}>github</span>
      <FieldRow label="login" kind={loggedIn ? 'mono' : 'unset'}
        value={loggedIn ? 'logged in' : ''} unsetLabel={loggedIn === null ? githubLoginUnavailable : 'not logged in'} />
      <p style={{ margin: 0, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
        the board acts on GitHub as tidepool[bot], and reaches only the repositories the
        Tidepool App is installed on. run <code>npm run github-login</code> in a terminal on
        this host to log in — the same command re-logs in, and the board picks it up without
        a restart.
      </p>
    </Card>
  );
}

// Translation spend (issue #273), one record per translation call (ADR 0296
// 決定5). The last call's in/out is where a regression in ADR 0062's env would
// show — compared against that ADR, not against a second copy of its numbers
// kept here. A null cost is "not measurable": it stays out of the total and is
// counted on its own, so the total never reads as more complete than it is.
// `records` null means the read failed: a face put here to catch a silent
// regression must not itself go silent, so the card stays and says so.
function TranslateUsageCard({ records }: { records: WireContract['GET /api/translate/usage']['records'] | null }) {
  const { Card, FieldRow } = window.TidepoolDesignSystem_8a0ead;
  const last = records?.at(-1);
  return (
    <Card style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <span style={settingsCardLabel}>translation spend</span>
      {last ? (
        <React.Fragment>
          <FieldRow label="calls" kind="mono" value={`${records!.length}`} />
          <FieldRow label="estimated cost" kind="mono"
            value={`$${records!.reduce((sum, r) => sum + (r.usage.estimated_cost_usd ?? 0), 0).toFixed(4)}`} />
          <FieldRow label="calls with unknown cost" kind="mono"
            value={`${records!.filter((r) => r.usage.estimated_cost_usd === null).length}`} />
          <FieldRow label="last call" kind="mono"
            value={`${last.usage.input_tokens} in / ${last.usage.output_tokens} out`} />
        </React.Fragment>
      ) : (
        <FieldRow label="calls" kind="unset"
          unsetLabel={records ? 'none made yet' : translationSpendUnavailable} />
      )}
    </Card>
  );
}

// Display language (issue #46) as a record card: the one board setting both the
// draft prompt's language instruction and a later display-time-translation
// feature read — a plain board-wide setting, not gated on the registry like the
// workspaces/agents/profiles sections.
function DisplayLanguageCard({ language, options, say, onSaved, edit }: {
  language: string;
  options: string[];
  say: AppSay;
  onSaved: () => Promise<void> | void;
  edit: SettingsEditSlot;
}) {
  const { Card, FieldRow, Select } = window.TidepoolDesignSystem_8a0ead;
  const id = 'board:language';
  const open = edit.isOpen(id);
  const [draft, setDraft] = React.useState(language);
  const [busy, setBusy] = React.useState(false);
  const dirty = draft !== language;
  useDirtySignal(edit, open, dirty);

  const save = async () => {
    setBusy(true);
    try {
      // the select can only hold a canonical value, so POST sends it verbatim —
      // no trimming/normalization here (that lives at the write boundary)
      const { language: saved } = await api('POST /api/settings/display-language', { body: { language: draft } });
      say('success', 'display language saved', saved);
      edit.close();
      await onSaved();
    } catch (err) {
      say('danger', 'display language save failed', String((err as Error).message || err));
    }
    setBusy(false);
  };

  return (
    <Card style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <RecordCardHead editing={open} onEdit={() => edit.open(id, () => setDraft(language))}>
        <span style={settingsCardLabel}>display language</span>
      </RecordCardHead>
      {!open && <FieldRow label="language" kind={language ? 'mono' : 'unset'} value={language} unsetLabel="unset" />}
      {open && (
        <React.Fragment>
          {/* options come straight from GET (display-language.ts's canonical
              list) — the UI never hardcodes the language list, so a board that
              adds a language needs no WebUI change (issue #115) */}
          <Select label="Language" options={options} value={draft} onChange={(e) => setDraft(e.target.value)} />
          <EditActions dirty={dirty} ok={!!draft} busy={busy} saveLabel="Save display language"
            onSave={save} onCancel={() => edit.close()} />
        </React.Fragment>
      )}
    </Card>
  );
}

// What words the records a worker wrote for a conversation (ADR 0552 決定5), apart from display-time translation: it also runs on an English board.
// No provider is "do not write them".
function ConversationTextCard({ setting, say, onSaved, edit }: {
  setting: WireContract['GET /api/settings/conversation-text']['setting'];
  say: AppSay;
  onSaved: () => Promise<void> | void;
  edit: SettingsEditSlot;
}) {
  const { Card, FieldRow, Input, Select } = window.TidepoolDesignSystem_8a0ead;
  const id = 'board:conversation-text';
  const open = edit.isOpen(id);
  const asDraft = () => ({ on: setting !== null, model: setting?.model ?? 'sonnet', effort: setting ? setting.effort : 'low' });
  const [draft, setDraft] = React.useState(asDraft);
  const [busy, setBusy] = React.useState(false);
  const summary = (s: typeof setting) => (s ? [s.provider, s.model, s.effort ?? 'no effort'].join(' · ') : 'not written');
  const chosen = draft.on ? { provider: 'anthropic' as const, model: draft.model.trim(), effort: draft.effort } : null;
  const dirty = summary(chosen) !== summary(setting);
  const blank = TidepoolRules.whyBlank(draft.model);
  const effortReason = TidepoolRules.whyInvalidEffort('anthropic', draft.model.trim(), draft.effort);
  useDirtySignal(edit, open, dirty);

  const save = async () => {
    setBusy(true);
    try {
      const { setting: saved } = await api('POST /api/settings/conversation-text', { body: { setting: chosen } });
      say('success', 'conversation text saved', summary(saved));
      edit.close();
      await onSaved();
    } catch (err) {
      say('danger', 'conversation text save failed', String((err as Error).message || err));
    }
    setBusy(false);
  };

  return (
    <div data-testid="conversation-text">
      <Card style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <RecordCardHead editing={open} onEdit={() => edit.open(id, () => setDraft(asDraft()))}>
          <span style={settingsCardLabel}>conversation text</span>
        </RecordCardHead>
        {!open && <FieldRow label="written by" kind={setting ? 'mono' : 'unset'} value={summary(setting)} unsetLabel={summary(null)} />}
        {open && (
          <React.Fragment>
            <Select label="Provider" options={['anthropic', { value: '', label: 'none — leave the records as written' }]} value={draft.on ? 'anthropic' : ''} onChange={(e) => setDraft({ ...draft, on: e.target.value !== '' })} />
            {draft.on && <>
              <Input label="Model" error={blank} mono value={draft.model} onChange={(e) => setDraft({ ...draft, model: e.target.value })} placeholder="e.g. sonnet" />
              <TpEffortSelect provider="anthropic" model={draft.model.trim()} value={draft.effort} onChange={(effort) => setDraft({ ...draft, effort })} />
            </>}
            <p style={{ margin: 0, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
              rewrites what a worker recorded as chat in the display language, once its session ends. a session that ends while this is none keeps its records, even after you turn it back on.
            </p>
            <EditActions dirty={dirty} ok={!draft.on || (!blank && !effortReason)} busy={busy} saveLabel="Save conversation text"
              onSave={save} onCancel={() => edit.close()} />
          </React.Fragment>
        )}
      </Card>
    </div>
  );
}

// Quiet hours (issue #64) as a record card: start/end only — tz is shown but is
// only ever changed via POST /api/settings/timezone (ADR 0022), which this card
// never calls.
function QuietHoursCard({ start, end, tz, say, onSaved, edit }: {
  start: string;
  end: string;
  tz: string;
  say: AppSay;
  onSaved: () => Promise<void> | void;
  edit: SettingsEditSlot;
}) {
  const { Card, FieldRow, Input } = window.TidepoolDesignSystem_8a0ead;
  const id = 'board:quiet-hours';
  const open = edit.isOpen(id);
  const [draftStart, setDraftStart] = React.useState(start);
  const [draftEnd, setDraftEnd] = React.useState(end);
  const [busy, setBusy] = React.useState(false);
  const dirty = draftStart !== start || draftEnd !== end;
  const startReason = TidepoolRules.whyInvalidClockTime(draftStart);
  const endReason = TidepoolRules.whyInvalidClockTime(draftEnd);
  const ok = !startReason && !endReason;
  useDirtySignal(edit, open, dirty);

  const save = async () => {
    setBusy(true);
    try {
      const saved = await api('POST /api/settings/quiet-hours', { body: { start: draftStart, end: draftEnd } });
      say('success', 'quiet hours saved', `${saved.start}–${saved.end}`);
      edit.close();
      await onSaved();
    } catch (err) {
      say('danger', 'quiet hours save failed', String((err as Error).message || err));
    }
    setBusy(false);
  };

  return (
    <Card style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <RecordCardHead editing={open} onEdit={() => edit.open(id, () => { setDraftStart(start); setDraftEnd(end); })}>
        <span style={settingsCardLabel}>quiet hours</span>
      </RecordCardHead>
      <p style={{ margin: 0, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
        notifications wait until these hours end, except a question about a protected branch's CI,
        which is sent right away. a usage window that keeps your share only while you
        are awake also lets the board work ahead during them.
      </p>
      {!open && (
        <React.Fragment>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <FieldRow label="start" kind="mono" value={start} />
            <FieldRow label="end" kind="mono" value={end} />
          </div>
          <FieldRow label="timezone" kind={tz ? 'mono' : 'unset'} value={tz} unsetLabel="unset" />
        </React.Fragment>
      )}
      {open && (
        <React.Fragment>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <Input label="Start" error={startReason} mono value={draftStart} onChange={(e) => setDraftStart(e.target.value)} placeholder="HH:MM" />
            <Input label="End" error={endReason} mono value={draftEnd} onChange={(e) => setDraftEnd(e.target.value)} placeholder="HH:MM" />
          </div>
          <p style={{ margin: 0, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
            start after end wraps past midnight (e.g. 23:00–07:00) — that's valid, not an error.
            timezone: {tz || 'unset'} — change it from the timezone setting, not here.
          </p>
          <EditActions dirty={dirty} ok={ok} busy={busy} saveLabel="Save quiet hours"
            onSave={save} onCancel={() => edit.close()} />
        </React.Fragment>
      )}
    </Card>
  );
}

// Pace (issue #126 / ADR 0030, issue #5184 / ADR 0532) as a record card: when
// the human's share of each short window is kept, and how large the share of
// every window is, in points behind the elapsed-time pace.
function PaceCard({ offsets, shares, quietHours, say, onSaved, edit }: {
  offsets: WireContract['GET /api/settings/provider-pace-offsets']['offsets'];
  shares: WireContract['GET /api/settings/human-shares']['shares'];
  /** null なら読めていない。 */
  quietHours: { start: string; end: string } | null;
  say: AppSay;
  onSaved: () => Promise<void> | void;
  edit: SettingsEditSlot;
}) {
  const { Card, FieldRow, Input } = window.TidepoolDesignSystem_8a0ead;
  type Kept = (typeof shares)[number]['kept'];
  const id = 'board:provider-pace-offsets';
  const open = edit.isOpen(id);
  const keyOf = (value: { provider: string; window: string }) => `${value.provider}:${value.window}`;
  // 下書きは入力欄の文字列だが、初期値はサーバの数値のまま —— 比較も検査も String() を通す
  const offsetDraft = (): Record<string, string | number> => Object.fromEntries(offsets.map((value) => [keyOf(value), value.offset]));
  const keptDraft = (): Record<string, Kept> => Object.fromEntries(shares.map((share) => [keyOf(share), share.kept]));
  const [draft, setDraft] = React.useState(offsetDraft);
  const [kept, setKept] = React.useState(keptDraft);
  const [busy, setBusy] = React.useState(false);
  const changedOffsets = offsets.filter((value) => String(draft[keyOf(value)]) !== String(value.offset));
  const changedShares = shares.filter((share) => kept[keyOf(share)] !== share.kept);
  const dirty = changedOffsets.length + changedShares.length > 0;
  const offsetReason = (key: string) => TidepoolRules.whyInvalidOffset(readNumericDraft(draft[key]));
  const ok = offsets.every((value) => !offsetReason(keyOf(value)));
  useDirtySignal(edit, open, dirty);

  const says: Record<Kept, string> = {
    always: 'the board holds this window at its pace line day and night. a task that is already running may still go past it.',
    awake: quietHours && quietHours.start === quietHours.end
      ? 'quiet hours start and end at the same time, so there are none and this works like always.'
      : `in quiet hours${quietHours ? ` (${quietHours.start}–${quietHours.end})` : ''} the board starts work up to where the pace line will be when they end, or up to 100% if the window resets before that. a task that is still running then may eat into your share.`,
    never: 'the board may use the whole window, so your own sessions can hit the limit until it resets. the longer window still holds its pace line.',
  };
  const note = (text: string) => <p style={{ margin: 0, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>{text}</p>;

  const save = async () => {
    setBusy(true);
    try {
      // 全部の答えを待つ —— 失敗した時も、読み直しが残りの保存を追い越さない
      const results = await Promise.allSettled([
        ...changedOffsets.map(({ provider, window }) => api('/api/settings/provider-pace-offsets', {
          provider, window, offset: readNumericDraft(draft[keyOf({ provider, window })]),
        })),
        ...changedShares.map(({ provider, window }) => api('POST /api/settings/human-shares', {
          body: { provider, window, kept: kept[keyOf({ provider, window })] },
        })),
      ]);
      const failed = results.find((result) => result.status === 'rejected');
      if (failed) throw failed.reason;
      const changed = new Set([...changedOffsets, ...changedShares].map(keyOf)).size;
      say('success', 'provider pace saved', `${changed} window${changed === 1 ? '' : 's'} updated`);
      edit.close();
      await onSaved();
    } catch (err) {
      say('danger', 'provider pace save failed', String((err as Error).message || err));
      // 保存された分と比べ直す。編集は開いたままで、下書きも残る
      await onSaved();
    }
    setBusy(false);
  };

  return (
    <Card style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <RecordCardHead editing={open} onEdit={() => edit.open(id, () => { setDraft(offsetDraft()); setKept(keptDraft()); })}>
        <span style={settingsCardLabel}>provider pace</span>
      </RecordCardHead>
      {shares.map((share) => {
        const key = keyOf(share);
        const label = `keep my share of ${share.provider} ${share.window}`;
        if (!open) return <div key={key}><FieldRow label={label} kind="mono" value={share.kept} />{note(says[share.kept])}</div>;
        return (
          <div key={key} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <span style={{ fontSize: 'var(--text-sm)', fontWeight: 'var(--weight-medium)', color: 'var(--text-body)' }}>{label}</span>
            <div role="group" aria-label={label} style={{ display: 'flex', gap: 4 }}>
              {(Object.keys(says) as Kept[]).map((value) => {
                const on = kept[key] === value;
                return (
                  <button key={value} type="button" aria-pressed={on} onClick={() => setKept({ ...kept, [key]: value })}
                    style={{
                      flex: 1, minHeight: 38, cursor: 'pointer', borderRadius: 'var(--radius-sm)',
                      border: `1px solid ${on ? 'var(--tide-5)' : 'var(--border-default)'}`,
                      fontFamily: 'var(--font-mono)', fontSize: 'var(--text-sm)',
                      background: on ? 'var(--tide-5)' : 'var(--surface-card)', color: on ? '#fff' : 'var(--text-body)',
                    }}>
                    {value}
                  </button>
                );
              })}
            </div>
            {note(says[kept[key]!])}
          </div>
        );
      })}
      {!open && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', gap: 12 }}>
          {offsets.map((value) => (
            <FieldRow key={keyOf(value)} label={`${value.provider} · ${value.window}`} kind="mono" value={`${value.offset} pt`} />
          ))}
        </div>
      )}
      {open && (
        <React.Fragment>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 12 }}>
            {offsets.map((value) => {
              const key = keyOf(value);
              return <Input key={key} error={offsetReason(key)} label={`${value.provider} · ${value.window}`} mono value={String(draft[key])}
                onChange={(e) => setDraft({ ...draft, [key]: e.target.value })} placeholder={String(value.offset)} />;
            })}
          </div>
          <p style={{ margin: 0, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
            your reserved share of each usage window, in points (0–100). while your share is kept, the
            board stays this far behind the elapsed-time pace, leaving that slice for your own sessions.
          </p>
          <EditActions dirty={dirty} ok={ok} busy={busy} saveLabel="Save provider pace"
            onSave={save} onCancel={() => edit.close()} />
        </React.Fragment>
      )}
    </Card>
  );
}

// Memory (issue #592 / spec #586 C) as a record card: the token cap on the
// memory section injected into a worker at spawn.
function MemorySettingsCard({ settings, say, onSaved, edit }: {
  settings: WireContract['GET /api/settings/memory'];
  say: AppSay;
  onSaved: () => Promise<void> | void;
  edit: SettingsEditSlot;
}) {
  const { Card, FieldRow, Input } = window.TidepoolDesignSystem_8a0ead;
  const id = 'board:memory';
  const open = edit.isOpen(id);
  const cap = String(settings.injection_token_cap);
  const [draft, setDraft] = React.useState(cap);
  const [busy, setBusy] = React.useState(false);
  const dirty = draft.trim() !== cap;
  const reason = TidepoolRules.whyNotPositiveInteger(readNumericDraft(draft));
  const ok = !reason;
  useDirtySignal(edit, open, dirty);

  const save = async () => {
    setBusy(true);
    try {
      const saved = await api('POST /api/settings/memory', { body: { injection_token_cap: readNumericDraft(draft) } });
      say('success', 'memory settings saved', `${saved.injection_token_cap} tokens`);
      edit.close();
      await onSaved();
    } catch (err) {
      say('danger', 'memory settings save failed', String((err as Error).message || err));
    }
    setBusy(false);
  };

  return (
    <Card style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <RecordCardHead editing={open} onEdit={() => edit.open(id, () => setDraft(cap))}>
        <span style={settingsCardLabel}>memory</span>
      </RecordCardHead>
      {!open && <FieldRow label="injection cap" kind="mono" value={`${cap} tokens`} />}
      {open && (
        <React.Fragment>
          <Input label="Injection cap (tokens)" error={reason} mono value={draft} onChange={(e) => setDraft(e.target.value)} placeholder={cap} />
          <p style={{ margin: 0, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
            the most memory a worker is handed at spawn. past the cap, entry text is dropped first, then the index gets shallower, then relevant entries go one at a time from the bottom.
          </p>
          <EditActions dirty={dirty} ok={ok} busy={busy} saveLabel="Save memory settings"
            onSave={save} onCancel={() => edit.close()} />
        </React.Fragment>
      )}
    </Card>
  );
}

// the unreadable face, said the same way on the card and on the Settings index Board row (issue #1663)
const haltedRefiresUnavailable = 'halted refires unavailable';
const cutReadsUnavailable = 'cut reads unavailable';
// issue #1686: the editable settings cards' reads, in card order
const displayLanguageUnavailable = 'display language unavailable';
const conversationTextUnavailable = 'conversation text unavailable';
const quietHoursUnavailable = 'quiet hours unavailable';
const providerPaceUnavailable = 'provider pace unavailable';
const executionSettingsUnavailable = 'execution settings unavailable';
const memorySettingsUnavailable = 'memory unavailable';
const metaReviewUnavailable = 'meta-review unavailable';
// issue #1761: the read-only `board state` cards' reads
const githubLoginUnavailable = 'github login unavailable';
const translationSpendUnavailable = 'translation spend unavailable';

// An editable settings card whose read failed (issue #1686): it keeps its title and says so, with no Edit — the same
// face as HaltedRefiresCard / ResponseFloorsCard, not a toast that is gone before anyone looks.
function UnavailableSettingsCard({ title, says }: { title: string; says: string }) {
  const { Card, FieldRow } = window.TidepoolDesignSystem_8a0ead;
  return (
    <Card style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <span style={settingsCardLabel}>{title}</span>
      <FieldRow label="settings" kind="unset" unsetLabel={says} />
    </Card>
  );
}

// Halted refires (ADR 0164 決定5 / ADR 0172 決定3): retrospective Board calls (allocation review, attribution,
// Behavior candidate drafting) the board stopped refiring after 3 failed calls. Retry fires it again (3 more
// tries); Dismiss closes it for good. Sits next to the judgement tier those calls run on; hidden while
// nothing is halted. `rows` null means the read failed: the card stays and says so (issue #1663).
function HaltedRefiresCard({ rows, say, onChanged }: {
  rows: WireContract['GET /api/settings/execution/halted-refires']['halted'] | null;
  say: AppSay;
  onChanged: () => Promise<void>;
}) {
  const { Button, Card, FieldRow } = window.TidepoolDesignSystem_8a0ead;
  const [busy, setBusy] = React.useState(false);
  const act = async (row: NonNullable<typeof rows>[number], verb: 'retry' | 'dismiss') => {
    setBusy(true);
    try {
      await api(`/api/settings/execution/halted-refires/${row.refire}/${row.target}/${verb}`, {});
      say('success', verb === 'retry' ? 'refire retried' : 'refire dismissed', row.task.title);
      await onChanged();
    } catch (err) {
      say('danger', `${verb} failed`, String((err as Error).message || err));
    }
    setBusy(false);
  };
  if (rows?.length === 0) return null;
  const muted = { margin: 0, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' };
  return (
    <Card style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <span style={settingsCardLabel}>halted refires</span>
      {rows ? (
        <React.Fragment>
          <p style={muted}>retrospective Board calls (allocation review, attribution, drafting) the board stopped retrying after 3 failed calls. retry to fire again, dismiss to never fire it.</p>
          {rows.map((row) => (
            <div key={`${row.refire}:${row.target}`} style={{ display: 'flex', flexDirection: 'column', gap: 4, borderTop: '1px solid var(--border-default)', paddingTop: 10 }}>
              {row.refire === 'allocation' ? (
                <p style={{ ...muted, fontFamily: 'var(--font-mono)' }}>allocation review · {row.review.title} · {row.task.title}</p>
              ) : 'stop' in row ? (
                <React.Fragment>
                  <p style={{ ...muted, fontFamily: 'var(--font-mono)' }}>
                    {row.refire === 'draft' ? `behavior draft · stop · ${row.task.title} · ${row.cause} · ${row.round}` : `stop attribution · stop #${row.target} · ${row.task.title}`}
                  </p>
                  <p style={{ margin: 0, fontSize: 'var(--text-sm)' }}>{row.stop.reason}</p>
                </React.Fragment>
              ) : (
                <React.Fragment>
                  <p style={{ ...muted, fontFamily: 'var(--font-mono)' }}>
                    {row.refire === 'draft' ? 'behavior draft' : `second-round attribution · objection #${row.target}`} · entry #{row.entry.id} · {row.task.title} · {row.cause ?? 'unattributed'} · {row.round}
                  </p>
                  <p style={{ margin: 0, fontSize: 'var(--text-sm)' }}>{row.entry.text}</p>
                </React.Fragment>
              )}
              <p style={muted}>last failure {new Date(row.last_failure.at).toLocaleString()}: {row.last_failure.reason}</p>
              <div style={{ display: 'flex', gap: 8 }}>
                <Button variant="secondary" size="sm" disabled={busy} onClick={() => act(row, 'retry')}>Retry</Button>
                <Button variant="ghost" size="sm" disabled={busy} onClick={() => act(row, 'dismiss')}>Dismiss</Button>
              </div>
            </div>
          ))}
        </React.Fragment>
      ) : (
        <FieldRow label="refires" kind="unset" unsetLabel={haltedRefiresUnavailable} />
      )}
    </Card>
  );
}

// Response-budget floor records (ADR 0219): one row per (surface, verb) a read was cut on. No remove action:
// removing a row changes nothing on the board, and whether a fix landed reads from "last" no longer moving.
// Hidden while there are no records; `rows` null means the read failed, and the card stays to say so (issue #1663).
function ResponseFloorsCard({ rows }: { rows: WireContract['GET /api/settings/response-floors']['floors'] | null }) {
  const { Card, FieldRow } = window.TidepoolDesignSystem_8a0ead;
  if (rows?.length === 0) return null;
  const muted = { margin: 0, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' };
  return (
    <Card style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <span style={settingsCardLabel}>reads cut at the response budget</span>
      {rows ? (
        <React.Fragment>
          <p style={muted}>these reads returned more than the response budget, so the board cut the response and the reader got an incomplete body. this is a tidepool defect: report it so the read can be fixed.</p>
          {rows.map((row) => (
            <p key={`${row.surface}:${row.verb}`} style={{ ...muted, fontFamily: 'var(--font-mono)', borderTop: '1px solid var(--border-default)', paddingTop: 10 }}>
              {row.surface} · {row.verb} · {row.count}× · up to {row.max_bytes} bytes · last {new Date(row.last_at).toLocaleString()}{row.last_task_id && ` · task ${row.last_task_id}`}
            </p>
          ))}
        </React.Fragment>
      ) : (
        <FieldRow label="reads" kind="unset" unsetLabel={cutReadsUnavailable} />
      )}
    </Card>
  );
}

// Meta-review (issue #924) as a record card: the one period shared by every
// subject's periodic meta-review (memory and routing), and per subject where its
// meta-reviews stand: the period only counts from the first one, which the human
// starts here once the material looks enough to judge from (ADR 0300).
function MetaReviewSettingsCard({ settings, status, say, onSaved, edit }: {
  settings: WireContract['GET /api/settings/meta-review'];
  status: WireContract['GET /api/settings/meta-review/status'];
  say: AppSay;
  onSaved: () => Promise<void> | void;
  edit: SettingsEditSlot;
}) {
  const { Button, Card, FieldRow, Input } = window.TidepoolDesignSystem_8a0ead;
  const id = 'board:meta-review';
  const open = edit.isOpen(id);
  const period = String(settings.period_days);
  const [draft, setDraft] = React.useState(period);
  const [busy, setBusy] = React.useState(false);
  const dirty = draft.trim() !== period;
  const reason = TidepoolRules.whyNotPositiveInteger(readNumericDraft(draft));
  const ok = !reason;
  useDirtySignal(edit, open, dirty);

  const save = async () => {
    setBusy(true);
    try {
      const saved = await api('POST /api/settings/meta-review', { body: { period_days: readNumericDraft(draft) } });
      say('success', 'meta-review settings saved', `every ${saved.period_days} days`);
      edit.close();
      await onSaved();
    } catch (err) {
      say('danger', 'meta-review settings save failed', String((err as Error).message || err));
    }
    setBusy(false);
  };
  const startFirst = async (subject: keyof typeof status) => {
    setBusy(true);
    try {
      await api('POST /api/settings/meta-review/first', { body: { subject } });
      say('success', `first ${subject} meta-review started`, 'the period counts from it');
      await onSaved();
    } catch (err) {
      say('danger', `first ${subject} meta-review not started`, String((err as Error).message || err));
    }
    setBusy(false);
  };
  const muted = { margin: 0, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' };

  return (
    <Card style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <RecordCardHead editing={open} onEdit={() => edit.open(id, () => setDraft(period))}>
        <span style={settingsCardLabel}>meta-review</span>
      </RecordCardHead>
      {!open && <FieldRow label="period" kind="mono" value={`${period} days`} />}
      {!open && (Object.keys(status) as Array<keyof typeof status>).map((subject) => {
        const row = status[subject];
        return row.first_review === 'not_started' ? (
          <div key={subject} style={{ display: 'flex', flexDirection: 'column', gap: 4, borderTop: '1px solid var(--border-default)', paddingTop: 10 }}>
            <FieldRow label={subject} kind="mono" value={`first not started · ${row.material} material${row.first_material_at ? ` since ${new Date(row.first_material_at).toLocaleString()}` : ''}`} />
            <p style={muted}>the period only registers this subject's meta-reviews after its first one. start it once the material looks enough to judge from.</p>
            <div>
              <Button variant="secondary" size="sm" disabled={busy || row.material === 0} onClick={() => startFirst(subject)}>Start first {subject} meta-review</Button>
            </div>
          </div>
        ) : (
          <FieldRow key={subject} label={subject} kind="mono"
            value={`last ${new Date(row.last_registered_at).toLocaleString()} · next from ${new Date(row.next_earliest_at).toLocaleString()} · ${row.material_since} events since`} />
        );
      })}
      {open && (
        <React.Fragment>
          <Input label="Period (days)" error={reason} mono value={draft} onChange={(e) => setDraft(e.target.value)} placeholder={period} />
          <p style={muted}>
            the fewest days between two meta-reviews of the same subject (memory or routing). once past it, the board registers the next one as soon as there is something new to review.
          </p>
          <EditActions dirty={dirty} ok={ok} busy={busy} saveLabel="Save meta-review settings"
            onSave={save} onCancel={() => edit.close()} />
        </React.Fragment>
      )}
    </Card>
  );
}

// Memory entries (spec #586 F / issue #593): the human reads, writes, moves and
// invalidates board memory here. Entries without an original are agent-written
// and get a display-language translation through the shared translate pacer;
// a failed or throttled one just stays untranslated. There is no approve action
// (ADR 0152): a behavior the human writes or edits here is approved on write, and
// an AI-drafted candidate is approved only through its proposal question.
// The case picker (#953 / ADR 0153 決定3): pick a conversation, narrowed to the workspace, then "this entry" (a record a
// human can object to, the cases citedEpisode takes) or "this session" in it; the picked case renders in place, and a
// text selection inside one of its fields reports `{ field, quote }` through `onQuote`. Without `onChange`
// the case is fixed: an amended exemplar candidate keeps its source (#950).
type TpMemoryAnchor = NonNullable<WireContract['GET /api/settings/memory/entries']['entries'][number]['annotations']>[number]['anchor'];
/** an exemplar annotation being written: `back` is its back-translation, held only for rereading (ADR 0015) */
/** `copiedEnglish` is the English text an Edit copied the annotation with (ADR 0223 決定3) */
type TpDraftAnnotation = { anchor: TpMemoryAnchor; polarity: '' | 'imitate' | 'avoid'; text: string; original: string; back: string | null; copiedEnglish?: string };
function MemoryCasePicker({ workspace, value, onChange, onQuote }: {
  workspace: string;
  value: number | null;
  onChange?: (eventId: number | null) => void;
  onQuote?: (anchor: Exclude<TpMemoryAnchor, 'whole'>) => void;
}) {
  const { Button } = window.TidepoolDesignSystem_8a0ead;
  const muted = { margin: 0, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' };
  const [conversations, setConversations] = React.useState<TpConversationSummary[] | string | null>(null); // string → load error
  const [opened, setOpened] = React.useState<string | null>(null);
  const [conversation, setConversation] = React.useState<TpConversation | string | null>(null);
  const [rendered, setRendered] = React.useState<WireContract['GET /api/settings/memory/cases/:event_id'] | string | null>(null);
  React.useEffect(() => {
    // a fixed case never shows the list to pick from
    if (!onChange) return;
    api('GET /api/conversations').then((listed) => setConversations(listed.conversations)).catch((err) => setConversations(String(err.message || err)));
  }, []);
  React.useEffect(() => {
    setConversation(null);
    if (opened === null) return;
    let left = false;
    const show = (read: TpConversation | string) => { if (!left) setConversation(read); };
    api('GET /api/conversations/:id', { params: { id: opened } }).then(show).catch((err) => show(String(err.message || err)));
    return () => { left = true; };
  }, [opened]);
  React.useEffect(() => {
    setRendered(null);
    if (value !== null) {
      api('GET /api/settings/memory/cases/:event_id', { params: { event_id: String(value) } })
        .then(setRendered).catch((err) => setRendered(String(err.message || err)));
    }
  }, [value]);
  const caseBox = React.useRef<HTMLDivElement>(null);
  const quoteTo = React.useRef(onQuote);
  quoteTo.current = onQuote;
  React.useEffect(() => {
    // selectionchange, not mouseup: keyboard selection counts too. A quote is one field item's verbatim text
    const onSelection = () => {
      const selection = document.getSelection();
      const quote = selection?.toString() ?? '';
      const fieldOf = (node: Node | null | undefined) => (node instanceof Element ? node : node?.parentElement)?.closest<HTMLElement>('[data-field]');
      const field = fieldOf(selection?.anchorNode);
      if (TidepoolRules.whyBlank(quote) || !field || field !== fieldOf(selection?.focusNode) || !caseBox.current?.contains(field)) return;
      quoteTo.current?.({ field: field.dataset.field as Exclude<TpMemoryAnchor, 'whole'>['field'], quote });
    };
    document.addEventListener('selectionchange', onSelection);
    return () => document.removeEventListener('selectionchange', onSelection);
  }, []);

  if (value !== null) {
    // array fields render one element per item
    const fields: [string, string[]][] = rendered === null || typeof rendered === 'string' ? []
      : [...(rendered.decision === undefined ? [] : [['decision', [rendered.decision]], ['steering', rendered.steering]] as [string, string[]][]), ['task_log', rendered.task_log]];
    return (
      <div ref={caseBox} data-testid="memory-case" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={muted}>case: event #{value}</span>
          {onChange && <Button variant="ghost" size="sm" onClick={() => onChange(null)}>Pick another</Button>}
        </div>
        {rendered === null && <p style={muted}>loading…</p>}
        {typeof rendered === 'string' && <p style={muted}>{rendered}</p>}
        {fields.map(([name, texts]) => texts.map((text, i) => (
          <div key={`${name}-${i}`}>
            <span style={muted}>{name}</span>
            <pre data-field={name} style={{ margin: 0, whiteSpace: 'pre-wrap', fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', lineHeight: 1.6 }}>{text}</pre>
          </div>
        )))}
      </div>
    );
  }
  const shown = Array.isArray(conversations) ? conversations.filter((c) => !workspace || c.workspace === workspace) : [];
  const picked = shown.find(({ id }) => id === opened);
  const fetched = picked ? conversation : conversations; // string → load error
  const citable = typeof conversation === 'string' || !conversation ? [] : conversation.entries.flatMap((e) => ('objections' in e ? [e] : []));
  return (
    <div data-testid="memory-case-picker" style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 360, overflowY: 'auto' }}>
      {picked && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={{ ...muted, flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>{picked.title}</span>
          <Button variant="ghost" size="sm" onClick={() => setOpened(null)}>Pick another conversation</Button>
        </div>
      )}
      {fetched === null && <p style={muted}>loading…</p>}
      {typeof fetched === 'string' && <p style={muted}>{fetched}</p>}
      {Array.isArray(conversations) && shown.length === 0 && <p style={muted}>no conversations</p>}
      {!picked && shown.length > 0 && <TpConversationRows conversations={shown} onOpen={setOpened} />}
      {picked && conversation !== null && typeof conversation !== 'string' && citable.length === 0 && <p style={muted}>no entry to cite in this conversation</p>}
      {picked && conversation !== null && typeof conversation !== 'string' && citable.map((e) => (
        <div key={e.id} data-testid={`memory-case-row-${e.id}`}>
          <TpEntryAuthor entry={e} taskTitle={conversation.tasks.find(({ id }) => id === e.task_id)?.title} style={{ marginTop: 6 }} />
          {/* scroll only, not the MemoryCard focus: that one fires once per visit, and the draft stays as it is */}
          <TpEntryRow entry={e} kindLabel style={{ padding: '4px 0' }}
            onOpenMemoryEntry={(id) => document.querySelector(`[data-testid="memory-entry-${id}"]`)?.scrollIntoView({ block: 'center' })} />
          <div style={{ display: 'flex', gap: 8 }}>
            <Button variant="ghost" size="sm" onClick={() => onChange?.(e.id)}>This entry</Button>
            {e.worker_spawned_event_id !== null && <Button variant="ghost" size="sm" onClick={() => onChange?.(e.worker_spawned_event_id)}>This session</Button>}
          </div>
        </div>
      ))}
    </div>
  );
}

/** the annotations as the board takes them: trimmed text, and an original only when written */
const annotationsToSend = (annotations: TpDraftAnnotation[]) =>
  annotations.map(({ anchor, polarity, text, original }) => ({ anchor, polarity, text: text.trim(), ...(original.trim() ? { original: original.trim() } : {}) }));

// The exemplar's case and annotation rows, shared by the settings write (#949) and the proposal question's
// amendment (#950). A selection in the case anchors the current annotation (the last one added or focused,
// clamped after a removal) and starts one when there is none yet. `onChange` takes an updater so a burst of
// selectionchange events never works from a stale list. Without `translate` (an English board) there is no original.
function MemoryExemplarAnnotations({ workspace, source, onSource, annotations, copied = [], onChange, language, translate, onError, busy, setBusy }: {
  workspace: string;
  source: number | null;
  /** absent: the case is fixed */
  onSource?: (eventId: number | null) => void;
  annotations: TpDraftAnnotation[];
  /** the originals of the annotations an Edit copied: an original left as copied keeps its language (ADR 0230 決定4) */
  copied?: Array<{ text: string; language: string } | null | undefined>;
  onChange: (update: (annotations: TpDraftAnnotation[]) => TpDraftAnnotation[]) => void;
  language?: string;
  translate?: TpTranslateFn;
  onError: (message: string) => void;
  /** the holder's busy flag: a translation here and the holder's save wait on each other */
  busy: boolean;
  setBusy: (busy: boolean) => void;
}) {
  const { Button, Input, Select } = window.TidepoolDesignSystem_8a0ead;
  const muted = { margin: 0, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' };
  const [current, setCurrent] = React.useState(0);
  const blank: TpDraftAnnotation = { anchor: 'whole', polarity: '', text: '', original: '', back: null };
  const set = (i: number, patch: Partial<TpDraftAnnotation>) => onChange((list) => list.map((a, j) => (j === i ? { ...a, ...patch } : a)));
  const quote = (anchor: TpMemoryAnchor) => onChange((list) =>
    list.length === 0 ? [{ ...blank, anchor }] : list.map((a, j) => (j === Math.min(current, list.length - 1) ? { ...a, anchor } : a)));
  const translateOne = async (i: number, toEnglish: boolean) => {
    setBusy(true);
    try {
      const a = annotations[i]!;
      const { english, back } = await translateMemoryWording(translate!, { text: a.text }, toEnglish ? { text: a.original } : null);
      set(i, { text: english.text!, back: back.text! });
    } catch (err) {
      onError(String((err as Error).message || err));
    }
    setBusy(false);
  };
  return (
    <React.Fragment>
      <span style={muted}>{onSource ? 'case — pick one, then select text in it to anchor the current annotation' : 'case — select text in it to anchor the current annotation'}</span>
      <MemoryCasePicker workspace={workspace} value={source} onQuote={quote}
        onChange={onSource && ((picked) => { onSource(picked); onChange((list) => list.map((a) => ({ ...a, anchor: 'whole' }))); })} />
      {annotations.map((a, i) => (
        <div key={i} data-testid={`exemplar-annotation-${i}`} onFocus={() => setCurrent(i)}
          style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingLeft: 8, borderLeft: `2px solid ${i === current ? 'var(--tide-4)' : 'var(--border-default)'}` }}>
          <p style={muted} data-testid="exemplar-anchor">
            anchor: {a.anchor === 'whole' ? 'whole' : `${a.anchor.field} “${a.anchor.quote}”`}
            {a.anchor !== 'whole' && <Button variant="ghost" size="sm" onClick={() => set(i, { anchor: 'whole' })}>Use whole</Button>}
          </p>
          <Select label="Polarity" value={a.polarity} onChange={(e) => set(i, { polarity: e.target.value as TpDraftAnnotation['polarity'] })}
            options={[{ value: '', label: 'choose…' }, 'imitate', 'avoid']} />
          {translate && (
            <React.Fragment>
              <Input label={language ? `Original (${TidepoolRules.copiedOriginalLanguage({ text: a.original }, copied, language)})` : 'Original'} multiline rows={2} value={a.original} onChange={(e) => set(i, { original: e.target.value })} />
              <Button variant="secondary" size="sm" disabled={busy || !!TidepoolRules.whyBlank(a.original)} onClick={() => translateOne(i, true)}>Translate</Button>
            </React.Fragment>
          )}
          <Input label="Annotation (English)" multiline rows={2} value={a.text} onChange={(e) => set(i, { text: e.target.value, back: null })} />
          {translate && (
            <Button variant="secondary" size="sm" disabled={busy || !!TidepoolRules.whyBlank(a.text)} onClick={() => translateOne(i, false)}>Back-translate</Button>
          )}
          {a.back && <p style={muted}>back{language ? ` in ${language}` : ''}: {a.back}</p>}
          <Button variant="ghost" size="sm" onClick={() => onChange((list) => list.filter((_, j) => j !== i))}>Remove annotation</Button>
        </div>
      ))}
      <Button variant="ghost" size="sm" onClick={() => { setCurrent(annotations.length); onChange((list) => [...list, blank]); }}>Add annotation</Button>
    </React.Fragment>
  );
}

const MEMORY_KINDS = ['knowledge', 'behavior', 'definition', 'exemplar'];
// invalidation only drops: a replacement is a fold, a change of place is a move (ADR 0161 決定4)
const MEMORY_INVALIDATION_REASONS = ['capability', 'environment', 'requirement_change'];
type TpMemoryEntry = WireContract['GET /api/settings/memory/entries']['entries'][number];
// who invalidated it (ADR 0159): a human answering a proposal question, a meta-review writing, or a direct invalidation
const invalidatedBy = (by: TpMemoryEntry['invalidated_by']) =>
  !by ? '' : ` by ${'question_id' in by ? `answer to ${by.question_id}` : 'activity' in by ? by.activity : by.worker}`;
// the references the server marked orphaned (ADR 0173 決定5)
const deadRefs = ({ orphaned, addressee, scope }: TpMemoryEntry) => ({
  addressee: orphaned === 'addressee' || orphaned === 'both' ? addressee : null,
  workspace: orphaned === 'scope' || orphaned === 'both' ? scope : null,
});
// a name picker keeps its current value visible; a dead one (ADR 0173 決定3) is shown but not offered, so the human
// picks a live name, or every agent / board-wide, before submitting
const offerNames = (names: string[], current: string, dead: string | null) =>
  [...new Set([...names, ...(current ? [current] : [])])].map((name) => (name === dead ? { value: name, label: `${name} (not registered)`, disabled: true } : name));
// the kinds a new entry may be to supersede every one of these (ADR 0161 決定1): behavior ↔ exemplar, the others only their own
const successorKinds = (kinds: string[]) =>
  kinds.every((k) => k === 'behavior' || k === 'exemplar') ? ['behavior', 'exemplar'] : new Set(kinds).size === 1 ? [kinds[0]!] : [];
// the case a successor keeps when no source is sent: the one event source every replaced entry shares, never an
// entry's own creation event (ADR 0162 決定3)
const sharedCase = ([head, ...rest]: TpMemoryEntry[]) =>
  head && head.source.kind === 'event' && head.source.ref !== head.id && rest.every((e) => e.source.kind === 'event' && e.source.ref === head.source.ref)
    ? head.source.ref : null;

type TpOneTreeKey = Extract<keyof WireContract, `POST /api/settings/memory/${string} 409`>;
type TpOneTreePair = WireContract[TpOneTreeKey]['pairs'][number];
/** one path's row of the blocking panel: the existing workspace definitions named there */
type TpBlockingRow = { path: string; defs: { id: number; scope: string; entry: TpMemoryEntry | undefined }[] };

// the definitions blocking a whole-board entry (ADR 0221): one row per path, the shallowest first; a row waits until every
// row above it is resolved (its definitions invalidated, as the reloaded list shows) and offers three exits, none the default
function OneTreePanel({ pairs, entries, translations, busy, onWiden, onWrite, onRename, onClose }: {
  pairs: TpOneTreePair[];
  entries: TpMemoryEntry[];
  translations: Record<number, { title?: string; text?: string }>;
  busy: boolean;
  onWiden: (row: TpBlockingRow, entry: TpMemoryEntry) => void;
  onWrite: (row: TpBlockingRow) => void;
  onRename: (scope: string, path: string) => void;
  onClose: () => void;
}) {
  const { Button } = window.TidepoolDesignSystem_8a0ead;
  const muted = { margin: 0, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' };
  const rows: TpBlockingRow[] = [];
  for (const { definition: { id, existing, path, scope } } of pairs) {
    if (!existing || id === null) continue;
    const row = rows.find((r) => r.path === path) ?? rows[rows.push({ path, defs: [] }) - 1]!;
    if (!row.defs.some((d) => d.id === id)) row.defs.push({ id, scope, entry: entries.find((e) => e.id === id) });
  }
  rows.sort((a, b) => a.path.split('/').length - b.path.split('/').length);
  const resolved = (row: TpBlockingRow) => row.defs.every((d) => d.entry?.invalidation_reason);
  return (
    <div data-testid="memory-blocking" style={{ display: 'flex', flexDirection: 'column', gap: 8, border: '1px solid var(--border-default)', borderRadius: 6, padding: 10 }}>
      <p style={muted}>
        a whole-board entry cannot sit at or under a path a workspace defines. For each path, top first: widen a definition
        board-wide as it is, write a board-wide wording that replaces it, or rename the workspace's branch — then try again. Or close this and change your path.
      </p>
      {rows.map((row) => {
        const waiting = rows.some((above) => row.path.startsWith(`${above.path}/`) && !resolved(above));
        const done = resolved(row);
        return (
          <div key={row.path} data-testid={`memory-blocking-${row.path}`} style={{ display: 'flex', flexDirection: 'column', gap: 4, borderTop: '1px solid var(--border-default)', paddingTop: 8 }}>
            <p style={{ ...muted, fontFamily: 'var(--font-mono)' }}>{row.path}{done ? ' · resolved' : waiting ? ' · resolve the path above first' : ''}</p>
            {row.defs.length > 1 && !done && <p style={muted}>defined by {row.defs.length} workspaces: widening one wording replaces them all</p>}
            {row.defs.map(({ id, scope, entry }) => {
              const shown = entry?.original ?? translations[id];
              return (
                <div key={id} style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                  <p style={{ ...muted, fontFamily: 'var(--font-mono)' }}>#{id} · {scope}</p>
                  {entry && <p style={{ margin: 0, fontSize: 'var(--text-sm)' }}>{entry.text}</p>}
                  {shown?.text && <p style={muted}>{entry?.original ? 'original' : 'translation'}: {shown.text}</p>}
                  {!done && entry && (
                    <div style={{ display: 'flex', gap: 8 }}>
                      <Button variant="secondary" size="sm" disabled={busy || waiting} onClick={() => onWiden(row, entry)}>Widen board-wide</Button>
                      <Button variant="secondary" size="sm" disabled={busy || waiting} onClick={() => onRename(scope, row.path)}>Rename {scope}'s branch</Button>
                    </div>
                  )}
                </div>
              );
            })}
            {!done && <div><Button variant="secondary" size="sm" disabled={busy || waiting} onClick={() => onWrite(row)}>Write a board-wide wording</Button></div>}
          </div>
        );
      })}
      <div><Button variant="ghost" size="sm" disabled={busy} onClick={onClose}>Close</Button></div>
    </div>
  );
}

function MemoryEntriesCard({ workspaceNames, agentNames, language, say, edit, focus }: {
  workspaceNames: string[];
  agentNames: string[];
  language: string;
  say: AppSay;
  edit: SettingsEditSlot;
  /** an entry id to scroll to once the list is in (a memory attribution's link, ADR 0166 決定6) */
  focus: number | null;
}) {
  const { Button, Card, Checkbox, Input, Select } = window.TidepoolDesignSystem_8a0ead;
  const [filter, setFilter] = React.useState({ workspace: '', kind: '', state: '' });
  const [entries, setEntries] = React.useState<TpMemoryEntry[] | null>(null); // null → still loading, or failed
  // goes back to false: a write's re-read can succeed after a failed one (issue #1686)
  const [entriesFailed, setEntriesFailed] = React.useState(false);
  const [translations, setTranslations] = React.useState<Record<number, Extract<TpTranslation, { status: 'translated' }>>>({});
  const displayed = entries?.filter((entry) =>
    (!filter.workspace || entry.scope === (filter.workspace === '(board)' ? null : filter.workspace)) &&
    (!filter.kind || entry.kind === filter.kind) &&
    (!filter.state || (filter.state === 'invalidated' ? entry.invalidation_reason !== null : entry.invalidation_reason === null && entry.state === filter.state)));
  const load = async () => {
    try {
      setEntries((await api('GET /api/settings/memory/entries')).entries);
      setEntriesFailed(false);
    } catch {
      setEntries(null);
      setEntriesFailed(true);
    }
  };
  React.useEffect(() => { load(); }, []);
  // the one-tree gate's refusal (ADR 0221): the operation it blocked ('write', 'branch', 'move:<id>', 'restore:<id>'),
  // whose form shows the blocking panel, and the pairs it named
  const [blocked, setBlocked] = React.useState<{ at: string; pairs: TpOneTreePair[] } | null>(null);
  const blockingIds = new Set(blocked?.pairs.map((p) => p.definition.id));
  // only displayed entries and the blocking panel's definitions (whatever the filter) need a translation; keep
  // completed and in-flight work across filters and reloads
  const translating = React.useRef(new Set<number>());
  React.useEffect(() => {
    if (language === 'English') return;
    for (const entry of [...(displayed ?? []), ...(entries ?? []).filter((e) => blockingIds.has(e.id))]) {
      if (entry.original !== null || translations[entry.id] || translating.current.has(entry.id)) continue;
      translating.current.add(entry.id);
      translateTarget({ type: 'memory_entry', entry_id: entry.id })
        .then((out) => out.status === 'translated' && setTranslations((t) => ({ ...t, [entry.id]: out })))
        .catch(() => {})
        .finally(() => translating.current.delete(entry.id));
    }
  }, [entries, filter.workspace, filter.kind, filter.state, language, blocked]);
  // once per visit: a later reload (a save, a move) must not pull the list back to the entry
  const focused = React.useRef(false);
  React.useEffect(() => {
    if (focused.current || focus === null || !entries) return;
    focused.current = true;
    document.querySelector(`[data-testid="memory-entry-${focus}"]`)?.scrollIntoView({ block: 'center' });
  }, [focus, entries]);

  const setFilterField = (key: string) => (e: React.ChangeEvent<HTMLSelectElement>) => setFilter({ ...filter, [key]: e.target.value });
  const muted = { margin: 0, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' };

  // the write form: one edit slot, like every settings card
  const writeId = 'board:memory-write';
  const writing = edit.isOpen(writeId);
  /** 記憶エントリの下書き。`backTranslation` は「読み返しのために今だけ持つ」訳
   *  (ADR 0015) なので欄ごとの map か null。 */
  const blank: {
    /** `kinds` are the kinds offered: all of them for a plain write, those that may supersede every replaced entry otherwise */
    kind: string; kinds: string[]; workspace: string; path: string; originalTitle: string; originalText: string;
    title: string; text: string; backTranslation: Record<string, string> | null; supersedes: number[]; addressee: string;
    /** the cited case (a behavior's optional source, an exemplar's required one); `inheritedSource` is the one the replaced
     *  entries share, which the server keeps when no source is sent */
    source: number | null; inheritedSource: number | null; annotations: TpDraftAnnotation[];
    /** the replaced entry's orphaned references, which the form will not submit again */
    dead: ReturnType<typeof deadRefs>;
    /** the entry an Edit or the panel's Write copied the original from, with its English as copied (ADR 0223 決定3) and the
     *  originals' languages, which the labels show while an original is left as copied (ADR 0230 決定4) */
    copied: Pick<TpMemoryEntry, 'id' | 'title' | 'text' | 'original' | 'annotations'> | null;
  } = { kind: 'knowledge', kinds: MEMORY_KINDS, workspace: '', path: '', originalTitle: '', originalText: '', title: '', text: '', backTranslation: null, supersedes: [], addressee: '', source: null, inheritedSource: null, annotations: [], dead: { addressee: null, workspace: null }, copied: null };
  const [draft, setDraft] = React.useState(blank);
  const [busy, setBusy] = React.useState(false);
  const setDraftField = (key: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setDraft({ ...draft, [key]: e.target.value, ...(key === 'title' || key === 'text' ? { backTranslation: null } : {}), ...(key === 'workspace' ? { source: null } : {}) });
  useDirtySignal(edit, writing, [draft.originalTitle, draft.originalText, draft.title, draft.text, ...draft.annotations.map((a) => a.text)].some((v) => !TidepoolRules.whyBlank(v)));
  const translatable = language !== 'English';
  // a definition is one line with no title: its original and English are the text alone (ADR 0015)
  const fields: ('title' | 'text')[] = draft.kind === 'definition' ? ['text'] : ['title', 'text'];
  const replacing = draft.supersedes.map((id) => `#${id}`).join(', ');
  // an orphaned reference the replaced entry held is never saved again (ADR 0173 決定3)
  const holdsOrphan = draft.workspace === draft.dead.workspace || ((draft.kind === 'behavior' || draft.kind === 'exemplar') && draft.addressee === draft.dead.addressee);
  const filled = draft.kind === 'exemplar'
    ? !TidepoolRules.whyBlank(draft.title) && (draft.source ?? draft.inheritedSource) !== null && draft.annotations.length > 0 && draft.annotations.every((a) => a.polarity && !TidepoolRules.whyBlank(a.text))
    : fields.every((key) => !TidepoolRules.whyBlank(draft[key]));
  const originalOf: Record<'title' | 'text', string> = { title: draft.originalTitle, text: draft.originalText };
  // the language the server gives the original on save (ADR 0230 決定4): a definition's original title is its text
  const originalLanguage = TidepoolRules.copiedOriginalLanguage({ title: originalOf[fields[0]!], text: draft.originalText }, [draft.copied?.original], language);
  // the English board shows no original: one copied with English since changed (as saved, trimmed) is not saved, and the form says so
  // before saving (ADR 0223 決定3)
  const changedOutOfSight = (english: string, copied: string | undefined) => !translatable && copied !== undefined && TidepoolRules.normalizeText(english) !== copied;
  const dropsOriginal = !!draft.originalText && fields.some((key) => changedOutOfSight(draft[key], draft.copied?.[key]));
  const dropsAnnotationOriginal = draft.annotations.map((a) => !!a.original && changedOutOfSight(a.text, a.copiedEnglish));
  const notKept = (what: string) => `The original wording of ${what} is not kept: the English changed and the original isn't shown on this board.`;

  // Translate fills both English fields from the original title + text; Back-translate re-checks English the
  // human edited by hand (ADR 0015: the English is saved after the human reads its back-translation, never stored)
  const runTranslation = async (toEnglish: boolean) => {
    setBusy(true);
    try {
      const { english, back } = await translateMemoryWording(translateTarget, Object.fromEntries(fields.map((key) => [key, draft[key]])), toEnglish ? originalOf : null);
      setDraft({ ...draft, ...english, backTranslation: back });
    } catch (err) {
      say('danger', 'translate failed', String((err as Error).message || err));
    }
    setBusy(false);
  };

  const save = async () => {
    setBusy(true);
    try {
      // a partial original is sent as is so the server's 400 says why
      const originals = dropsOriginal ? [] : fields.map((key) => [`original_${key}`, originalOf[key].trim()]).filter(([, v]) => v);
      const body = { workspace: draft.workspace || null, path: TidepoolRules.normalizeText(draft.path), text: TidepoolRules.normalizeText(draft.text), ...Object.fromEntries(originals) };
      const supersedes = draft.supersedes.length > 0 ? { supersedes: draft.supersedes } : {};
      // no pick leaves the source out: the server keeps the one the replaced entries share (which may be an attribution
      // event the picker can't cite)
      const source = draft.source !== null ? { source_event_id: draft.source } : {};
      if (draft.kind === 'knowledge') await api('/api/settings/memory/knowledge', { ...body, title: TidepoolRules.normalizeText(draft.title), ...supersedes });
      else if (draft.kind === 'behavior') {
        await api('/api/settings/memory/behaviors', { ...body, title: TidepoolRules.normalizeText(draft.title), addressee: draft.addressee || null, ...supersedes, ...source });
      } else if (draft.kind === 'exemplar') {
        await api('/api/settings/memory/exemplars', {
          workspace: body.workspace, path: body.path, title: TidepoolRules.normalizeText(draft.title), addressee: draft.addressee || null, ...supersedes, ...source,
          annotations: annotationsToSend(draft.annotations.map((a, i) => (dropsAnnotationOriginal[i] ? { ...a, original: '' } : a))),
        });
      }
      else await api('/api/settings/memory/definitions', { ...body, ...supersedes });
      say('success', `${draft.kind} saved`, body.path);
      // a board-wide wording written from the blocking panel hands the form back to the draft it parked
      if (parked) unpark();
      else edit.close();
      if (draft.supersedes.length > 0) setSelected([]);
      await load();
    } catch (err) {
      const route = ({ knowledge: 'knowledge', behavior: 'behaviors', exemplar: 'exemplars', definition: 'definitions' } as const)[draft.kind as 'knowledge'];
      if (!blockedBy(err, `POST /api/settings/memory/${route} 409`, 'write')) say('danger', `${draft.kind} save failed`, String((err as Error).message || err));
    }
    setBusy(false);
  };

  // a refusal naming an existing workspace definition opens the blocking panel instead of a toast; one naming only
  // definitions the operation itself carries stays a toast (ADR 0221)
  const blockedBy = (err: unknown, key: TpOneTreeKey, at: string) => {
    const pairs = apiErrorDetail(err, key)?.pairs;
    if (!pairs?.some((p) => p.definition.existing)) return false;
    setBlocked({ at, pairs });
    load();
    return true;
  };
  // a one-shot change to an entry (invalidate, move, restore): only the form that submitted closes. `gate` names the
  // operation for the blocking panel when the change places a whole-board entry
  const submit = async (path: `/${string}`, body: Record<string, unknown>, [title, detail]: [string, string], failed: string, close?: () => void,
    gate?: { key: TpOneTreeKey; at: string }) => {
    setBusy(true);
    try {
      await api(path, body);
      say('success', title, detail);
      if (gate && blocked?.at === gate.at) setBlocked(null);
      close?.();
      await load();
    } catch (err) {
      if (!(gate && blockedBy(err, gate.key, gate.at))) say('danger', failed, String((err as Error).message || err));
    }
    setBusy(false);
  };

  // invalidation: one entry at a time, with a reason and no successor
  const [invalidating, setInvalidating] = React.useState<{ id: number; reason: string } | null>(null);
  const invalidate = () => submit(`/api/settings/memory/entries/${invalidating!.id}/invalidate`, { reason: invalidating!.reason },
    ['entry invalidated', `#${invalidating!.id} · ${invalidating!.reason}`], 'invalidate failed', () => setInvalidating(null));

  // folds (ADR 0162 決定1): the selected live entries are replaced by one new entry (the write form, supersedes = the
  // selection) or by an existing approved one. Entries, not ids, so a filter change keeps what was picked
  const [selected, setSelected] = React.useState<TpMemoryEntry[]>([]);
  const [foldTarget, setFoldTarget] = React.useState('');
  const foldReason = TidepoolRules.whyNotPositiveInteger(readNumericDraft(foldTarget));
  const selectedIds = selected.map((e) => `#${e.id}`).join(', ');
  // a new entry replaces only approved ones: a candidate is corrected in its question (ADR 0162 決定2)
  const candidateSelected = selected.some((e) => e.state === 'candidate');
  const foldKinds = candidateSelected ? [] : successorKinds(selected.map((e) => e.kind));
  const toggle = (entry: TpMemoryEntry) =>
    setSelected((s) => (s.some((e) => e.id === entry.id) ? s.filter((e) => e.id !== entry.id) : [...s, entry]));
  const foldIntoNew = () => edit.open(writeId, () => setDraft({
    ...blank, kind: foldKinds[0]!, kinds: foldKinds, workspace: selected[0]!.scope ?? '', path: selected[0]!.path,
    supersedes: selected.map((e) => e.id), inheritedSource: sharedCase(selected), dead: deadRefs(selected[0]!),
  }));
  const foldIntoExisting = () => submit('/api/settings/memory/fold', { replaces: selected.map((e) => e.id), successor_id: readNumericDraft(foldTarget) },
    ['folded', `${selectedIds} → #${foldTarget}`], 'fold failed', () => { setSelected([]); setFoldTarget(''); });
  // Edit (ADR 0162 決定1): the body copied into the write form, superseding just this entry; an exemplar keeps its case
  const startEntryEdit = (entry: TpMemoryEntry) => edit.open(writeId, () => setDraft({
    ...blank, kind: entry.kind, kinds: [entry.kind], workspace: entry.scope ?? '', path: entry.path, title: entry.title, text: entry.text,
    originalTitle: entry.original?.title ?? '', originalText: entry.original?.text ?? '',
    addressee: entry.addressee ?? '', supersedes: [entry.id], inheritedSource: sharedCase([entry]), dead: deadRefs(entry), copied: entry,
    annotations: (entry.annotations ?? []).map(({ anchor, polarity, text, original }) => ({ anchor, polarity, text, original: original?.text ?? '', back: null, copiedEnglish: text })),
  }));

  // moves (ADR 0162 決定4): the board copies the body to the new place — one entry, or a whole branch of one scope.
  // '' is board-wide in both workspace fields
  const [moving, setMoving] = React.useState<{ id: number; workspace: string; path: string } | null>(null);
  const [branchMove, setBranchMove] = React.useState<{ workspace: string; path: string; record: string; to_workspace: string; to_path: string; merge: boolean } | null>(null);
  const workspaceOptions = [{ value: '', label: 'board-wide' }, ...workspaceNames];
  // a branch left in a workspace that has since left the registry is still a valid move source (ADR 0173 決定2 gates
  // only the destination): offer each such scope that still holds a live entry, enabled
  const orphanedOptions = (rows: TpMemoryEntry[]) => [...new Set(rows.map((e) => deadRefs(e).workspace))]
    .filter((name): name is string => name !== null && !workspaceNames.includes(name))
    .map((name) => ({ value: name, label: `${name} (not registered)` }));
  const orphanedFrom = orphanedOptions((entries ?? []).filter((e) => e.invalidation_reason === null));
  // the records a scope's live entries carry (ADR 0435 決定3): naming one carries that earlier registration's entries over.
  // The server compares them with the current declaration and refuses the current registration's own
  const recordOptions = (scope: string) => [...new Set((entries ?? [])
    .filter((e) => e.scope === scope && e.invalidation_reason === null)
    .map(({ declared_repo, declared_commit }) => (declared_repo !== null ? JSON.stringify({ repo: declared_repo }) : declared_commit !== null ? JSON.stringify({ commit: declared_commit }) : '')))]
    .filter((value) => value !== '')
    .map((value) => ({ value, label: Object.entries(JSON.parse(value)).flat().join(' ') }));
  const move = (path: `/${string}`, body: Record<string, unknown>, detail: string, close: () => void, gate?: { key: TpOneTreeKey; at: string }) =>
    submit(path, body, ['moved', detail], 'move failed', close, gate);

  // the panel goes with the form it opened in: closing that form (or a restore's own success) closes it
  const openForms = [writing && 'write', branchMove && 'branch', moving && `move:${moving.id}`];
  React.useEffect(() => {
    if (blocked && !blocked.at.startsWith('restore:') && !openForms.includes(blocked.at)) setBlocked(null);
  }, [writing, branchMove, moving, blocked]);

  // the blocking panel's exits (ADR 0221). Widen: one definition moves board-wide as it is (only its scope changes); a
  // path several workspaces define takes the picked wording into one board-wide definition that replaces them all
  const widen = (row: TpBlockingRow, entry: TpMemoryEntry) => row.defs.length === 1
    ? submit(`/api/settings/memory/entries/${entry.id}/move`, { workspace: null, path: row.path }, ['widened', `#${entry.id} → board-wide`], 'widen failed')
    : submit('/api/settings/memory/definitions', {
      workspace: null, path: row.path, text: entry.text, ...(entry.original ? { original_text: entry.original.text } : {}), supersedes: row.defs.map((d) => d.id),
    }, ['widened', `#${entry.id}'s wording → board-wide`], 'widen failed');
  // Write: the write form as a board-wide definition superseding the row, filled the way Edit fills it; a draft already
  // in the form is parked and comes back once that definition saves or is cancelled
  const [parked, setParked] = React.useState<{ draft: typeof blank; blocked: typeof blocked } | null>(null);
  React.useEffect(() => { if (!writing) setParked(null); }, [writing]);
  const unpark = () => { setDraft(parked!.draft); setBlocked(parked!.blocked); setParked(null); };
  const writeBoardWide = (row: TpBlockingRow) => {
    const one = row.defs.length === 1 ? row.defs[0]!.entry : undefined;
    const fill = () => setDraft({
      ...blank, kind: 'definition', kinds: ['definition'], path: row.path, supersedes: row.defs.map((d) => d.id),
      text: one?.text ?? '', originalText: one?.original?.text ?? '', copied: one ?? null,
    });
    if (!writing) return edit.open(writeId, fill);
    setParked({ draft, blocked: blocked?.at === 'write' ? blocked : null });
    if (blocked?.at === 'write') setBlocked(null);
    fill();
  };
  // Rename: the branch move form with its source (and the same workspace as destination) filled; a refused branch move
  // already in the form is parked and comes back once the rename lands or is cancelled
  const [parkedMove, setParkedMove] = React.useState<{ draft: NonNullable<typeof branchMove>; blocked: typeof blocked } | null>(null);
  React.useEffect(() => { if (!branchMove) setParkedMove(null); }, [branchMove]);
  const closeBranchMove = () => {
    if (!parkedMove) return setBranchMove(null);
    setBranchMove(parkedMove.draft);
    setBlocked(parkedMove.blocked);
    setParkedMove(null);
  };
  const renameBranch = (scope: string, path: string) => {
    if (branchMove && blocked?.at === 'branch') {
      setParkedMove({ draft: branchMove, blocked });
      setBlocked(null);
    }
    setBranchMove({ workspace: scope, path, record: '', to_workspace: scope, to_path: '', merge: false });
  };
  const blockingPanel = (at: string) => blocked?.at === at && entries && (
    <OneTreePanel pairs={blocked.pairs} entries={entries} translations={translations} busy={busy}
      onWiden={widen} onWrite={writeBoardWide} onRename={renameBranch} onClose={() => setBlocked(null)} />
  );

  return (
    <Card style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 26 }}>
        <span style={settingsCardLabel}>memory entries</span>
        {!writing && (
          <div style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
            {!branchMove && (
              <Button variant="ghost" size="sm" onClick={() => setBranchMove({ workspace: '', path: '', record: '', to_workspace: '', to_path: '', merge: false })}>Move branch</Button>
            )}
            <Button variant="ghost" size="sm" onClick={() => edit.open(writeId, () => setDraft(blank))}>Write</Button>
          </div>
        )}
      </div>
      {branchMove && (
        <React.Fragment>
          <p style={muted}>moves the branch and every live entry under it in the workspace (moving a whole-board branch to another whole-board path also carries every workspace's entries under it); a registered workspace's entries from an earlier registration stay behind unless "From record" names their record, and naming one moves only the entries carrying it; invalidated entries stay where they are</p>
          <Select label="From workspace" value={branchMove.workspace} options={[...workspaceOptions, ...orphanedFrom]}
            onChange={(e) => setBranchMove({ ...branchMove, workspace: e.target.value, record: '' })} />
          {recordOptions(branchMove.workspace).length > 0 && (
            <Select label="From record" value={branchMove.record}
              options={[{ value: '', label: workspaceNames.includes(branchMove.workspace) ? 'current registration' : 'every record' }, ...recordOptions(branchMove.workspace)]}
              onChange={(e) => setBranchMove({ ...branchMove, record: e.target.value })} />
          )}
          <Input label="From branch path" mono value={branchMove.path} onChange={(e) => setBranchMove({ ...branchMove, path: e.target.value })} placeholder="build" />
          <Select label="To workspace" value={branchMove.to_workspace} options={workspaceOptions}
            onChange={(e) => setBranchMove({ ...branchMove, to_workspace: e.target.value })} />
          <Input label="To branch path" mono value={branchMove.to_path} onChange={(e) => setBranchMove({ ...branchMove, to_path: e.target.value })} placeholder="toolchain" />
          <Checkbox label="Merge into the branch already defined there" checked={branchMove.merge} onChange={() => setBranchMove({ ...branchMove, merge: !branchMove.merge })} />
          <div style={{ display: 'flex', gap: 8 }}>
            <Button variant="secondary" size="sm" disabled={busy || !!TidepoolRules.whyBlank(branchMove.path) || !!TidepoolRules.whyBlank(branchMove.to_path)}
              onClick={() => move('/api/settings/memory/branches/move', {
                workspace: branchMove.workspace || null, path: TidepoolRules.normalizeText(branchMove.path),
                ...(branchMove.record && { record: JSON.parse(branchMove.record) }),
                to_workspace: branchMove.to_workspace || null, to_path: TidepoolRules.normalizeText(branchMove.to_path), merge: branchMove.merge,
              }, `${TidepoolRules.normalizeText(branchMove.path)} → ${TidepoolRules.normalizeText(branchMove.to_path)}`, closeBranchMove,
              { key: 'POST /api/settings/memory/branches/move 409', at: 'branch' })}>
              Move branch
            </Button>
            <Button variant="ghost" size="sm" disabled={busy} onClick={closeBranchMove}>Cancel</Button>
          </div>
          {blockingPanel('branch')}
        </React.Fragment>
      )}
      {selected.length > 0 && !writing && (
        <React.Fragment>
          <p style={muted}>selected {selectedIds}</p>
          <div style={{ display: 'flex', gap: 8, alignItems: 'flex-end', flexWrap: 'wrap' }}>
            <Button variant="secondary" size="sm" disabled={busy || foldKinds.length === 0} onClick={foldIntoNew}>Fold into a new entry</Button>
            <Input label="Fold into existing (entry id)" error={foldReason} mono value={foldTarget} onChange={(e) => setFoldTarget(e.target.value)} />
            <Button variant="secondary" size="sm" disabled={busy || !!foldReason} onClick={foldIntoExisting}>Fold into #{foldTarget || '…'}</Button>
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => setSelected([])}>Clear</Button>
          </div>
          {foldKinds.length === 0 && <p style={muted}>{candidateSelected
            ? 'a candidate cannot be replaced by a new entry; fold it into an existing approved one'
            : 'no one kind may replace all of these; fold them into an existing entry of their kind'}</p>}
        </React.Fragment>
      )}
      {writing && (
        <React.Fragment>
          {replacing && <p style={muted}>replacing {replacing} — saving writes a new approved entry and supersedes {draft.supersedes.length === 1 ? 'it' : 'them'}</p>}
          {draft.kinds.length > 1 && <Select label="Kind" value={draft.kind} onChange={setDraftField('kind')} options={draft.kinds} />}
          <Select label="Workspace" value={draft.workspace} onChange={setDraftField('workspace')}
            options={[workspaceOptions[0]!, ...offerNames(workspaceNames, draft.workspace, draft.dead.workspace)]} />
          <Input label={draft.kind === 'definition' ? 'Branch path' : 'Path'} mono value={draft.path} onChange={setDraftField('path')} placeholder="build/tests" />
          {(draft.kind === 'behavior' || draft.kind === 'exemplar') && (
            // a current addressee whose agent has left the registry is shown but cannot be saved again
            <Select label="Addressee" value={draft.addressee} onChange={setDraftField('addressee')}
              options={[{ value: '', label: 'every agent' }, ...offerNames(agentNames, draft.addressee, draft.dead.addressee)]} />
          )}
          {draft.kind === 'behavior' && (
            <React.Fragment>
              <span style={muted}>case (optional)</span>
              <MemoryCasePicker workspace={draft.workspace} value={draft.source} onChange={(source) => setDraft((d) => ({ ...d, source }))} />
              {draft.source === null && draft.inheritedSource !== null && (
                <p style={muted}>saving without a pick keeps the case of {replacing}</p>
              )}
            </React.Fragment>
          )}
          {draft.kind === 'exemplar' && (
            // a shared case of the replaced entries stays fixed and is not sent: the server keeps it
            <MemoryExemplarAnnotations workspace={draft.workspace} source={draft.source ?? draft.inheritedSource}
              onSource={draft.inheritedSource === null ? (source) => setDraft((d) => ({ ...d, source })) : undefined}
              annotations={draft.annotations} copied={draft.copied?.annotations?.map((a) => a.original)} onChange={(update) => setDraft((d) => ({ ...d, annotations: update(d.annotations) }))}
              language={language} translate={translatable ? translateTarget : undefined} onError={(message) => say('danger', 'translate failed', message)}
              busy={busy} setBusy={setBusy} />
          )}
          {translatable && draft.kind !== 'exemplar' && (
            <React.Fragment>
              {draft.kind !== 'definition' && (
                <Input label={`Original title (${originalLanguage})`} value={draft.originalTitle} onChange={setDraftField('originalTitle')} />
              )}
              <Input label={`Original (${originalLanguage})`} multiline rows={3} value={draft.originalText} onChange={setDraftField('originalText')} />
              <Button variant="secondary" size="sm" disabled={busy || fields.some((key) => !!TidepoolRules.whyBlank(originalOf[key]))} onClick={() => runTranslation(true)}>Translate</Button>
            </React.Fragment>
          )}
          {draft.kind !== 'definition' && <Input label="Title (English)" value={draft.title} onChange={setDraftField('title')} />}
          {draft.kind !== 'exemplar' && (
            <React.Fragment>
              <Input label="English (saved as the canonical text)" multiline rows={3} value={draft.text} onChange={setDraftField('text')} />
              {translatable && (
                <Button variant="secondary" size="sm" disabled={busy || fields.some((key) => !!TidepoolRules.whyBlank(draft[key]))} onClick={() => runTranslation(false)}>Back-translate</Button>
              )}
            </React.Fragment>
          )}
          {draft.backTranslation && (
            <p style={muted} data-testid="memory-back-translation">back in {language}: {fields.map((key) => draft.backTranslation![key]).join(' — ')}</p>
          )}
          {dropsOriginal && <p style={muted}>{notKept(`#${draft.copied!.id}`)}</p>}
          {dropsAnnotationOriginal.map((drops, i) => drops && <p key={i} style={muted}>{notKept(`annotation ${i + 1}`)}</p>)}
          {blockingPanel('write')}
          <EditActions busy={busy} saveLabel={`Save ${draft.kind}`}
            ok={!holdsOrphan && filled}
            onSave={save} onCancel={() => (parked ? unpark() : edit.close())} />
        </React.Fragment>
      )}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <Select label="Workspace" value={filter.workspace} onChange={setFilterField('workspace')} style={{ flex: '1 1 120px' }}
          options={[{ value: '', label: 'all' }, { value: '(board)', label: 'board-wide' }, ...workspaceNames, ...orphanedOptions(entries ?? [])]} />
        <Select label="Kind" value={filter.kind} onChange={setFilterField('kind')} style={{ flex: '1 1 120px' }}
          options={[{ value: '', label: 'all' }, ...MEMORY_KINDS]} />
        <Select label="State" value={filter.state} onChange={setFilterField('state')} style={{ flex: '1 1 120px' }}
          options={[{ value: '', label: 'all' }, 'approved', 'candidate', 'invalidated']} />
      </div>
      {entries === null && <p style={muted}>{entriesFailed ? 'memory entries unavailable' : 'loading…'}</p>}
      {displayed?.length === 0 && <p style={muted}>no entries</p>}
      {displayed?.map((entry) => {
        const shown = entry.original ?? translations[entry.id];
        return (
        <div key={entry.id} data-testid={`memory-entry-${entry.id}`}
          style={{ display: 'flex', flexDirection: 'column', gap: 4, borderTop: '1px solid var(--border-default)', paddingTop: 10 }}>
          <p style={{ ...muted, fontFamily: 'var(--font-mono)' }}>
            #{entry.id} · {entry.kind} · {entry.invalidation_reason
              ? `invalidated: ${entry.invalidation_reason}${entry.successor_id ? ` → #${entry.successor_id}` : ''}${invalidatedBy(entry.invalidated_by)}${entry.restored_as ? ` · restored → #${entry.restored_as}` : ''}`
              : entry.state} · {entry.scope ?? 'board-wide'} · {entry.path}{(entry.kind === 'behavior' || entry.kind === 'exemplar') && ` · to ${entry.addressee ?? 'every agent'}`}{entry.orphaned && ` · orphaned: ${entry.orphaned}`} · {entry.author.activity}{entry.cause && ` · ${entry.cause}`}
            {entry.replaced_ids.length > 0 && ` · replaces ${entry.replaced_ids.map((id) => `#${id}`).join(', ')}`}
          </p>
          {entry.kind !== 'definition' && <strong style={{ fontSize: 'var(--text-sm)' }}>{entry.title}</strong>}
          <p style={{ margin: 0, fontSize: 'var(--text-sm)' }}>{entry.text}</p>
          {shown && (
            // a definition's title is its text, so the Set shows it once
            <p style={muted}>{entry.original ? 'original' : 'translation'}: {[...new Set([shown.title, shown.text])].join(' — ')}</p>
          )}
          {!entry.invalidation_reason && invalidating?.id !== entry.id && moving?.id !== entry.id && (
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <Checkbox testId={`memory-select-${entry.id}`} label="select" checked={selected.some((e) => e.id === entry.id)} onChange={() => toggle(entry)} />
              {entry.state === 'approved' && <Button variant="ghost" size="sm" onClick={() => startEntryEdit(entry)}>Edit</Button>}
              <Button variant="ghost" size="sm" onClick={() => setMoving({ id: entry.id, workspace: entry.scope ?? '', path: entry.path })}>Move</Button>
              <Button variant="ghost" size="sm" onClick={() => setInvalidating({ id: entry.id, reason: 'capability' })}>Invalidate</Button>
            </div>
          )}
          {/* restore (ADR 0163): the board copies the body back to the same place; a moved or already restored entry is handled through its copy */}
          {entry.invalidation_reason && entry.invalidation_reason !== 'path_moved' && !entry.restored_as && (
            <div style={{ display: 'flex', gap: 8 }}>
              <Button variant="ghost" size="sm" disabled={busy}
                onClick={() => submit(`/api/settings/memory/entries/${entry.id}/restore`, {}, ['entry restored', `#${entry.id}`], 'restore failed', undefined,
                  { key: 'POST /api/settings/memory/entries/:entry_id/restore 409', at: `restore:${entry.id}` })}>
                Restore
              </Button>
            </div>
          )}
          {blockingPanel(`restore:${entry.id}`)}
          {moving?.id === entry.id && (
            <React.Fragment>
              {/* the entry's current workspace, if it has left the registry, is shown but cannot be the destination */}
              <Select label="Workspace" value={moving!.workspace} options={[workspaceOptions[0]!, ...offerNames(workspaceNames, moving!.workspace, deadRefs(entry).workspace)]}
                onChange={(e) => setMoving({ ...moving!, workspace: e.target.value })} />
              <Input label="Path" mono value={moving!.path} onChange={(e) => setMoving({ ...moving!, path: e.target.value })} />
              <div style={{ display: 'flex', gap: 8 }}>
                <Button variant="secondary" size="sm" disabled={busy || !!TidepoolRules.whyBlank(moving!.path) || moving!.workspace === deadRefs(entry).workspace}
                  onClick={() => move(`/api/settings/memory/entries/${entry.id}/move`, { workspace: moving!.workspace || null, path: TidepoolRules.normalizeText(moving!.path) }, `#${entry.id} → ${TidepoolRules.normalizeText(moving!.path)}`, () => setMoving(null),
                  { key: 'POST /api/settings/memory/entries/:entry_id/move 409', at: `move:${entry.id}` })}>
                  Move #{entry.id}
                </Button>
                <Button variant="ghost" size="sm" disabled={busy} onClick={() => setMoving(null)}>Cancel</Button>
              </div>
              {blockingPanel(`move:${entry.id}`)}
            </React.Fragment>
          )}
          {invalidating?.id === entry.id && (
            <React.Fragment>
              <Select label="Reason" value={invalidating!.reason} options={MEMORY_INVALIDATION_REASONS}
                onChange={(e) => setInvalidating({ ...invalidating!, reason: e.target.value })} />
              <div style={{ display: 'flex', gap: 8 }}>
                <Button variant="danger" size="sm" onClick={invalidate} disabled={busy}>
                  Invalidate #{entry.id}
                </Button>
                <Button variant="ghost" size="sm" disabled={busy} onClick={() => setInvalidating(null)}>Cancel</Button>
              </div>
            </React.Fragment>
          )}
        </div>
        );
      })}
    </Card>
  );
}

// Execution defaults (issue #545 / ADR 0110 決定5) as a record card: Provider
// rank and the work and review default priorities (ADR 0111 追記10). Each differing
// value is one POST — the API takes one change per request.
function ExecutionDefaultsCard({ settings, say, onSaved, edit }: {
  settings: SettingsExecution;
  say: AppSay;
  onSaved: () => Promise<void> | void;
  edit: SettingsEditSlot;
}) {
  const { Button, Card, FieldRow, Select } = window.TidepoolDesignSystem_8a0ead;
  const id = 'board:execution-defaults';
  const open = edit.isOpen(id);
  const current = {
    rank: settings.providerRank, priority: settings.priority, reviewPriority: settings.reviewPriority,
    defaultTier: settings.defaultTier, judgementTier: settings.judgementTier,
  };
  const [draft, setDraft] = React.useState(current);
  const [busy, setBusy] = React.useState(false);
  const rankChanged = draft.rank.join() !== current.rank.join();
  const changes = [
    rankChanged && { setting: 'provider_rank', value: draft.rank },
    draft.priority !== current.priority && { setting: 'priority', value: draft.priority },
    draft.reviewPriority !== current.reviewPriority && { setting: 'review_priority', value: draft.reviewPriority },
    draft.defaultTier !== current.defaultTier && { setting: 'default_tier', value: draft.defaultTier },
    draft.judgementTier !== current.judgementTier && { setting: 'judgement_tier', value: draft.judgementTier },
  ].filter(Boolean);
  const dirty = changes.length > 0;
  const tierNames = settings.tiers.map((tier) => tier.name);
  const rankReason = TidepoolRules.whyInvalidProviderRank(draft.rank);
  const ok = !rankReason;
  useDirtySignal(edit, open, dirty);

  const save = async () => {
    setBusy(true);
    try {
      for (const change of changes) await api('/api/settings/execution', change);
      say('success', 'execution defaults saved', `${changes.length} setting${changes.length === 1 ? '' : 's'} updated`);
      edit.close();
      await onSaved();
    } catch (err) {
      say('danger', 'execution defaults save failed', String((err as Error).message || err));
    }
    setBusy(false);
  };

  const demote = async () => {
    setBusy(true);
    try {
      await api('/api/settings/execution', { setting: 'learner_promoted', value: false });
      say('success', 'learner demoted', 'work tasks run on the table again');
      await onSaved();
    } catch (err) {
      say('danger', 'learner demote failed', String((err as Error).message || err));
    }
    setBusy(false);
  };

  return (
    <div data-testid="execution-defaults">
      <Card style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <RecordCardHead editing={open} onEdit={() => edit.open(id, () => setDraft(current))}>
          <span style={settingsCardLabel}>execution defaults</span>
        </RecordCardHead>
        {!open && (
          <React.Fragment>
            <FieldRow label="provider rank" kind="mono" value={settings.providerRank.join(' › ')} />
            <FieldRow label="default priority" kind="mono" value={settings.priority} />
            <FieldRow label="review priority" kind="mono" value={settings.reviewPriority} />
            <FieldRow label="default tier" kind="mono" value={settings.defaultTier} />
            <FieldRow label="judgement tier" kind="mono" value={settings.judgementTier} />
            {/* promotion only comes from approving a routing meta-review's question (ADR 0150 決定4); this card only demotes */}
            <FieldRow label="learner" kind="mono" value={settings.learnerPromoted ? 'promoted — chooses work tasks' : 'shadow — the table chooses'} />
            {settings.learnerPromoted && (
              <Button variant="secondary" size="sm" disabled={busy} onClick={demote}>Demote learner</Button>
            )}
          </React.Fragment>
        )}
        {open && (
          <React.Fragment>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 12 }}>
              {draft.rank.map((provider, i) => (
                <Select key={i} label={`Rank ${i + 1}`} options={[...settings.providers]} value={provider}
                  onChange={(e) => setDraft({ ...draft, rank: draft.rank.map((p, j) => (j === i ? e.target.value : p)) })} />
              ))}
            </div>
            {rankReason && <p style={{ margin: 0, fontSize: 'var(--text-xs)', color: 'var(--coral-4)' }}>{rankReason}</p>}
            <Select label="Default priority" options={[...settings.priorities]} value={draft.priority}
              onChange={(e) => setDraft({ ...draft, priority: e.target.value })} />
            <Select label="Review priority" options={[...settings.priorities]} value={draft.reviewPriority}
              onChange={(e) => setDraft({ ...draft, reviewPriority: e.target.value })} />
            <Select label="Board default tier" options={tierNames} value={draft.defaultTier}
              onChange={(e) => setDraft({ ...draft, defaultTier: e.target.value })} />
            <Select label="Judgement tier" options={tierNames} value={draft.judgementTier}
              onChange={(e) => setDraft({ ...draft, judgementTier: e.target.value })} />
            <p style={{ margin: 0, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
              rank orders the providers a task may run on (first = preferred; every provider exactly once).
              priority is the default for work tasks that request none, and review priority orders every review task: quality = rank then price, cost = price then rank.
              default tier is the tier of tasks that request none and whose agent has no default tier, and of the board's drafts.
              judgement tier is the tier the board's own judgement runs on: its retrospective Board calls (allocation review, attribution, Behavior candidate drafting) and its periodic meta-reviews.
            </p>
            <EditActions dirty={dirty} ok={ok} busy={busy} saveLabel="Save execution defaults"
              onSave={save} onCancel={() => edit.close()} />
          </React.Fragment>
        )}
      </Card>
    </div>
  );
}

// Agents' default tiers (ADR 0410 決定1・3・5) as a record card: the tier each registry agent runs on when its task
// requests none (blank = the board default tier), set on the board and not in the registry. Rows the board still holds
// for names no longer in the registry are orphans: shown with Remove, which unsets them. Each differing value is one
// POST — the API takes one change per request. Built-in agents have no default tier (ADR 0410 決定6).
function AgentTiersCard({ settings, agents, orphans, say, onSaved, edit }: {
  settings: SettingsExecution;
  agents: readonly SettingsAgent[];
  orphans: SettingsAgents['orphanTiers'];
  say: AppSay;
  onSaved: () => Promise<void> | void;
  edit: SettingsEditSlot;
}) {
  const { Button, Card, FieldRow, Select } = window.TidepoolDesignSystem_8a0ead;
  const id = 'board:agent-tiers';
  const open = edit.isOpen(id);
  const own = agents.filter((agent) => !agent.builtin);
  const current: Record<string, string> = Object.fromEntries(own.map((agent) => [agent.name, agent.tier ?? '']));
  // the values the form opened on: a reload mid-edit (another card's save) neither drops nor resends a choice
  const [snapshot, setSnapshot] = React.useState(current);
  const [draft, setDraft] = React.useState(current);
  const [busy, setBusy] = React.useState(false);
  const changes = Object.keys(snapshot).filter((name) => draft[name] !== snapshot[name])
    .map((name) => ({ setting: 'agent_tier', agent: name, tier: draft[name] || null }));
  useDirtySignal(edit, open, changes.length > 0);

  // `saving` = the edit form's Save; Remove of an orphan sits outside the edit slot and leaves any open form alone
  const send = async (list: readonly object[], title: string, saving = false) => {
    setBusy(true);
    try {
      for (const change of list) await api('/api/settings/execution', change);
      say('success', title, `${list.length} agent${list.length === 1 ? '' : 's'} updated`);
      if (saving) edit.close();
    } catch (err) {
      say('danger', 'agent default tier refused', String((err as Error).message || err));
    } finally {
      // a refusal partway through the list still leaves the earlier changes written
      await onSaved();
      setBusy(false);
    }
  };

  return (
    <div data-testid="agent-tiers">
      <Card style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <RecordCardHead editing={open} onEdit={() => edit.open(id, () => { setSnapshot(current); setDraft(current); })}>
          <span style={settingsCardLabel}>agents' default tiers</span>
        </RecordCardHead>
        {!open && own.map((agent) => (
          <FieldRow key={agent.name} label={agent.name} kind={agent.tier ? 'mono' : 'unset'} value={agent.tier ?? ''} unsetLabel="board default" />
        ))}
        {open && (
          <React.Fragment>
            {Object.keys(snapshot).map((name) => (
              <Select key={name} label={name} options={tierOptions(settings.tiers)} value={draft[name] ?? ''}
                onChange={(e) => setDraft({ ...draft, [name]: e.target.value })} />
            ))}
            <p style={{ margin: 0, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
              the tier an agent runs on when its task requests none. board default runs it on the board's default tier.
            </p>
            <EditActions dirty={changes.length > 0} ok busy={busy} saveLabel="Save default tiers"
              onSave={() => send(changes, 'default tiers saved', true)} onCancel={() => edit.close()} />
          </React.Fragment>
        )}
        {orphans.map((row) => (
          <div key={row.agent} data-testid="agent-tier-orphan" style={{ display: 'flex', gap: 12, alignItems: 'baseline', fontSize: 'var(--text-xs)' }}>
            <span style={{ fontFamily: 'var(--font-mono)' }}>{row.agent}</span>
            <span style={{ color: 'var(--text-muted)', flex: 1 }}>{row.tier} — not in the registry</span>
            <Button variant="ghost" size="sm" disabled={busy} aria-label={`remove ${row.agent}'s default tier`}
              onClick={() => send([{ setting: 'agent_tier', agent: row.agent, tier: null }], 'orphaned default tier removed')}>Remove</Button>
          </div>
        ))}
      </Card>
    </div>
  );
}

// 段の一覧 `tiers` に新しい段を位置 p で差すときの読み方と、その隣の段の1行 —— 段の form と段を足す提案のカード(#1439)が共有する
function tierPositionLabel(tiers: readonly SettingsTier[], p: number): string {
  return p === 0 ? (tiers[0] ? `lowest — below ${tiers[0].name}` : 'lowest')
    : p === tiers.length ? `highest — above ${tiers[p - 1]!.name}`
    : `between ${tiers[p - 1]!.name} and ${tiers[p]!.name}`;
}
function tierNeighbour(label: string, tier: SettingsTier | undefined) {
  return (
    <p style={{ margin: 0, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
      {label}: {tier ? <React.Fragment><span style={{ fontFamily: 'var(--font-mono)' }}>{tier.name}</span> — {tier.description}</React.Fragment> : 'none'}
    </p>
  );
}

// The board's tiers (ADR 0200 決定1・3 / issue #1421) as a record card: the ordered list, lowest first, each with its
// one-line description. Add and Edit open one tier's form in the screen's single edit slot; the form shows the
// descriptions of the tiers that would sit right below and above it, so a description is written as the difference
// from its neighbours. Delete sits in the form and shows the server's refusal (rows, a board setting, unsettled
// tasks or agents' default tiers still pointing at the tier). A changed name is sent as rename_tier first (#1422).
function TiersCard({ settings, say, onSaved, edit }: {
  settings: SettingsExecution;
  say: AppSay;
  onSaved: () => Promise<void> | void;
  edit: SettingsEditSlot;
}) {
  const { Button, Card, Input, Select } = window.TidepoolDesignSystem_8a0ead;
  const { tiers } = settings;
  // the tier the form is on: its name, '' = a new tier, null = none yet
  const [target, setTarget] = React.useState<string | null>(null);
  const [draft, setDraft] = React.useState({ name: '', description: '', position: 0 });
  const [busy, setBusy] = React.useState(false);
  const open = target !== null && edit.isOpen(`board:tier:${target}`);
  const index = tiers.findIndex((tier) => tier.name === target);
  const original = tiers[index];
  const others = tiers.filter((tier) => tier.name !== target);
  const isNew = target === '';
  const renamed = !isNew && TidepoolRules.normalizeText(draft.name) !== target;
  const edited = !isNew && (draft.description !== original?.description || draft.position !== index);
  const dirty = isNew ? !TidepoolRules.whyBlank(draft.name) || !TidepoolRules.whyBlank(draft.description) : renamed || edited;
  // the name's charset is the server's to check — its refusal names the rule
  const ok = !TidepoolRules.whyBlank(draft.description) && !TidepoolRules.whyBlank(draft.name);
  useDirtySignal(edit, open, dirty);

  const start = (name: string) => edit.open(`board:tier:${name}`, () => {
    const at = tiers.findIndex((tier) => tier.name === name);
    setTarget(name);
    setDraft({ name, description: at < 0 ? '' : tiers[at]!.description, position: at < 0 ? tiers.length : at });
  });
  const send = async (changes: object[], done: string) => {
    setBusy(true);
    try {
      for (const change of changes) await api('/api/settings/execution', change);
      say('success', done, TidepoolRules.normalizeText(draft.name));
      edit.close();
      await onSaved();
    } catch (err) {
      say('danger', 'tier change refused', String((err as Error).message || err));
    }
    setBusy(false);
  };
  const save = () => send(isNew
    ? [{ setting: 'insert_tier', name: TidepoolRules.normalizeText(draft.name), description: TidepoolRules.normalizeText(draft.description), position: draft.position }]
    : [
        ...(renamed ? [{ setting: 'rename_tier', name: target, to: TidepoolRules.normalizeText(draft.name) }] : []),
        ...(edited ? [{
          setting: 'edit_tier', name: TidepoolRules.normalizeText(draft.name),
          ...(draft.description !== original?.description && { description: TidepoolRules.normalizeText(draft.description) }),
          ...(draft.position !== index && { position: draft.position }),
        }] : []),
      ], isNew ? 'tier added' : 'tier saved');

  return (
    <div data-testid="execution-tiers">
      <Card style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <span style={settingsCardLabel}>{open ? (isNew ? 'add a tier' : `tier ${target}`) : 'tiers'}</span>
        {!open && (
          <React.Fragment>
            {tiers.map((tier) => (
              <div key={tier.name} style={{ display: 'flex', gap: 12, alignItems: 'baseline', fontSize: 'var(--text-xs)' }}>
                <span style={{ fontFamily: 'var(--font-mono)', minWidth: 90 }}>{tier.name}</span>
                <span style={{ color: 'var(--text-muted)', flex: 1 }}>{tier.description}</span>
                <Button variant="ghost" size="sm" onClick={() => start(tier.name)} aria-label={`edit tier ${tier.name}`}>Edit</Button>
              </div>
            ))}
            <Button variant="ghost" size="sm" onClick={() => start('')}>Add tier</Button>
            <p style={{ margin: 0, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
              lowest first. a description says what work the tier right below cannot do and this one can — task writers read it to request a tier.
            </p>
          </React.Fragment>
        )}
        {open && (
          <React.Fragment>
            <Input label="Name" mono value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              placeholder="a lowercase letter, then a-z 0-9 - _" />
            <Select label="Position" value={String(draft.position)}
              options={Array.from({ length: others.length + 1 }, (_, p) => ({ value: String(p), label: tierPositionLabel(others, p) }))}
              onChange={(e) => setDraft({ ...draft, position: Number(e.target.value) })} />
            {tierNeighbour('next tier above', others[draft.position])}
            <Input label="Description" value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })}
              placeholder="one line: the work the tier below cannot do and this one can" />
            {tierNeighbour('next tier below', others[draft.position - 1])}
            <EditActions dirty={dirty} ok={ok} busy={busy} saveLabel={isNew ? 'Add tier' : 'Save tier'}
              onSave={save} onCancel={() => edit.close()} />
            {!isNew && (
              <Button variant="danger" size="sm" disabled={busy} onClick={() => send([{ setting: 'delete_tier', name: target }], 'tier deleted')}>
                Delete tier
              </Button>
            )}
          </React.Fragment>
        )}
      </Card>
    </div>
  );
}

// The execution-setting table (issue #545 / ADR 0114 決定2) as a record card:
// model rows keyed by provider + model + effort (ADR 0200 決定5). Save diffs the draft against the
// current table — rows gone → delete_row, rows changed → row with the original key, new rows → row.
function ExecutionTableCard({ settings, say, onSaved, edit }: {
  settings: SettingsExecution;
  say: AppSay;
  onSaved: () => Promise<void> | void;
  edit: SettingsEditSlot;
}) {
  const { Button, Card, Checkbox, Input, Select } = window.TidepoolDesignSystem_8a0ead;
  const id = 'board:execution-table';
  const open = edit.isOpen(id);
  const rowKey = (row: Pick<SettingsExecutionRow, 'provider' | 'model' | 'effort'>) => `${row.provider}:${row.model}:${row.effort}`;
  // 下書きの行は価格を入力欄の文字列で持つ —— サーバの行と下書きの行を toRow で同じ形に揃えて比べる
  // seed は足す行の「観測ありとして始める」の根拠(undefined = 選んでいない)—— 扉は追加にだけ受ける(ADR 0273 決定7)
  type DraftRow = Omit<SettingsExecutionRow, 'price_in' | 'price_out'> & { key: string; price_in: string; price_out: string; seed?: string };
  const asDraft = (table: SettingsExecution['table']): DraftRow[] => table.map((row) => ({ ...row, key: rowKey(row), price_in: String(row.price_in), price_out: String(row.price_out) }));
  const [draft, setDraft] = React.useState(() => asDraft(settings.table));
  const [busy, setBusy] = React.useState(false);
  const current = new Map(settings.table.map((row) => [rowKey(row), row]));
  const toRow = (d: DraftRow): SettingsExecutionRow => ({ provider: d.provider, tier: d.tier, model: TidepoolRules.normalizeText(d.model), effort: d.effort, price_in: readNumericDraft(d.price_in), price_out: readNumericDraft(d.price_out) });
  const same = (a: SettingsExecutionRow | undefined, b: SettingsExecutionRow) => a && rowKey(a) === rowKey(b) && a.tier === b.tier && a.price_in === b.price_in && a.price_out === b.price_out;
  // 既存の行は下書きの key(元の3欄)で名指して編集し、新しい行は key なしで足す
  const writes = draft.filter((d) => !same(current.get(d.key), toRow(d)))
    .map((d) => {
      const original = current.get(d.key);
      if (original) return { key: { provider: original.provider, model: original.model, effort: original.effort }, row: toRow(d) };
      return { row: toRow(d), ...(d.seed !== undefined && { seed: { comment: d.seed } }) };
    });
  const deletes = [...current.values()].filter((row) => !draft.some((d) => d.key === rowKey(row)));
  const dirty = writes.length > 0 || deletes.length > 0;
  // 1つの (model, effort) は1行、1つの段に同じ model は1行まで(ADR 0200 決定5)
  const unique = (of: (row: SettingsExecutionRow) => string) => new Set(draft.map((d) => of(toRow(d)))).size === draft.length;
  const ok = draft.every((d) => !TidepoolRules.whyBlank(d.model) && !TidepoolRules.whyInvalidPrice(readNumericDraft(d.price_in)) && !TidepoolRules.whyInvalidPrice(readNumericDraft(d.price_out))
    && (d.seed === undefined || !TidepoolRules.whyBlank(d.seed)))
    && unique(rowKey) && unique((row) => `${row.provider}:${row.model}:${row.tier}`);
  useDirtySignal(edit, open, dirty);

  const save = async () => {
    setBusy(true);
    try {
      // 削除を先に送る —— 書く行が、消した行の effort や段を引き継げるように。
      // shortcut: 残す2行の間で effort / 段を入れ替えると途中で衝突して扉が拒む。2回の保存に分ける(一括の扉ができたら1回で済む)
      for (const row of deletes) await api('/api/settings/execution', { setting: 'delete_row', provider: row.provider, model: row.model, effort: row.effort });
      for (const write of writes) await api('/api/settings/execution', { setting: 'row', ...write });
      say('success', 'execution table saved', `${writes.length} row${writes.length === 1 ? '' : 's'} written, ${deletes.length} removed`);
      edit.close();
      await onSaved();
    } catch (err) {
      say('danger', 'execution table save failed', String((err as Error).message || err));
    }
    setBusy(false);
  };
  const update = (i: number, patch: Partial<DraftRow>) => setDraft(draft.map((d, j) => (j === i ? { ...d, ...patch } : d)));
  // provider / model を変えていまの effort が拒まれる値になったら、受ける値へ移す: 捨てる id なら「無い」、それ以外は high
  // (下がる値の行き先で、どの model も受ける)。読み込んだ行の値は触らない —— 拒まれる値でも select に残す(下の Effort 欄)
  const updateModel = (i: number, patch: Pick<Partial<DraftRow>, 'provider' | 'model'>) => {
    const next = { ...draft[i]!, ...patch };
    const effort = TidepoolRules.whyInvalidEffort(next.provider, next.model, next.effort) ? (TidepoolRules.whyInvalidEffort(next.provider, next.model, 'high') ? null : 'high') : next.effort;
    update(i, { ...patch, effort });
  };
  const addRow = () => setDraft([...draft, {
    key: 'new', provider: settings.providers[0]!.value, tier: settings.tiers[0]!.name, model: '', effort: 'high', price_in: '', price_out: '',
  }]);

  return (
    <div data-testid="execution-table">
      <Card style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <RecordCardHead editing={open} onEdit={() => edit.open(id, () => setDraft(asDraft(settings.table)))}>
          <span style={settingsCardLabel}>execution table</span>
        </RecordCardHead>
        {!open && settings.table.map((row) => (
          <div key={rowKey(row)} style={{ display: 'flex', gap: 12, fontFamily: 'var(--font-mono)', fontSize: 'var(--text-xs)' }}>
            <span style={{ color: 'var(--text-muted)', minWidth: 140 }}>{row.provider} · {row.tier}</span>
            <span>
              {row.model} · {row.effort ?? 'no effort'} · ${row.price_in} / ${row.price_out}
              {/* 行の Quarantine(ADR 0184 決定6): 印は契機によらず pickup と Board call から外れていることだけを言う(#1674)。question は `?question=` の deep link で開く */}
              {row.quarantine_question_id && (
                <span style={{ color: 'var(--sun-4)' }}>
                  {' · out of pickup · '}<a href={`?question=${row.quarantine_question_id}`} style={{ color: 'var(--tide-4)' }}>see question</a>
                </span>
              )}
            </span>
          </div>
        ))}
        {open && (
          <React.Fragment>
            {draft.map((d, i) => (
              <div key={d.key} data-testid={`execution-row-${d.key}`}
                style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(110px, 1fr))', gap: 8, alignItems: 'end', paddingBottom: 8, borderBottom: '1px solid var(--border-default)' }}>
                <Select label="Provider" options={settings.providers.map((p) => p.value)} value={d.provider} onChange={(e) => updateModel(i, { provider: e.target.value })} />
                <Select label="Tier" options={settings.tiers.map((tier) => tier.name)} value={d.tier} onChange={(e) => update(i, { tier: e.target.value })} />
                <Input label="Model" mono value={d.model} onChange={(e) => updateModel(i, { model: e.target.value })} placeholder="concrete model id — e.g. claude-opus-5-5" />
                <TpEffortSelect provider={d.provider} model={d.model} value={d.effort} onChange={(effort) => update(i, { effort })} />
                <Input label="Price in" error={TidepoolRules.whyInvalidPrice(readNumericDraft(d.price_in))} mono value={d.price_in} onChange={(e) => update(i, { price_in: e.target.value })} placeholder="USD / MTok" />
                <Input label="Price out" error={TidepoolRules.whyInvalidPrice(readNumericDraft(d.price_out))} mono value={d.price_out} onChange={(e) => update(i, { price_out: e.target.value })} placeholder="USD / MTok" />
                <Button variant="ghost" size="sm" onClick={() => setDraft(draft.filter((_, j) => j !== i))} aria-label={`remove ${d.provider} ${d.tier} ${d.model}`.trim()}>Remove</Button>
                {d.key === 'new' && (
                  <div style={{ gridColumn: '1 / -1', display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <Checkbox label="Start as observed — the learner may move to this row before it has run here"
                      checked={d.seed !== undefined} onChange={() => update(i, { seed: d.seed === undefined ? '' : undefined })} />
                    {d.seed !== undefined && (
                      <Input label="Why (recorded with the change)" value={d.seed} error={TidepoolRules.whyBlank(d.seed)}
                        onChange={(e) => update(i, { seed: e.target.value })} placeholder="e.g. accepted by the standard Interview of the parser probe" />
                    )}
                  </div>
                )}
              </div>
            ))}
            {/* shortcut: one unsaved new row at a time (its key is the literal 'new'); key by a counter if adding several per save matters */}
            <Button variant="ghost" size="sm" onClick={addRow} disabled={draft.some((d) => d.key === 'new')}>Add row</Button>
            <p style={{ margin: 0, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
              a row says "this model meets this tier's quality on this provider" — classify by measured capability, not price.
              prices are USD per MTok. removing every row of a provider × tier just excludes that provider for tasks of that tier.
            </p>
            <EditActions dirty={dirty} ok={ok} busy={busy} saveLabel="Save execution table"
              onSave={save} onCancel={() => edit.close()} />
          </React.Fragment>
        )}
      </Card>
    </div>
  );
}

// The workspace create form (issue #57 phase 3), behind Add on the Workspaces
// screen (#204 決定7) — it takes the same single edit slot a record card does,
// and saves and cancels by the same rules.
function NewWorkspaceForm({ baseDir, say, onCreated, edit }: {
  baseDir: SettingsBaseDir | null;
  say: AppSay;
  onCreated: () => Promise<void> | void;
  edit: SettingsEditSlot;
}) {
  const { Card, Checkbox, Input, Select } = window.TidepoolDesignSystem_8a0ead;
  const [mode, setMode] = React.useState('clone');
  const [name, setName] = React.useState('');
  const [repo, setRepo] = React.useState('');
  const [path, setPath] = React.useState('');
  const [notes, setNotes] = React.useState('');
  const [prot, setProt] = React.useState(false);
  const nameReason = TidepoolRules.whyInvalidRegistryName(TidepoolRules.normalizeText(name));
  const ok = !nameReason && (mode === 'clone' ? !TidepoolRules.whyBlank(repo) : mode === 'register' ? !TidepoolRules.whyBlank(path) : true);
  const dirty = mode !== 'clone' || !TidepoolRules.whyBlank(name) || !TidepoolRules.whyBlank(repo) || !TidepoolRules.whyBlank(path) || !!notes.trim() || prot;
  useDirtySignal(edit, true, dirty);

  // issue #383: register の門が「人間の生きた dev checkout に見える」と言ったら
  // 409 が返り、ダイアログで受け入れると同じ body が confirm 付きで再送される —
  // 危険な値・削除と同じ二段扉(判定はサーバ単一正本、ADR 0027)
  const { busy, save, dialog } = useDangerousSave(say, async () => { edit.close(); await onCreated(); }, {
    noun: 'workspace',
    confirmKey: 'confirm',
    dialogTitle: 'Register this checkout?',
    dialogLead: 'Review these warnings before registering.',
    confirmOf: (err) => {
      const detail = apiErrorDetail(err, 'POST /api/workspaces 409');
      return detail?.confirm_required ? {
        reasons: detail.live_checkout_signals.map((signal) =>
          signal === 'claude_settings_unhideable' ? detail.claude_settings_unhideable_warning ?? signal : signal
        ),
        note: detail.clone_landing ? (
          <p style={{ margin: '8px 0 0', fontSize: 'var(--text-sm)' }}>
            The clone entrance would give the board its own checkout at{' '}
            <span style={{ fontFamily: 'var(--font-mono)' }}>{detail.clone_landing}</span> instead —
            one repository, two checkouts.
          </p>
        ) : null,
      } : null;
    },
    confirmLabel: 'Register anyway',
    labels: LIVE_CHECKOUT_SIGNAL_LABEL,
    // creation is idempotent server-side — a failed attempt leaves only
    // orphans the registry never saw, so "just press it again" is honest
    failDetail: 'safe to retry as-is',
  });
  const submit = () =>
    save(async (confirm) => {
      await api('/api/workspaces', {
        mode, name: TidepoolRules.normalizeText(name),
        ...(mode === 'clone' ? { repo: TidepoolRules.normalizeText(repo) } : {}),
        ...(mode === 'register' ? { path: TidepoolRules.normalizeText(path) } : {}),
        ...(notes.trim() ? { notes: notes.trim() } : {}),
        ...(prot ? { protected: true } : {}),
        ...confirm,
      });
    }, 'added', TidepoolRules.normalizeText(name));
  const modeOptions = [
    { value: 'clone', label: 'clone a repository' },
    { value: 'create', label: 'create a new local checkout' },
    { value: 'register', label: 'register an existing path' },
  ];
  const modeHint = {
    clone: 'clones into the workspaces directory — the entry stays host-independent',
    create: 'creates a fresh, purely-local git checkout — nothing touches GitHub',
    register: 'points at a checkout already on this host — the one mode that records a path',
  }[mode];

  return (
    <Card style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <span style={settingsCardLabel}>add a workspace</span>
      <Select label="Mode" options={modeOptions} value={mode} onChange={(e) => setMode(e.target.value)} />
      <p style={{ margin: 0, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>{modeHint}</p>
      <Input label="Name" error={nameReason} value={name} onChange={(e) => setName(e.target.value)}
        placeholder="letters, digits, - _ . — safe as a directory and a repo name" />
      {/* ADR 0082 決定1: 規約導出の2モードは着地先を人間に一度も見せずに決めていた。
          基点は一覧が返し、名前は区切り文字を含まない検証を既に通っているので、
          結合はここで済む(解決の複製ではなく表示) */}
      {mode !== 'register' && !nameReason && baseDir && (
        <p data-testid="workspace-landing-preview" style={{ margin: 0, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
          <span style={{ fontFamily: 'var(--font-mono)' }}>
            {mode === 'clone' ? 'will clone to' : 'will create at'} {landingPath(baseDir, name)}
          </span>
          {baseDir.source === 'default' && ' — default; TIDEPOOL_WORKSPACES_DIR is not set on this host'}
        </p>
      )}
      {mode === 'clone' && (
        <Input label="Repository" value={repo} onChange={(e) => setRepo(e.target.value)}
          placeholder="anything git clone accepts — recorded on the entry" />
      )}
      {mode === 'register' && (
        <Input label="Path" value={path} onChange={(e) => setPath(e.target.value)}
          placeholder="an existing checkout on this host" />
      )}
      <Input label="Notes" value={notes} onChange={(e) => setNotes(e.target.value)}
        placeholder="setup hints for humans — optional" />
      <Checkbox label="protected — changes here always need human approval" checked={prot} onChange={() => setProt(!prot)} />
      <EditActions ok={ok} busy={busy} saveLabel="Add workspace — commits to the registry"
        onSave={submit} onCancel={() => edit.close()} />
      {dialog}
    </Card>
  );
}

// The agent create form (issue #72), NewWorkspaceForm's twin. `name` is its own
// field — it becomes agents/<name>.md and is never editable afterwards; the
// rest is the same draft the record card edits.
function NewAgentForm({ authorityProfiles, providerOptions, hostSkills, hostSkillsDegraded, say, onCreated, edit }: {
  authorityProfiles: string[];
  providerOptions: SettingsOption[];
  hostSkills: string[];
  hostSkillsDegraded: boolean;
  say: AppSay;
  onCreated: () => Promise<void> | void;
  edit: SettingsEditSlot;
}) {
  const { Card, Input } = window.TidepoolDesignSystem_8a0ead;
  const [name, setName] = React.useState('');
  const [draft, setDraft] = React.useState(() => ({ ...NEW_AGENT_DRAFT }));
  const set = (key: keyof AgentDraft, value: AgentDraftValue) => setDraft((d) => ({ ...d, [key]: value }) as AgentDraft);
  const { busy, save, dialog } = useAgentSave(say, async () => { edit.close(); await onCreated(); }, 'POST /api/agents 409');
  const nameReason = TidepoolRules.whyInvalidRegistryName(TidepoolRules.normalizeText(name));
  const ok = !nameReason && !TidepoolRules.whyBlank(draft.description) && !!draft.authority && !!draft.provider;
  const dirty = !TidepoolRules.whyBlank(name) || agentDraftDirty(draft, NEW_AGENT_DRAFT);
  useDirtySignal(edit, true, dirty);
  // creation offers the empty placeholder the edit form doesn't: a new agent
  // starts without an authority, an existing one always has one
  const authorityCreateOptions = [
    { value: '', label: 'select authority…' },
    ...authorityProfiles.map((n) => ({ value: n, label: n })),
  ];

  // creation is idempotent server-side, same posture as workspace creation
  const submit = () =>
    save(async (confirm) => {
      const created = await api('POST /api/agents', { body: { name: TidepoolRules.normalizeText(name), ...agentBody(draft), ...confirm } });
      // 静かな shadow は作らない(ADR 0117 決定2): 告げるのは応答で、判定ではない
      return created.shadows_built_in ? `${TidepoolRules.normalizeText(name)} — shadows the board's built-in agent of the same name` : undefined;
    }, 'added', TidepoolRules.normalizeText(name));

  return (
    <Card style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <span style={settingsCardLabel}>add an agent</span>
      <Input label="Name" error={nameReason} value={name} onChange={(e) => setName(e.target.value)}
        placeholder="letters, digits, - _ . — becomes agents/<name>.md, not renameable later" />
      <AgentFields draft={draft} set={set} authorityOptions={authorityCreateOptions}
        providerOptions={providerOptions}
        hostSkills={hostSkills} hostSkillsDegraded={hostSkillsDegraded} />
      <EditActions ok={ok} busy={busy} saveLabel="Add agent — commits to the registry"
        onSave={submit} onCancel={() => edit.close()} />
      {dialog}
    </Card>
  );
}

// The authority profile create form (issue #55 phase 3) — the 409
// confirm_required round trip rides on useProfileSave, same as the edit card.
function NewProfileForm({ agentNames, say, onCreated, edit }: {
  agentNames: string[];
  say: AppSay;
  onCreated: () => Promise<void> | void;
  edit: SettingsEditSlot;
}) {
  const { Card, Input } = window.TidepoolDesignSystem_8a0ead;
  const [name, setName] = React.useState('');
  const nameReason = TidepoolRules.whyInvalidRegistryName(TidepoolRules.normalizeText(name));
  const [guidance, setGuidance] = React.useState('');
  const [assignableTo, setAssignableTo] = React.useState<string[]>([]);
  const [merge, setMerge] = React.useState('');
  const [outwardCeiling, setOutwardCeiling] = React.useState('');
  const { busy, save, dialog } = useProfileSave(say, async () => { edit.close(); await onCreated(); }, 'POST /api/profiles 409');
  const dirty = !TidepoolRules.whyBlank(name) || !!guidance.trim() || assignableTo.length > 0
    || !!merge || !!outwardCeiling;
  useDirtySignal(edit, true, dirty);

  // 作成扉はプロフィールのフィールドすべてを常に載せる(ADR 0079 決定1 / ADR 0086 決定3)
  const submit = () => save(
    async (confirm) => {
      await api('/api/profiles', { name: TidepoolRules.normalizeText(name), guidance, assignable_to: assignableTo, merge, outward_ceiling: outwardCeiling, ...confirm });
    },
    'created', TidepoolRules.normalizeText(name),
  );

  return (
    <Card style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <span style={settingsCardLabel}>add an authority profile</span>
      <Input label="Name" error={nameReason} value={name} onChange={(e) => setName(e.target.value)}
        placeholder="letters, digits, - _ . — becomes authority/<name>.yaml, not renameable later" />
      <ProfileFields
        agentNames={agentNames}
        guidance={guidance} setGuidance={setGuidance}
        assignableTo={assignableTo} setAssignableTo={setAssignableTo}
        merge={merge} setMerge={setMerge}
        outwardCeiling={outwardCeiling} setOutwardCeiling={setOutwardCeiling} />
      <EditActions ok={!nameReason && !!merge && !!outwardCeiling} busy={busy} saveLabel="Add authority profile — commits to the registry"
        onSave={submit} onCancel={() => edit.close()} />
      {dialog}
    </Card>
  );
}

// Settings — the board's admin surface (issue #57 phase 3), restructured by
// #204 into a drilldown: an index of four sections, then a section, then one
// record that opens read-only. Board (display language #46, quiet hours #64,
// provider pace #126 / #5184) is the SQLite-backed half; workspaces, agents (#72) and
// authority profiles (#55) are the registry-backed half.
// biome-ignore lint/correctness/noUnusedVariables: rendered by webui/app.tsx — one concatenated bundle
function SettingsScreen({ say, memoryFocus, registerLeaveGuard }: {
  say: AppSay;
  /** opens on the Board section's memory list at this entry */
  memoryFocus: number | null;
  registerLeaveGuard: (guard: ((move: () => void) => boolean) | null) => void;
}) {
  const { Button, Card, NavRow, ScreenHeader } = window.TidepoolDesignSystem_8a0ead;

  // The three board-wide preferences (display language #46, quiet hours #64,
  // provider pace #126 / ADR 0030 / ADR 0532) are loaded here and saved by their own cards
  // on the Board screen — this level only holds the values the index summarises.
  const [displayLanguage, setDisplayLanguage] = React.useState('');
  // options come straight from GET (display-language.ts's canonical list) —
  // the UI never hardcodes the language list, so a board that adds a language
  // needs no WebUI change (issue #115).
  const [displayLanguageOptions, setDisplayLanguageOptions] = React.useState<string[]>([]);
  const [displayLanguageLoaded, setDisplayLanguageLoaded] = React.useState(false);
  // issue #1686: each of the six loaders takes its own failure — on mount and on a card's re-read after a save — and
  // the flag swaps the card for its unavailable face and flags the index Board row (no Edit there, so no way back)
  const [displayLanguageFailed, setDisplayLanguageFailed] = React.useState(false);
  const loadDisplayLanguage = async () => {
    try {
      const { language, options } = await api('GET /api/settings/display-language');
      setDisplayLanguage(language);
      setDisplayLanguageOptions([...options]);
      setDisplayLanguageLoaded(true);
    } catch {
      setDisplayLanguageFailed(true);
    }
  };
  React.useEffect(() => { loadDisplayLanguage(); }, []);

  const [conversationText, setConversationText] = React.useState<WireContract['GET /api/settings/conversation-text'] | null>(null);
  const [conversationTextFailed, setConversationTextFailed] = React.useState(false);
  const loadConversationText = async () => {
    try {
      setConversationText(await api('GET /api/settings/conversation-text'));
      setConversationTextFailed(false);
    } catch (_err) {
      setConversationTextFailed(true);
    }
  };
  React.useEffect(() => { loadConversationText(); }, []);

  // quiet hours: start/end are editable; tz is shown but only ever changed via
  // POST /api/settings/timezone (ADR 0022), which this screen never calls.
  const [quietHoursStart, setQuietHoursStart] = React.useState('');
  const [quietHoursEnd, setQuietHoursEnd] = React.useState('');
  const [quietHoursTz, setQuietHoursTz] = React.useState('');
  const [quietHoursLoaded, setQuietHoursLoaded] = React.useState(false);
  const [quietHoursFailed, setQuietHoursFailed] = React.useState(false);
  const loadQuietHours = async () => {
    try {
      const { start, end, tz } = await api('GET /api/settings/quiet-hours');
      setQuietHoursStart(start);
      setQuietHoursEnd(end);
      setQuietHoursTz(tz);
      setQuietHoursLoaded(true);
    } catch {
      setQuietHoursFailed(true);
    }
  };
  React.useEffect(() => { loadQuietHours(); }, []);

  // null → still loading
  const [providerPace, setProviderPace] = React.useState<(WireContract['GET /api/settings/provider-pace-offsets'] & WireContract['GET /api/settings/human-shares']) | null>(null);
  const [providerPaceFailed, setProviderPaceFailed] = React.useState(false);
  const loadProviderPace = async () => {
    try {
      const [offsets, shares] = await Promise.all([api('GET /api/settings/provider-pace-offsets'), api('GET /api/settings/human-shares')]);
      setProviderPace({ ...offsets, ...shares });
      setProviderPaceFailed(false);
    } catch {
      setProviderPaceFailed(true);
    }
  };
  React.useEffect(() => { loadProviderPace(); }, []);

  // execution settings (issue #545): table + defaults + the option lists, one GET
  const [executionSettings, setExecutionSettings] = React.useState<SettingsExecution | null>(null); // null → still loading
  const [executionSettingsFailed, setExecutionSettingsFailed] = React.useState(false);
  const loadExecutionSettings = async () => {
    try {
      setExecutionSettings(await api('GET /api/settings/execution'));
    } catch {
      setExecutionSettingsFailed(true);
    }
  };
  React.useEffect(() => { loadExecutionSettings(); }, []);

  const [memorySettings, setMemorySettings] = React.useState<WireContract['GET /api/settings/memory'] | null>(null); // null → still loading
  const [memorySettingsFailed, setMemorySettingsFailed] = React.useState(false);
  const loadMemorySettings = async () => {
    try {
      setMemorySettings(await api('GET /api/settings/memory'));
    } catch {
      setMemorySettingsFailed(true);
    }
  };
  React.useEffect(() => { loadMemorySettings(); }, []);

  const [metaReviewSettings, setMetaReviewSettings] = React.useState<WireContract['GET /api/settings/meta-review'] | null>(null); // null → still loading
  const [metaReviewStatus, setMetaReviewStatus] = React.useState<WireContract['GET /api/settings/meta-review/status'] | null>(null);
  const [metaReviewFailed, setMetaReviewFailed] = React.useState(false);
  const loadMetaReviewSettings = async () => {
    try {
      const [settings, status] = await Promise.all([api('GET /api/settings/meta-review'), api('GET /api/settings/meta-review/status')]);
      setMetaReviewSettings(settings);
      setMetaReviewStatus(status);
    } catch {
      setMetaReviewFailed(true);
    }
  };
  React.useEffect(() => { loadMetaReviewSettings(); }, []);

  // issue #1663: a failed read is not "0 rows" — the flag keeps the card up and flags the index row, like translateUsageFailed
  const [haltedRefires, setHaltedRefires] = React.useState<WireContract['GET /api/settings/execution/halted-refires']['halted'] | null>(null); // null → still loading, or failed
  const [haltedRefiresFailed, setHaltedRefiresFailed] = React.useState(false);
  const loadHaltedRefires = async () => {
    try {
      setHaltedRefires((await api('GET /api/settings/execution/halted-refires')).halted);
    } catch {
      setHaltedRefires(null);
      setHaltedRefiresFailed(true);
    }
  };
  React.useEffect(() => { loadHaltedRefires(); }, []);

  const [responseFloors, setResponseFloors] = React.useState<WireContract['GET /api/settings/response-floors']['floors'] | null>(null); // null → still loading, or failed
  const [responseFloorsFailed, setResponseFloorsFailed] = React.useState(false);
  React.useEffect(() => {
    api('GET /api/settings/response-floors')
      .then((r) => setResponseFloors(r.floors))
      .catch(() => setResponseFloorsFailed(true));
  }, []);

  // ADR 0093 決定5: read-only. null → still loading; the card only appears once
  // the board has answered, so "not logged in" is never shown speculatively.
  // A failed read is its own one-way flag (issue #1761): null alone cannot tell it from loading.
  const [githubLoggedIn, setGithubLoggedIn] = React.useState<boolean | null>(null);
  const [githubLoginFailed, setGithubLoginFailed] = React.useState(false);
  React.useEffect(() => {
    api('GET /api/settings/github')
      .then(({ loggedIn }) => setGithubLoggedIn(loggedIn))
      .catch(() => setGithubLoginFailed(true));
  }, []);

  // issue #273: 末尾の loading… カスケードには足さない —— これが読めなくても残りの
  // 設定は読めるので、board 全体を loading… に張り付かせない([] は「生成ゼロ」)
  const [translateUsage, setTranslateUsage] = React.useState<WireContract['GET /api/translate/usage']['records'] | null>(null); // null → still loading
  // 失敗はカードを消さずに面へ出す —— 読めなかったことが見えないと、この顔を
  // 足した理由(記録があることと検知されることは別)がそのまま欠ける
  const [translateUsageFailed, setTranslateUsageFailed] = React.useState(false);
  React.useEffect(() => {
    api('GET /api/translate/usage')
      .then(({ records }) => setTranslateUsage(records))
      .catch(() => setTranslateUsageFailed(true));
  }, []);


  const [workspaces, setWorkspaces] = React.useState<SettingsWorkspace[] | null>(null); // null → still loading
  // ADR 0082 決定1: 規約導出の着地先を合成するための基点 — { path, source }。
  // 読めていないうち(ロード中・503)は null で、着地先は一切見せない
  const [baseDir, setBaseDir] = React.useState<SettingsBaseDir | null>(null);
  const [unavailable, setUnavailable] = React.useState(false); // 503 — no registry configured
  const load = async () => {
    try {
      const res = await api('GET /api/workspaces');
      setWorkspaces(res.workspaces);
      setBaseDir(res.workspacesBaseDir);
    } catch {
      // 503 (no registry configured) and transport failures read the same:
      // there is nothing to administer from here
      setUnavailable(true);
      setWorkspaces([]);
    }
  };
  React.useEffect(() => { load(); }, []);
  // the issues a deleted workspace may have left the board's state labels on
  const [labelledIssues, setLabelledIssues] = React.useState<NonNullable<WireContract['DELETE /api/workspaces/:name']['labelled_issues']>>([]);

  const [agents, setAgents] = React.useState<SettingsAgent[] | null>(null); // null → still loading
  const [authorityProfiles, setAuthorityProfiles] = React.useState<string[]>([]);
  // the provider select's value+label options, server-supplied on the same GET
  // (registry.ts's PROVIDER_OPTIONS) so the client never hard-codes the enum
  const [providerOptions, setProviderOptions] = React.useState<SettingsOption[]>([]);
  const [agentsUnavailable, setAgentsUnavailable] = React.useState(false);
  const [orphanTiers, setOrphanTiers] = React.useState<SettingsAgents['orphanTiers']>([]);
  const loadAgents = async () => {
    try {
      const res = await api('GET /api/agents');
      setAgents(res.agents);
      setOrphanTiers(res.orphanTiers);
      setAuthorityProfiles(res.authorityProfiles);
      setProviderOptions([...res.providers]);
    } catch {
      setAgentsUnavailable(true);
      setAgents([]);
    }
  };
  React.useEffect(() => { loadAgents(); }, []);

  const [profiles, setProfiles] = React.useState<SettingsProfile[] | null>(null); // null → still loading
  const [profilesUnavailable, setProfilesUnavailable] = React.useState(false);
  const loadProfiles = async () => {
    try {
      const res = await api('GET /api/profiles');
      setProfiles(res.profiles);
    } catch {
      setProfilesUnavailable(true);
      setProfiles([]);
    }
  };
  React.useEffect(() => { loadProfiles(); }, []);

  // the skills picker's candidate source (issue #106): the host's enumerated
  // @host skills, loaded once for both the create form and every AgentCard.
  // Degrades to an empty list — the picker still works on scope words + free
  // entry, so a failed enumeration never blocks editing an agent's skills.
  const [hostSkills, setHostSkills] = React.useState<string[]>([]);
  const [hostSkillsDegraded, setHostSkillsDegraded] = React.useState(false);
  const loadSkills = async () => {
    try {
      const res = await api('GET /api/skills');
      setHostSkills(res.skills);
      setHostSkillsDegraded(res.degraded);
    } catch {
      setHostSkills([]);
      setHostSkillsDegraded(true);
    }
  };
  React.useEffect(() => { loadSkills(); }, []);
  // a created or edited profile must reach the agent Authority dropdown too —
  // that list rides on GET /api/agents (a separate load), so a profile change
  // refreshes both, else the #55 completion path (create profile → referencing
  // agent can spawn) needs a manual page reload
  const refreshAfterProfile = async () => { await loadProfiles(); await loadAgents(); };
  // The profile picker offers the registry's current agents.
  const agentNames = (agents ?? []).map((a) => a.name);
  const workspaceNames = (workspaces ?? []).map((w) => w.name);

  // name → icon, for rendering an assignable_to entry as the agent's own chip
  const agentIcons: Record<string, string> = {};
  (agents ?? []).forEach((a) => { if (a.icon) agentIcons[a.name] = a.icon; });

  // --- drilldown navigation (issue #204) ----------------------------------
  // stack: [] the index · ['board'] · ['<section>'] · ['<section>', '<name>'].
  // A record is addressed by name, not by list position: the lists reload on
  // every commit, and an index would silently re-point at a different entry.
  const [stack, setStack] = React.useState<string[]>(memoryFocus === null ? [] : ['board']);
  // at most one card — record or create form — is in edit mode across the whole
  // surface (決定4): `editing` holds its id, `dirty` whether it has unsaved work
  const [editing, setEditing] = React.useState<string | null>(null);
  const [dirty, setDirty] = React.useState(false);
  const [pending, setPending] = React.useState<{ move: () => void } | null>(null); // a move parked behind the discard dialog
  // read inside `guard`, which the tab guard below keeps across renders
  const unsaved = React.useRef(false);
  unsaved.current = editing !== null && dirty;

  // Runs `move` now, or parks it behind the discard dialog when the open card
  // has unsaved changes. Returns true when it parked it — the tab guard reads
  // that to hold the tab switch until the human answers.
  const guard = (move: () => void) => {
    if (unsaved.current) { setPending({ move }); return true; }
    move();
    return false;
  };
  const closeEdit = () => { setEditing(null); setDirty(false); };
  // the one edit slot, handed to every card that can enter edit mode
  const edit = {
    isOpen: (id: string) => editing === id,
    // `prime` fills the card's draft from the record. It runs with the open,
    // not before it, so a parked open (another card holds unsaved work) primes
    // only once the human has answered the discard dialog.
    open: (id: string, prime?: () => void) => guard(() => { if (prime) prime(); setEditing(id); setDirty(false); }),
    // `close` is the deliberate discard behind Cancel and the exit after a
    // successful save; `requestClose` is for a control that merely folds the
    // card away (the Add toggle), which must not drop a draft silently
    close: closeEdit,
    requestClose: () => guard(closeEdit),
    setDirty,
  };
  const go = (next: string[]) => guard(() => { setStack(next); closeEdit(); });
  // a failed read counts as loaded: it shows its unavailable face rather than holding loading… (issues #1663, #1686)
  const boardLoaded = (displayLanguageLoaded || displayLanguageFailed) && (!!conversationText || conversationTextFailed) && (quietHoursLoaded || quietHoursFailed) && (!!providerPace || providerPaceFailed)
    && (!!executionSettings || executionSettingsFailed) && (!!memorySettings || memorySettingsFailed) && (!!metaReviewSettings || metaReviewFailed)
    && (!!haltedRefires || haltedRefiresFailed) && (!!responseFloors || responseFloorsFailed);

  // a tab switch unmounts this screen, so it has to ask too (決定4)
  React.useEffect(() => {
    registerLeaveGuard((move) => guard(move));
    return () => registerLeaveGuard(null);
  }, []);

  // The three registry-backed sections, in one shape so the index, the list
  // level and the record level all read a section the same way — including
  // which card it renders, so no level re-tests which section it is in.
  const SECTIONS: {
    workspaces: SettingsSection<SettingsWorkspace>;
    agents: SettingsSection<SettingsAgent>;
    profiles: SettingsSection<SettingsProfile>;
  } = {
    workspaces: {
      title: 'Workspaces', singular: 'workspace', note: 'where tasks run',
      items: workspaces, unavailable,
      footnote: 'edits commit to the registry',
      indexSummary: (items) => `${items.length} · ${items.filter((w) => w.protected).length} protected`,
      rowIdentity: (w) => ({ label: w.name }),
      rowSummary: (w) => w.repo || w.path || '—',
      record: (rec) => <WorkspaceRecord ws={rec} baseDir={baseDir} say={say} onChanged={load} edit={edit} />,
      createForm: () => <NewWorkspaceForm baseDir={baseDir} say={say} onCreated={load} edit={edit} />,
      reload: load,
      deleteNote: 'removes the registry entry only — the checkout on this host is left where it is',
      deleteLead:
        'This workspace is being removed from the registry. The checkout on the host is left untouched — the board just stops knowing about it.',
      // ADR 0087 決定4: 残る checkout の場所は応答が運ぶ(WebUI が組み立てない)
      remove: async (confirm, name) => {
        const { checkout, labelled_issues = [] } = await api('DELETE /api/workspaces/:name', { params: { name }, body: confirm });
        setLabelledIssues(labelled_issues);
        return `checkout remains at ${checkout}`;
      },
      // ADR 0421 決定1: 削除は名前に残る完了 task の着地を終える —— 何を手放すかを、PR が GitHub に残ることと一緒に名指す
      deleteConfirmNote: (err) => {
        const ends = apiErrorDetail(err, 'DELETE /api/workspaces/:name 409')?.landing_ends ?? [];
        return ends.length === 0 ? null : (
          <div style={{ margin: '8px 0 0', fontSize: 'var(--text-sm)' }}>
            <p style={{ margin: '0 0 4px' }}>Deleting ends the landing of these completed tasks — the board will not push to, merge or close their PRs:</p>
            <ul style={{ margin: 0, paddingLeft: 18, display: 'flex', flexDirection: 'column', gap: 4 }}>
              {ends.map((task) => (
                <li key={task.id}>
                  {task.title} <span style={{ fontFamily: 'var(--font-mono)' }}>{task.id.slice(0, 8)}</span>
                  {task.pr_number !== null && ` — PR #${task.pr_number} stays on GitHub as it is`}
                  {task.pr_head_lacks_unpushed_content && '; its head lacks work the board had not pushed yet'}
                </li>
              ))}
            </ul>
          </div>
        );
      },
    },
    agents: {
      title: 'Agents', singular: 'agent', note: 'who does the work',
      items: agents, unavailable: agentsUnavailable,
      footnote: 'edits commit to agents/<name>.md in the registry',
      indexSummary: (items) => `${items.length} agents`,
      rowIdentity: (a) => ({ agentName: a.name, agentIcon: a.icon ?? '' }),
      // the built-in / shadows built-in mark (ADR 0117 決定2) — server-derived
      // (GET /api/agents), never decided here: the display only mirrors which
      // fugu the machine resolves. A built-in has no registry profile to show.
      rowSummary: (a) =>
        a.builtin ? 'built-in' : a.shadowsBuiltIn ? `${a.authority} · shadows built-in` : a.authority,
      record: (rec) => (
        <AgentRecord agent={rec} authorityProfiles={authorityProfiles} providerOptions={providerOptions}
          hostSkills={hostSkills}
          hostSkillsDegraded={hostSkillsDegraded} say={say} onChanged={loadAgents} edit={edit} />
      ),
      createForm: () => (
        <NewAgentForm authorityProfiles={authorityProfiles} providerOptions={providerOptions}
          hostSkills={hostSkills}
          hostSkillsDegraded={hostSkillsDegraded} say={say} onCreated={loadAgents} edit={edit} />
      ),
      reload: loadAgents,
      deleteNote: 'removes agents/<name>.md from the registry — past tasks still read the body at their own commit',
      deleteLead:
        'This agent is being removed from the registry. Its definition stays in git history, but the board stops offering it.',
    },
    profiles: {
      title: 'Authority Profiles', singular: 'authority profile',
      note: 'what the work is allowed to do',
      items: profiles, unavailable: profilesUnavailable,
      footnote: 'edits commit to authority/<name>.yaml in the registry',
      indexSummary: (items) => `${items.length} profiles`,
      rowIdentity: (p) => ({ label: p.name }),
      rowSummary: (p) => (p.assignable_to ?? []).join(', ') || '—',
      record: (rec) => (
        <ProfileRecord profile={rec} agentNames={agentNames} agentIcons={agentIcons}
          say={say} onChanged={refreshAfterProfile} edit={edit} />
      ),
      createForm: () => (
        <NewProfileForm agentNames={agentNames}
          say={say} onCreated={refreshAfterProfile} edit={edit} />
      ),
      reload: refreshAfterProfile,
      deleteNote: 'removes authority/<name>.yaml from the registry — an agent still pointing at it blocks the delete',
      deleteLead:
        'This authority profile is being removed from the registry. Its file stays in git history, but no agent can be pointed at it again.',
    },
  };
  // one cascade for "unreachable / still loading / here is the count", read by
  // the index (which counts its own way per section) and by each section header
  const sectionSummary = (s: SettingsSection<SettingsRecord>, count: (items: SettingsRecord[]) => string = (items) => `${items.length} registered`) =>
    s.unavailable ? 'no registry configured'
      : s.items === null ? 'loading…'
        : count(s.items);

  const sectionKey = stack[0]!;
  const recordName = stack[1]!;
  const sec: SettingsSection<SettingsRecord> | undefined = SECTIONS[sectionKey as SettingsSectionKey];
  const addId = `new:${sectionKey}`;
  const adding = editing === addId;

  let body;

  if (stack.length === 0) {
    // --- level 1: the index. Each row states its section's current state, so
    // the whole surface reads without opening anything.
    // ADR 0219 決定4・5: floor records and halted refires flag the Board row, each count shown only when non-zero;
    // a failed read flags it too, since a read nobody sees fail is the silence 決定4 is there to prevent (issue #1663)
    const floors = responseFloors?.length ?? 0;
    const halted = haltedRefires?.length ?? 0;
    // the editable cards' failed reads flag it too, in card order; the summary is then the flags alone (issue #1686)
    const boardFlags = [
      displayLanguageFailed ? displayLanguageUnavailable : null,
      conversationTextFailed ? conversationTextUnavailable : null,
      quietHoursFailed ? quietHoursUnavailable : null,
      providerPaceFailed ? providerPaceUnavailable : null,
      executionSettingsFailed ? executionSettingsUnavailable : null,
      haltedRefiresFailed ? haltedRefiresUnavailable : halted > 0 ? `${halted} halted refire${halted === 1 ? '' : 's'}` : null,
      responseFloorsFailed ? cutReadsUnavailable : floors > 0 ? `${floors} read${floors === 1 ? '' : 's'} cut` : null,
      memorySettingsFailed ? memorySettingsUnavailable : null,
      metaReviewFailed ? metaReviewUnavailable : null,
      githubLoginFailed ? githubLoginUnavailable : null,
      translateUsageFailed ? translationSpendUnavailable : null,
    ].filter((part) => part !== null);
    const rows: { key: string; label: string; summary: string; alert?: boolean }[] = [
      {
        key: 'board', label: 'Board',
        summary: boardFlags.length > 0
          ? boardFlags.join(' · ')
          : displayLanguageLoaded && quietHoursLoaded
            ? `${displayLanguage} · ${quietHoursStart}–${quietHoursEnd}`
            : 'loading…',
        alert: boardFlags.length > 0,
      },
      ...(Object.keys(SECTIONS) as SettingsSectionKey[]).map((key) => {
        const s: SettingsSection<SettingsRecord> = SECTIONS[key];
        return { key, label: s.title, summary: sectionSummary(s, s.indexSummary), alert: s.unavailable };
      }),
    ];
    body = (
      <React.Fragment>
        {/* the top of the stack keeps the screen-title shape every other tab
            uses; the levels below it wear ScreenHeader, whose h1 is the same
            size and inherits the same base.css heading treatment */}
        <div>
          <h1 style={{ fontSize: 'var(--text-xl)', margin: '0 0 2px' }}>Settings</h1>
          <p style={{ fontSize: 'var(--text-sm)', color: 'var(--text-secondary)', margin: 0 }}>
            the board's preferences, and the registry it works from
          </p>
        </div>
        <Card padding="0" style={{ overflow: 'hidden' }}>
          {rows.map((r, i) => (
            <NavRow key={r.key} label={r.label} summary={r.summary}
              testId={`settings-section-${r.key}`}
              summaryTone={r.alert ? 'alert' : 'muted'}
              divider={i > 0} first={i === 0} last={i === rows.length - 1}
              onClick={() => go([r.key])} />
          ))}
        </Card>
      </React.Fragment>
    );
  } else if (sectionKey === 'board') {
    // --- level 2 (board): the SQLite-backed preferences, one card each, then
    // the read-only board-state cards under their own subheading (#691)
    body = (
      <React.Fragment>
        <ScreenHeader title="Board" backLabel="Settings" meta="board-wide preferences, and the board's state" onBack={() => go([])} />
        {displayLanguageFailed ? <UnavailableSettingsCard title="display language" says={displayLanguageUnavailable} /> : displayLanguageLoaded && (
          <DisplayLanguageCard language={displayLanguage} options={displayLanguageOptions}
            say={say} onSaved={loadDisplayLanguage} edit={edit} />
        )}
        {conversationTextFailed ? <UnavailableSettingsCard title="conversation text" says={conversationTextUnavailable} /> : conversationText && (
          <ConversationTextCard setting={conversationText.setting} say={say} onSaved={loadConversationText} edit={edit} />
        )}
        {quietHoursFailed ? <UnavailableSettingsCard title="quiet hours" says={quietHoursUnavailable} /> : quietHoursLoaded && (
          <QuietHoursCard start={quietHoursStart} end={quietHoursEnd} tz={quietHoursTz}
            say={say} onSaved={loadQuietHours} edit={edit} />
        )}
        {/* a failed re-read keeps the card, and the draft being edited in it */}
        {!providerPace ? providerPaceFailed && <UnavailableSettingsCard title="provider pace" says={providerPaceUnavailable} /> : (
          <PaceCard offsets={providerPace.offsets} shares={providerPace.shares}
            quietHours={quietHoursLoaded ? { start: quietHoursStart, end: quietHoursEnd } : null}
            say={say} onSaved={loadProviderPace} edit={edit} />
        )}
        {/* one read behind three cards, so one face at the first card's place; tiers and the table wait on it below */}
        {executionSettingsFailed ? <UnavailableSettingsCard title="execution settings" says={executionSettingsUnavailable} /> : executionSettings && (
          <ExecutionDefaultsCard settings={executionSettings} say={say} onSaved={loadExecutionSettings} edit={edit} />
        )}
        {/* outside executionSettings: each card stands on its own read alone (issue #1663) */}
        {(haltedRefires || haltedRefiresFailed) && <HaltedRefiresCard rows={haltedRefires} say={say} onChanged={loadHaltedRefires} />}
        {(responseFloors || responseFloorsFailed) && <ResponseFloorsCard rows={responseFloors} />}
        {!executionSettingsFailed && executionSettings && (
          <React.Fragment>
            {/* a rename changes the tier names the agent list carries */}
            <TiersCard settings={executionSettings} say={say} edit={edit}
              onSaved={async () => { await Promise.all([loadExecutionSettings(), loadAgents()]); }} />
            {agents && !agentsUnavailable && (
              <AgentTiersCard settings={executionSettings} agents={agents} orphans={orphanTiers} say={say} edit={edit}
                onSaved={async () => { await Promise.all([loadExecutionSettings(), loadAgents()]); }} />
            )}
            <ExecutionTableCard settings={executionSettings} say={say} onSaved={loadExecutionSettings} edit={edit} />
          </React.Fragment>
        )}
        {memorySettingsFailed ? <UnavailableSettingsCard title="memory" says={memorySettingsUnavailable} /> : memorySettings && (
          <MemorySettingsCard settings={memorySettings} say={say} onSaved={loadMemorySettings} edit={edit} />
        )}
        {(displayLanguageLoaded || displayLanguageFailed) && (
          // the focus waits for every card above: one that loads later would push the entry back out of view.
          // An unreadable display language reads as English: no translation, no original field — never '', which
          // is not 'English' and would translate every entry (issue #1686)
          <MemoryEntriesCard workspaceNames={workspaceNames} agentNames={agentNames} language={displayLanguageFailed ? 'English' : displayLanguage}
            say={say} edit={edit} focus={boardLoaded ? memoryFocus : null} />
        )}
        {metaReviewFailed ? <UnavailableSettingsCard title="meta-review" says={metaReviewUnavailable} /> : metaReviewSettings && metaReviewStatus && (
          <MetaReviewSettingsCard settings={metaReviewSettings} status={metaReviewStatus} say={say} onSaved={loadMetaReviewSettings} edit={edit} />
        )}
        {!boardLoaded && (
          <Card style={{ fontSize: 'var(--text-sm)', color: 'var(--text-secondary)' }}>loading…</Card>
        )}
        <p style={settingsFootnote}>applies to every task the board picks up</p>
        {/* read-only state the board holds — not a preference, so outside the footer's claim (#691) */}
        {(githubLoggedIn !== null || githubLoginFailed || translateUsage !== null || translateUsageFailed) && (
          <p style={settingsCardLabel}>board state</p>
        )}
        {(githubLoggedIn !== null || githubLoginFailed) && <GitHubLoginCard loggedIn={githubLoggedIn} />}
        {(translateUsage !== null || translateUsageFailed) && <TranslateUsageCard records={translateUsage} />}
      </React.Fragment>
    );
  } else if (!sec) {
    body = <ScreenHeader title="Settings" backLabel="Settings" onBack={() => go([])} />;
  } else if (recordName === undefined) {
    // --- level 2 (a registry section): the names, with the create form behind Add
    body = (
      <React.Fragment>
        <ScreenHeader title={sec.title} backLabel="Settings" meta={sectionSummary(sec)} onBack={() => go([])}>
          {!sec.unavailable && sec.items && (
            <Button variant="ghost" size="sm" onClick={() => (adding ? edit.requestClose() : edit.open(addId))}>
              {adding ? 'Close' : 'Add'}
            </Button>
          )}
        </ScreenHeader>
        <p style={{ fontSize: 'var(--text-sm)', color: 'var(--text-secondary)', margin: 0 }}>{sec.note}</p>
        {sec.unavailable && (
          <Card style={{ fontSize: 'var(--text-sm)', color: 'var(--text-secondary)' }}>
            no registry configured on this board — {sec.title.toLowerCase()} need one
          </Card>
        )}
        {adding && sec.createForm()}
        {!sec.unavailable && sec.items === null && (
          <Card style={{ fontSize: 'var(--text-sm)', color: 'var(--text-secondary)' }}>loading…</Card>
        )}
        {!sec.unavailable && sec.items && sec.items.length === 0 && (
          <Card style={{ fontSize: 'var(--text-sm)', color: 'var(--text-secondary)' }}>
            none registered yet — Add is above
          </Card>
        )}
        {!sec.unavailable && sec.items && sec.items.length > 0 && (
          <Card padding="0" style={{ overflow: 'hidden' }}>
            {sec.items.map((it, i) => (
              <NavRow key={it.name} {...sec.rowIdentity(it)} summary={sec.rowSummary(it)}
                testId={`settings-record-${sectionKey}-${it.name}`}
                divider={i > 0} first={i === 0} last={i === sec.items!.length - 1}
                onClick={() => go([sectionKey, it.name])} />
            ))}
          </Card>
        )}
        <p style={settingsFootnote}>{sec.footnote}</p>
      </React.Fragment>
    );
  } else {
    // --- level 3: one record, read-only until Edit
    const items = sec.items ?? [];
    const idx = items.findIndex((x) => x.name === recordName);
    const rec = idx === -1 ? null : items[idx];
    body = (
      <React.Fragment>
        <ScreenHeader title={recordName} backLabel={sec.title}
          meta={rec ? `${sec.singular} · ${idx + 1} of ${items.length}` : sec.singular}
          onBack={() => go([sectionKey])} />
        {!rec && sec.items === null && (
          <Card style={{ fontSize: 'var(--text-sm)', color: 'var(--text-secondary)' }}>loading…</Card>
        )}
        {!rec && sec.items !== null && (
          <Card style={{ fontSize: 'var(--text-sm)', color: 'var(--text-secondary)' }}>
            no longer in the registry — it may have been removed outside the board
          </Card>
        )}
        {rec && sec.record(rec)}
        {/* 編集中は出さない: 未保存のカードを開いたまま消せると、破棄の問い
            (決定4)を素通りする */}
        {/* 組み込みは registry のエントリではないので削除の扉も出さない
            (ADR 0117 決定2)— サーバ側の門は残るが、通らない扉は見せない */}
        {rec && editing === null && !rec.builtin && (
          <DeleteRecord section={sec} sectionKey={sectionKey as SettingsSectionKey} name={recordName} say={say}
            onDeleted={async () => { await sec.reload(); go([sectionKey]); }} />
        )}
        <p style={settingsFootnote}>{sec.footnote}</p>
      </React.Fragment>
    );
  }

  return (
    <div style={{ padding: '20px 16px', display: 'flex', flexDirection: 'column', gap: 14 }}>
      {body}
      {/* a dialog only its button closes, not the toast: the board has forgotten these labels, so nothing can show the list again */}
      <PortalDialog open={labelledIssues.length > 0} title="The board's labels may still be on these issues"
        footer={<Button variant="secondary" onClick={() => setLabelledIssues([])}>Close</Button>}>
        <p style={{ margin: '0 0 8px', fontSize: 'var(--text-sm)' }}>
          The workspace is deleted, so the board no longer takes its state labels off. Remove them by hand on GitHub where they are still on:
        </p>
        <ul style={{ margin: 0, paddingLeft: 18, fontSize: 'var(--text-sm)' }}>
          {labelledIssues.map((issue) => `${issue.issue_repo}#${issue.number}`).map((name) => <li key={name}>{name}</li>)}
        </ul>
      </PortalDialog>
      <PortalDialog open={!!pending} title="Discard unsaved changes?" onClose={() => setPending(null)}
        footer={
          <React.Fragment>
            <Button variant="secondary" onClick={() => setPending(null)}>Keep editing</Button>
            <Button variant="danger" onClick={() => { const p = pending; setPending(null); closeEdit(); p!.move(); }}>
              Discard
            </Button>
          </React.Fragment>
        }>
        <p style={{ margin: 0, fontSize: 'var(--text-sm)' }}>
          The card you're editing has changes that were never saved. Leaving now drops them.
        </p>
      </PortalDialog>
    </div>
  );
}
