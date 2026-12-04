export const meta = {
  name: 'super-board-wave',
  description: 'Drain one super-board wave: classify, then build → qa → review per card (lifecycles per run.md)',
  whenToUse: 'Launched by the super-board run-workflow backend with args from super-board-wave-plan.sh. Not for direct ad-hoc use.',
  phases: [
    { title: 'Pre-flight', detail: 'per Ready card: already done? in progress? file overlap? unclear? (run.md → Builder pre-flight)' },
    { title: 'Classify', detail: 'haiku router: kind (feature | bug | qa) + complexity per Ready card' },
    { title: 'Build', detail: 'Builder lifecycle (run.md): worktree, branch, draft PR' },
    { title: 'QA', detail: 'Tester lifecycle (run.md): test plan, evidence, screenshots' },
    { title: 'Review', detail: 'Reviewer lifecycle (run.md): gates, rerun tests, merge' },
  ],
}

// args = {
//   configPath: '.claude/super-board/configs/<slug>.json',
//   cards: [{ number, status, title, lane, labels }],  // output of super-board-wave-plan.sh
//     lane: 'build' | 'qa' | 'review' — a Ready card labelled `qa` has lane 'qa'
//     and skips the Builder; every other Ready card is built first (v3.0.0).
//   tier: 'low' | 'medium' | 'high' (optional, default 'medium'),  // run model ladder
// }
// The harness can deliver `args` as a JSON-encoded string (the tool param is
// untyped) — normalize before validating.
const input = (() => {
  if (typeof args !== 'string') return args
  try { return JSON.parse(args) } catch { return args }
})()
if (!input || !Array.isArray(input.cards) || !input.configPath) {
  throw new Error('super-board-wave needs args {configPath, cards:[{number,status,title,lane}]}')
}
// `variant` was removed in v3.0.0; the planner refuses a "qa-only" config, so a
// wave launched with one is a stale caller. Refuse rather than guess.
if (input.variant && input.variant !== 'full') {
  throw new Error(`super-board-wave: variant "${input.variant}" was removed in v3.0.0 — labels route cards; run /super-board onboard to upgrade`)
}
// Lane for a card entering at Ready: the planner's `lane`, else its labels.
const labelsOf = (card) => (card.labels || []).map((l) => String(l).toLowerCase())
const readyLane = (card) => card.lane || (labelsOf(card).includes('qa') ? 'qa' : 'build')
// Fix pass (run.md → "Builder (fix pass)"). Measured 2026-11 on two boards: half of all
// lane tokens went to rounds 2+, and every Reviewer bounce re-ran classify, pre-flight,
// a full QA pass and the truth-check on a card whose scope, type and file overlap were
// already settled. A Ready card back from a bounce skips classify and pre-flight; the
// Builder fixes the open findings and hands straight to Review unless QA sent it back.
const isFixPass = (card) => card.status === 'Ready' && readyLane(card) === 'build' &&
  labelsOf(card).some((l) => /^loop:rebuild-\d+$/.test(l))
if (input.tier && !['low', 'medium', 'high'].includes(input.tier)) {
  throw new Error(`super-board-wave: unknown tier "${input.tier}" — use low | medium | high`)
}

let halted = false
// Valid form per --kind, from validate() in scripts/super-board-github-read.py (#32).
const READ_SHAPES = [
  `Read shapes (helper: .claude/bin/super-board-github-read.py --kind <kind> -- <gh args>):`,
  `- issue title+body: --kind issue -- issue view <N> --json number,title,body`,
  `- issue comments: --kind comments -- api repos/{owner}/{repo}/issues/<N>/comments --paginate --slurp (zero comments = [[]]; gh refuses --slurp with --jq, so filter the output afterwards)`,
  `- other JSON, incl. maybe-empty lists: --kind json -- <gh args> (no --jq that prints a plain string)`,
  `- PR branch+head: --kind head -- pr view <N> --json headRefName,headRefOid --jq '"\\(.headRefName) \\(.headRefOid)"'`,
  `- PR body+head: --kind body -- pr view <N> --json body,headRefOid`,
  `- PR metadata: --kind metadata -- pr view <N> --json files,labels,body,additions,deletions,changedFiles`,
  `- issue state: --kind state -- issue view <N> --json state --jq .state`,
  `A read whose output misses its shape exits 64 for that call only and prints the valid form: fix the read, do not halt.`,
].join('\n')
const READ_FAILURE = READ_SHAPES + '\n' + `Verification-readiness exit 9 means missing/unusable config.verify_commands: preserve card/worktree/approval/claims, report status=halted (preflight verdict=halted), stop dispatch, repair project configuration before explicit restart; no Build bounce or automatic retries. ` + `Required GitHub reads use .claude/bin/super-board-github-read.py: three total attempts, exit 79 means run halted. Check --check before any GitHub write, migration, or merge. On exit 79 preserve worktree/card/approval/claims, make no more GitHub calls, and report status=halted (preflight verdict=halted). Never retry a mutation. Config: ${input.configPath}.`

const CLASSIFY_SCHEMA = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: ['feature', 'bug', 'qa'] },
    status: { type: 'string', enum: ['ok', 'halted'] },
    complexity: { type: 'string', enum: ['low', 'medium', 'high'] },
  },
  required: ['kind', 'complexity'],
}

const STAGE_SCHEMA = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['advanced', 'bounced', 'blocked', 'human-gate', 'failed', 'halted'] },
    column: { type: 'string' },
    detail: { type: 'string' },
    prUrl: { type: 'string' },
    branch: { type: 'string' },
    // Review lane only, on a re-review: how round 1 graded the prior report.
    priorFindings: {
      type: 'object',
      properties: {
        fixed: { type: 'integer' },
        notFixed: { type: 'integer' },
        noLongerApplies: { type: 'integer' },
      },
    },
  },
  required: ['status', 'column', 'detail'],
}

const LANE = {
  build:  { skill: 'super-build',  section: 'Builder',  phase: 'Build' },
  qa:     { skill: 'super-qa',     section: 'Tester',   phase: 'QA' },
  review: { skill: 'super-review', section: 'Reviewer', phase: 'Review' },
  merged: { skill: 'super-review', section: 'Reviewer', phase: 'Review' },
}

// The merge-race guard used to live here, as a promise chain around the whole
// Review lane. It is gone on purpose (2026-08-20).
//
// It guarded the right thing in the wrong place. Squash-merges into one base
// branch do race — but serialising the entire lane also serialised reading the
// diff, rerunning the suite and the truth-check, none of which touch the base.
// On a wide wave that made Review the throughput ceiling for work that could
// have run in parallel. It was also invisible to the `claude-p` backend and to a
// second orchestrator on another machine, because a JS promise cannot be seen
// from another process.
//
// The mutex now sits at the merge step itself, in super-board-merge-gate.sh, as
// an atomic mkdir lock the Reviewer takes for the seconds it needs — and the
// freshness check runs INSIDE that lock, so nothing can move the base between
// the proof and the merge. See run.md → Reviewer lifecycle step 5.

// Review remembers: a card back in Review after a bounce is graded against the
// last Reviewer report first (run.md → Reviewer step 3b). The lookup is one gh
// call by marker, so the lane does it — this script never sees PR comments.
const REVIEW_MEMORY = [
  `Before reviewing, load prior_report: the newest PR comment containing "<!-- super-review:report -->" (run.md → Reviewer step 3b).`,
  `None → first review, behave as usual. Found → round 1 marks each prior finding fixed / not fixed / no longer applies;`,
  `any not fixed → bounce again listing them. Edit that report comment in place (keep R-ids), never post a second one. Report the counts as priorFindings.`,
  // Independent pass (run.md → Reviewer step 3): hypotheses before the builder's account.
  `Read the issue ACs and the diff before the builder's PR summary; form your own hypotheses, then check their claims.`,
  `Class every finding Gap / Bug / Verification miss / Scope drift / Over-engineering, and list what you verified correct.`,
  // Simplest-solution pass (super-review step 3): Should fix at most, never a bounce on its own.
  `Run ponytail:ponytail-review on the merge-base diff (inline ladder if the plugin is absent); Over-engineering never blocks merge alone.`,
  // Truth-check brief is fixed (super-review → Adversarial mode); a hand-written one once made over-building blocking.
  `Truth-check verdicts come from the workflow's own sub-agents (listed below). After collecting, reclass any Over-engineering Blocker to Should fix; it never decides merge or bounce.`,
  // 2026-11: cards went a full round for a stale line number in the PR body.
  `A wrong or stale file:line citation in the PR body, author notes or a comment is a Nit: it never bounces a card on its own.`,
  // Merge policy + migrations live in the gate (run.md → Merge protocol step 5).
  `Merge only via super-board-merge-gate.sh. Exit 7 = merge_policy says a human merges (money/auth/schema/size): Blocked with the 🙋 template quoting its human-gate lines; To unblock = merge it yourself, or comment done to approve.`,
  `Exit 8 = 🙋 needs you (migration for a DB the robot may not touch, failed migrate, declared human step): Blocked with the 🙋 template, exact commands from its needs-you lines, label needs-you.`,
]

// GitHub budget (rate-limit-etiquette.md → "Price list"). Measured 2026-10-04: a
// 3-card wave spent ~2,850 of 5,000 GraphQL points/hr, nearly all of it lanes
// finding a card with `gh project item-list` (~203 points on a 131-card board)
// and its Status options with `gh project field-list` (101) before each move.
const BOARD_IO = () =>
  `Board moves and reads: .claude/bin/super-board-card.sh --config ${input.configPath} move <issue> <Status> ` +
  `(1 GraphQL point) · status <issue> · items. Comments, labels, PR reads: REST per .claude/skills/super-board/references/rate-limit-etiquette.md → "Price list". Read GitHub once per decision, never in a sleep loop.`

// The orchestrator resolves every remaining chain before claims. The runtime has
// no subprocess API; each worker repeats the deterministic CLI before its writes.
const SKILLS_CHECK = (cards, lane) => [
  `First operation, before worktree creation, classification, comments, labels or moves: run python3 .claude/bin/super-board-skills-ready.py --root "$PWD" --host claude --cards - --hydrate${lane ? ' --lane ' + lane : ''},`,
  `with this JSON array as stdin (data, never interpolate a body into shell code): ${JSON.stringify(cards)}.`,
  `Exit 10 means status=halted (preflight verdict=halted), detail beginning "skills-readiness:"; preserve all existing claims/worktrees/approval evidence. Exit 64 means invalid input: halt and repair it. Exit 79 uses the read halt policy.`,
  `Load the exact resolved_path files. Only declared fallback IDs are allowed. Before using a conditional/custom helper repeat this CLI with --require <exact-name>.`,
].join('\n')

// Lanes of one wave share the session scratchpad. On 2026-10-25 a Builder posted 20 author
// notes another card's lane had left there under a generic name, so every lane gets its own folder.
const SCRATCH = (who) =>
  `Temp files (comment and PR body drafts, author notes, logs): only under <scratchpad>/${who}/, never the scratchpad root or another lane's folder; read nothing you did not write there yourself.`

// Fix pass lines (run.md → "Builder (fix pass)" and Reviewer step 3c).
const FIX_BUILD = [
  `This card is a fix pass: follow run.md → "Builder (fix pass)", not the first-pass Builder.`,
  `Fix only the open rows of the newest PR comment containing "<!-- super-review:report -->" and the unresolved [builder] threads. No new scope.`,
  `Before your first commit, note the PR head SHA; your [builder] [report] comment carries it as the line "Fix-pass from: <sha>".`,
  `Merge origin/<base_branch> into the branch before you push. Conflict → git merge --abort, change nothing else, move the card to Ready with loop:rebase (run.md → "The rebase pass"), status=bounced.`,
  `Run every config.verify_commands command on the final head. Red that you cannot fix → status=failed.`,
  `Exit: move the card Building → Review (QA is skipped; the Reviewer reruns the checks), status=advanced, column=Review.`,
  `Exception: if the newest "[qa] [report] ❌" PR comment is newer than the newest super-review report, QA sent this card back: follow "Builder (rebuild)" and move it Building → QA as usual (column=QA).`,
]
const FIX_REVIEW = [
  `Fix pass: QA did not run on this head (run.md → Reviewer step 3c). The builder's [builder] [report] comment names "Fix-pass from: <sha>"; the fix diff is <sha>..head.`,
  `Step 5: with no Tester "Local tests:" line for this head, run every config.verify_commands command. Also run pr-security-review on the fix diff; a kept finding is a [builder] bounce.`,
  `Fresh pass scope: the fix diff plus the prior findings. Outside the fix diff, only a Bug or a Gap against an AC bounces; anything else goes in the report as Should fix or Nit, no bounce.`,
]

const lanePrompt = (lane, card) => [
  SKILLS_CHECK([card], lane),
  READ_FAILURE,
  `Run ${LANE[lane].skill} on issue #${card.number} ("${card.title}") for a super-board workflow wave.`,
  `Read .claude/skills/super-board/references/run.md → "${LANE[lane].section}" lifecycle and follow it EXACTLY:`,
  `create your own worktree under .claude/worktrees/, work on the issue branch, post the required PR/issue comments,`,
  `move the project card yourself, clean up the worktree on exit. Config: ${input.configPath}.`,
  SCRATCH(`issue-${card.number}-${lane}`),
  BOARD_IO(),
  `Commits, PR title, PR body blocks, comments: .claude/skills/super-board/references/writing-standard.md. Rewrite only your own PR body blocks, with .claude/bin/super-board-pr-body.sh.`,
  `Commit subjects and PR titles: if ${input.configPath} sets commit_style "host", use the host repo's own commit format from its AGENTS.md (writing-standard.md § 1 → Host commit style).`,
  ...(lane === 'review' ? REVIEW_MEMORY : []),
  ...(lane === 'review' ? [...priorLines(card.prior), ...truthLines(card.truth)] : []),
  ...(card.fixPass ? (lane === 'build' ? FIX_BUILD : lane === 'review' ? FIX_REVIEW : []) : []),
  ...(lane === 'qa' && card.status === 'Ready'
    ? [`This card is labelled qa: it skips Building. Move it Ready → QA yourself, create the issue branch from the base branch, and test what is already there (run.md → "qa cards").`]
    : []),
  ``,
  `Report your exit via structured output:`,
  `- status=advanced  → card moved forward (Building→QA, QA→Review, Review→Done/merged)`,
  `- status=bounced   → card moved backward (QA fail → Ready, Reviewer bounce → Ready/QA)`,
  `- status=blocked or human-gate → you wrote the Block template and moved the card to Blocked`,
  `- status=halted    → required service evidence or verification configuration is unavailable; leave card state unchanged and stop the run`,
  `- status=failed    → you could not complete the lifecycle (say why in detail)`,
  `column = the column the card is in when you exit. detail = one line. Include prUrl/branch when they exist.`,
].join('\n')

// A human merged the gated PR at the reviewed head (planner lane "merged"). On 2026-10-24
// a full session-model Reviewer ran for each of 12 such cards only to confirm the merge, so
// this lane does the bookkeeping alone, on a cheap model, and never reviews again.
const mergedPrompt = (card) => [
  READ_FAILURE,
  `Issue #${card.number} ("${card.title}") is Blocked on a human merge that already happened: PR #${card.merged.pr} was merged at the reviewed head ${card.merged.head} as ${card.merged.merge}. Config: ${input.configPath}.`,
  `Do only the Done bookkeeping of .claude/skills/super-board/references/run.md → Reviewer → "Merge protocol" steps 3-4. No review, no tests, no worktree.`,
  `1. Prove it landed: git fetch origin <base_branch>, then git merge-base --is-ancestor ${card.merged.merge} origin/<base_branch>. Not an ancestor → change nothing and return status=failed with the reason.`,
  `2. Edit the newest PR comment containing "<!-- super-review:report -->" in place to merged (next round, findings unchanged). Rewrite the PR status block (✅ Merged · <sha>) and append the history row with .claude/bin/super-board-pr-body.sh.`,
  `3. Close issue #${card.number} if still open, remove its needs-you labels, move the card to Done.`,
  SCRATCH(`issue-${card.number}-merged`),
  BOARD_IO(),
  `Comments: .claude/skills/super-board/references/writing-standard.md.`,
  `Report via structured output: status=advanced, column=Done, detail = one line with the merge sha; or status=failed / halted with the reason.`,
].join('\n')
const mergedModel = (input.tier || 'medium') === 'low' ? 'haiku' : 'sonnet'

// Truth-check (super-review → "Adversarial mode"). A lane agent has no tool to spawn
// sub-agents, so 21 reviews on 2026-10-23..24 ran both roles inline and graded their own
// work (78-90, never below the 70 threshold). The workflow runs the two skeptics itself,
// each in a fresh context, and hands their verdicts to the Reviewer.
const TRUTH_SCHEMA = {
  type: 'object',
  properties: {
    skipped: { type: 'boolean' },
    confidence: { type: 'integer' },
    findings: { type: 'array', items: { type: 'string' } },
    detail: { type: 'string' },
  },
  required: ['skipped', 'detail'],
}
const TRUTH_ROLES = {
  'Code-grounder': 'verify every file:line the PR cites still exists and does what the PR claims.',
  Historian: 'git blame the changed lines; look for ADRs, prior incidents, reverted attempts.',
}
const truthPrompt = (role, card) => [
  READ_FAILURE,
  `Find the open PR that closes issue #${card.number} ("${card.title}"), then fill and follow the brief below. You write nothing: no comments, labels, moves or commits.`,
  `Skip first: read truth_gate from ${input.configPath} (default "non-trivial"). "off", or "non-trivial" with a merge-base diff under 10 lines and no security / migration / payments / auth label → return skipped=true.`,
  `Otherwise get the ACs from the issue, the merge-base diff with local git (git fetch origin, then git diff origin/<base_branch>...origin/<head branch>), and the builder's summary from the PR body.`,
  SCRATCH(`issue-${card.number}-truth-${role.toLowerCase()}`),
  '',
  `You are the ${role} in an adversarial truth-check of the PR.`,
  `Job: ${TRUTH_ROLES[role]}`,
  `Read the issue ACs and the diff first and form your own hypotheses. Only then read the`,
  `builder's summary, as claims to check, not as the frame.`,
  `Budget: at most 50 gh calls; prefer local git. Over budget: confidence "insufficient_data".`,
  // 2026-11: skeptics ran validate/jest 500+ times on a head the Reviewer reruns anyway.
  `Run no installs, builds, linters or tests: read code, the diff and git history only. The Reviewer reruns the checks.`,
  `Class every finding: Gap / Bug / Verification miss / Scope drift / Over-engineering / No issue.`,
  `Severity: Blocker / Should fix / Nit.`,
  `Over-engineering is ALWAYS Should fix and NEVER Blocker on its own. It does not lower your`,
  `confidence score.`,
  `Confidence 0-100 = how sure you are the PR's claims are true and the code does what the ACs`,
  `ask. Design taste and over-building do not count against it.`,
  `Return: findings (class, severity, file:line, one line each) and confidence (omit it for insufficient_data).`,
].join('\n')
// Skeptics need real reasoning but not the session model on every review. They read
// code and git only, so sonnet carries the medium tier (opus took 15% of lane tokens, 2026-11).
const truthModel = { low: 'sonnet', medium: 'sonnet', high: undefined }[input.tier || 'medium']
const runTruth = async (card) => {
  const out = await parallel(Object.keys(TRUTH_ROLES).map((role) => () =>
    agent(truthPrompt(role, card), { label: `truth:${role}:#${card.number}`, phase: 'Review', schema: TRUTH_SCHEMA, ...(truthModel ? { model: truthModel } : {}) })
      .then((r) => ({ role, ...(r || { skipped: false, confidence: null, detail: 'agent returned no result' }) }))))
  return out.filter(Boolean)
}
// Re-review gate. A Reviewer that finds any prior finding not fixed bounces again and
// skips the fresh pass (run.md → Reviewer step 3b), so two skeptics run before it would
// check a head nobody reviews. On a card back from a bounce (a loop:* label), one cheap
// agent grades the prior report first; any finding still open skips the truth-check.
const PRIOR_SCHEMA = {
  type: 'object',
  properties: {
    priorReport: { type: 'boolean' },
    notFixed: { type: 'array', items: { type: 'string' } },
    detail: { type: 'string' },
  },
  required: ['priorReport', 'notFixed', 'detail'],
}
const priorPrompt = (card) => [
  READ_FAILURE,
  `Find the open PR that closes issue #${card.number} ("${card.title}"). Load the newest PR comment containing "<!-- super-review:report -->". You write nothing.`,
  `None → priorReport=false, notFixed=[]. Found → for every finding row not already ✅ fixed or no longer applies, check the PR's current head (local git, git fetch origin first):`,
  `still present → list it in notFixed as "<R-id> <file:line> <why it still holds>". Nits never count: a Nit does not bounce a card.`,
  SCRATCH(`issue-${card.number}-prior`),
].join('\n')
const priorModel = (input.tier || 'medium') === 'low' ? 'haiku' : 'sonnet'
const isReReview = (card) => labelsOf(card).some((l) => l.startsWith('loop:'))
const runReviewPrep = async (card) => {
  if (isReReview(card)) {
    const prior = await agent(priorPrompt(card), { label: `prior:#${card.number}`, phase: 'Review', model: priorModel, schema: PRIOR_SCHEMA })
    if (prior && prior.priorReport && (prior.notFixed || []).length) return { prior }
  }
  return { truth: await runTruth(card) }
}
const priorLines = (prior) => !prior ? [] : [
  `Truth-check was NOT run: a pre-check graded the prior report and found these still open: ${prior.notFixed.join(' | ')}.`,
  `Verify them yourself (step 3b). Any not fixed → bounce without the fresh pass, as usual. If you find every one fixed after all and go on to a fresh pass, run the truth-check inline as the fallback and say "truth inline (pre-check wrong)" in detail.`,
]
const truthLines = (truth) => !truth || !truth.length ? [] : truth.every((t) => t.skipped)
  ? [`Truth-check: both workflow sub-agents skipped it under truth_gate (${truth[0].detail}). Do not run it yourself.`]
  : [
    `Truth-check already ran in this workflow as two independent sub-agents. Do NOT run it inline or spawn your own;`,
    `apply super-review → "Adversarial mode" → "After collecting" and the MINIMUM rule to these verdicts (no confidence = insufficient_data):`,
    ...truth.map((t) => `- ${t.role}: confidence ${t.confidence ?? 'insufficient_data'} · ${t.detail} · findings: ${(t.findings || []).join(' | ') || 'none'}`),
  ]

// Run-tier model ladders. Card complexity indexes into the active ladder;
// undefined = inherit the session model (the strongest available — e.g.
// Fable/Opus). Cards entering past Ready (cls null, never classified)
// always inherit the session model.
//   low    (run --low):  haiku / sonnet / opus
//   medium (default):    sonnet / opus / session
//   high   (run --high): opus for every card
const LADDERS = {
  low: { low: 'haiku', medium: 'sonnet', high: 'opus' },
  medium: { low: 'sonnet', medium: 'opus', high: undefined },
  high: { low: 'opus', medium: 'opus', high: 'opus' },
}
const ladder = LADDERS[input.tier || 'medium']
const tierFor = (cls) => (cls ? ladder[cls.complexity] : undefined)
// The classify router writes no code — haiku is fine except on --high runs.
const classifyModel = (input.tier || 'medium') === 'high' ? 'sonnet' : 'haiku'

const runLane = async (lane, card, model, history) => {
  if (halted) {
    const result = { status: 'halted', column: card.status, detail: 'run halted; preserve work and repair the reported readiness or evidence problem' }
    history.push({ lane, ...result })
    return result
  }
  const r = await agent(lane === 'merged' ? mergedPrompt(card) : lanePrompt(lane, card), {
    label: `${lane}${card.fixPass && lane === 'build' ? '-fix' : ''}:#${card.number}`,
    phase: LANE[lane].phase,
    schema: STAGE_SCHEMA,
    ...(model ? { model } : {}),
  })
  const result = r || { status: 'failed', column: 'unknown', detail: `${lane} agent returned no result` }
  if (result.status === 'halted') halted = true
  history.push({ lane, ...result })
  return result
}

// Builder pre-flight (run.md → "Builder pre-flight"). Before ANY Ready card
// reaches runLane('build'), a fresh cheap agent asks: already merged? already
// being built (open PR or another card)? same files as an open PR? unclear?
// One agent per batch of PREFLIGHT_BATCH cards, so the three gh list calls in
// super-board-preflight.sh are paid once per batch, not once per card.
// Outcomes: proceed · hold (agent wrote the Block template, card → Blocked) ·
// sequence (card → Blocked with `blocked-by:` the overlapping PR's issue, so the
// wave-start sweep frees it; or proceed with a conflict note when that PR closes
// no issue) · skipped (pre-flight blind — card stays Ready for the next wave).
// A card the agent did not answer for is skipped, never built unchecked.
const PREFLIGHT_SCHEMA = {
  type: 'object',
  properties: {
    verdicts: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          number: { type: 'integer' },
          verdict: { type: 'string', enum: ['proceed', 'hold', 'sequence', 'skipped', 'halted'] },
          column: { type: 'string' },
          blockedBy: { type: 'array', items: { type: 'integer' } },
          detail: { type: 'string' },
        },
        required: ['number', 'verdict', 'detail'],
      },
    },
  },
  required: ['verdicts'],
}
const PREFLIGHT_BATCH = 5
const preflightModel = (input.tier || 'medium') === 'low' ? 'haiku' : 'sonnet'
const preflightPrompt = (batch) => [
  SKILLS_CHECK(batch),
  READ_FAILURE,
  `Builder pre-flight for issues ${batch.map((c) => `#${c.number} ("${c.title}")`).join(', ')}. Config: ${input.configPath}.`,
  `Read .claude/skills/super-board/references/run.md → "Builder pre-flight" and follow it EXACTLY. You write no code.`,
  `Other cards in this wave: ${JSON.stringify(input.cards.map(({ number, status, title }) => ({ number, status, title })))}`,
  `Run .claude/bin/super-board-preflight.sh once for the whole batch, then judge its candidates semantically.`,
  `hold / sequence-behind → post the Block template (block-template.md) and move the card to Blocked yourself.`,
  `Two Ready cards overlapping each other with no open PR: the lower-numbered one proceeds; sequence only the other, blockedBy [the lower]. Never both.`,
  `A sequence with nothing to wait on (empty blockedBy) leaves the card in Ready: return column Ready and it builds.`,
  SCRATCH(`preflight-${batch.map((c) => c.number).join('-')}`),
  BOARD_IO(),
  `Return one verdict per issue: proceed | hold | sequence | skipped (pre-flight blind). Never drop a card silently.`,
].join('\n')

// Only cards the Builder will take are pre-flighted; `qa` cards skip Building.
const ready = input.cards.filter((c) => c.status === 'Ready' && readyLane(c) === 'build' && !isFixPass(c))
const verdicts = new Map()
const batches = []
for (let i = 0; i < ready.length; i += PREFLIGHT_BATCH) batches.push(ready.slice(i, i + PREFLIGHT_BATCH))
await Promise.all(batches.map(async (batch) => {
  const r = await agent(preflightPrompt(batch), {
    label: `preflight:${batch.map((c) => '#' + c.number).join(',')}`,
    phase: 'Pre-flight',
    model: preflightModel,
    schema: PREFLIGHT_SCHEMA,
  })
  for (const v of (r && r.verdicts) || []) {
    verdicts.set(v.number, v)
    if (v.verdict === 'halted') halted = true
  }
}))
// sequence with nothing to wait on = proceed with a conflict note (the agent posted it).
// No column and an empty blockedBy is the same case: nothing to wait on never parks a
// card (2026-10-03: #180/#181 each "sequenced" behind the other, neither built).
const preflightGo = (card) => {
  const v = verdicts.get(card.number)
  if (!v) return false
  if (v.verdict === 'proceed') return true
  return v.verdict === 'sequence' && (v.column === 'Ready' ||
    (!v.column && Array.isArray(v.blockedBy) && v.blockedBy.length === 0))
}
const preflightExit = (card) => {
  const v = verdicts.get(card.number) ||
    { verdict: 'skipped', detail: 'pre-flight returned no verdict — not built unchecked; retried next wave' }
  return {
    lane: 'preflight',
    status: v.verdict === 'halted' ? 'halted' : v.verdict === 'skipped' ? 'failed' : 'blocked',
    column: v.column || (['skipped', 'halted'].includes(v.verdict) ? 'Ready' : 'Blocked'),
    detail: `${v.verdict}: ${v.detail}`,
  }
}

const results = await pipeline(
  input.cards,
  // Stage 1: classify cards entering at Ready (router for model tiering)
  async (card) => {
    if (halted) return { card, cls: null }
    if (card.status !== 'Ready') return { card, cls: null }
    // A fix pass was classified on its first pass; its type label is already set.
    if (isFixPass(card)) return { card, cls: null }
    const labels = labelsOf(card)
    const typed = ['qa', 'bug', 'feature'].find((l) => labels.includes(l))
    const cls = await agent(
      SKILLS_CHECK([card]) + '\n' + READ_FAILURE + '\n' + `Read GitHub issue #${card.number} ("${card.title}") — body (--kind issue) and all comments (--kind comments) — with the read shapes above. ` +
      `Classify it: kind (feature|bug|qa) and complexity (low|medium|high) judged by the scope of change required. ` +
      (typed
        ? `Its label says "${typed}": return kind "${typed}" — the label routes the card, you never override it.`
        : `It has no type label, so it is built (no label = Building). Return feature or bug — never qa, ` +
          `which only a person sets. Existing docs/ux/tests/refactor/tech-debt rows keep their label chain: classify complexity without adding feature/bug. For a truly untyped card, re-run skills-ready against a copy of this card with the proposed label before any label write, then add that label: gh issue edit ${card.number} --add-label <kind>.`),
      { label: `classify:#${card.number}`, phase: 'Classify', model: classifyModel, schema: CLASSIFY_SCHEMA }
    )
    if (cls && cls.status === 'halted') halted = true
    return { card, cls }
  },
  // Stage 2: lane chain — entry point depends on the card's current column.
  // A non-'advanced' exit ends the chain; the next wave re-selects the card
  // from wherever it landed (the board is the loop state, not this script).
  async (prev, card) => {
    const history = []
    if (halted) return { number: card.number, history: [{ lane: 'none', status: 'halted', column: card.status, detail: 'run halted; preserve current work and resume explicitly' }] }
    if (card.lane === 'merged' && card.merged) {
      await runLane('merged', card, mergedModel, history)
      return { number: card.number, history }
    }
    const model = tierFor(prev && prev.cls)
    let at = card.status

    if (isFixPass(card)) {
      // Never classified: the medium cell of the run's ladder, not the session model.
      const fix = { ...card, fixPass: true }
      const b = await runLane('build', fix, ladder.medium, history)
      if (b.status !== 'advanced') return { number: card.number, history }
      if (b.column === 'QA') {
        // QA sent the card back, so the Builder ran a plain rebuild: full chain from QA.
        const q = await runLane('qa', card, model, history)
        if (q.status !== 'advanced') return { number: card.number, history }
      }
      const prep = halted ? {} : await runReviewPrep(card)
      await runLane('review', { ...card, ...prep, fixPass: b.column !== 'QA' }, undefined, history)
      return { number: card.number, history }
    }

    if (at === 'Ready' && readyLane(card) === 'build') {
      if (!preflightGo(card)) {
        history.push(preflightExit(card))
        return { number: card.number, history }
      }
      const b = await runLane('build', card, model, history)
      if (b.status !== 'advanced') return { number: card.number, history }
      at = 'QA'
    }
    // A `qa`-labelled card skips Building: Ready → QA, Tester first
    // (run.md "Lanes and label routing").
    if (at === 'Ready' && readyLane(card) === 'qa') at = 'QA'
    if (at === 'QA') {
      const q = await runLane('qa', card, model, history)
      if (q.status !== 'advanced') return { number: card.number, history }
      at = 'Review'
    }
    if (at === 'Review') {
      // Reviewer always on session model. No lane-level serialisation: the merge
      // gate holds the mutex for the merge alone (see the note above).
      const prep = halted ? {} : await runReviewPrep(card)
      await runLane('review', { ...card, ...prep }, undefined, history)
    }
    return { number: card.number, history }
  }
)

const summary = results.filter(Boolean).map((r) => {
  const last = r.history[r.history.length - 1] ||
    { lane: 'none', status: 'failed', column: 'unknown', detail: 'no lane ran' }
  return {
    number: r.number,
    finalStatus: last.status,
    lastLane: last.lane,
    column: last.column,
    detail: last.detail,
    prUrl: last.prUrl || null,
    priorFindings: last.priorFindings || null,
    lanesRun: r.history.map((h) => `${h.lane}:${h.status}`).join(' → ') || 'none',
  }
})
log(`wave complete: ${summary.length} cards — ` +
    summary.map((s) => `#${s.number}=${s.finalStatus}@${s.column}`).join(', '))
return { cards: summary, halted }
