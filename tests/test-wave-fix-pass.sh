#!/usr/bin/env bash
# Tests the fix-pass routing in workflows/super-board-wave.js. No gh calls:
# the script body runs under node with agent/pipeline/log stubbed.
set -euo pipefail
cd "$(dirname "$0")"

node - ../workflows/super-board-wave.js <<'JS'
const fs = require('fs')
const src = fs.readFileSync(process.argv[2], 'utf8').replace(/^export const meta/m, 'const meta')
const AsyncFunction = (async () => {}).constructor
const run = (args, reply) => {
  const prompts = {}
  const models = {}
  const agent = async (prompt, opts) => { prompts[opts.label] = prompt; models[opts.label] = opts.model; return reply(opts.label) }
  const parallel = (thunks) => Promise.all(thunks.map((f) => f()))
  const pipeline = async (items, ...stages) => Promise.all(items.map(async (it) => {
    let v = it
    for (const [i, st] of stages.entries()) v = i === 0 ? await st(it) : await st(v, it)
    return v
  }))
  return new AsyncFunction('args', 'agent', 'pipeline', 'parallel', 'log', src)(args, agent, pipeline, parallel, () => {})
    .then((out) => ({ out, prompts, models }))
}
const fail = (m) => { console.error('FAIL: ' + m); process.exit(1) }
const base = { configPath: 'c.json' }
const has = (o, prefix) => Object.keys(o).some((l) => l.startsWith(prefix))
// Every lane advances; the fix-pass Builder exits in `buildColumn`.
const reply = (buildColumn) => (label) => {
  if (label.startsWith('preflight')) return { verdicts: [{ number: 3, verdict: 'proceed', detail: 'clean' }] }
  if (label.startsWith('classify')) return { kind: 'feature', complexity: 'low' }
  if (label.startsWith('prior')) return { priorReport: true, notFixed: [], detail: 'all fixed' }
  if (label.startsWith('truth')) return { skipped: false, confidence: 85, detail: 'ok' }
  if (label.startsWith('build-fix')) return { status: 'advanced', column: buildColumn, detail: 'fixed' }
  return { status: 'advanced', column: label.startsWith('review') ? 'Done' : 'next', detail: 'ok' }
}
const fixCard = { number: 21, status: 'Ready', title: 't', labels: ['bug', 'loop:rebuild-1'] }

;(async () => {
  // 1 — a Ready loop:rebuild-N card skips classify, pre-flight and QA; Builder → Review.
  const a = await run({ ...base, cards: [fixCard] }, reply('Review'))
  has(a.prompts, 'classify') && fail('a fix pass must not be classified again')
  has(a.prompts, 'preflight') && fail('a fix pass must not be pre-flighted again')
  has(a.prompts, 'qa:') && fail('a fix pass that exits in Review must skip QA')
  const bp = a.prompts['build-fix:#21'] || fail('the fix-pass Builder must run under the build-fix label')
  ;/Builder \(fix pass\)/.test(bp) || fail('Builder must be pointed at run.md → Builder (fix pass)')
  bp.includes('Fix-pass from: <sha>') || fail('Builder must record the pre-fix head')
  ;/merge origin\/<base_branch>/i.test(bp) || fail('Builder must merge the base, as QA would have')
  bp.includes('config.verify_commands') || fail('Builder must run verify_commands')
  ;/Building → Review/.test(bp) || fail('Builder must hand straight to Review')
  ;/\[qa\] \[report\] ❌/.test(bp) || fail('Builder must route a QA bounce back to QA')
  a.models['build-fix:#21'] === 'opus' || fail(`fix pass must take the ladder's medium cell, got ${a.models['build-fix:#21']}`)
  a.prompts['prior:#21'] || fail('the re-review pre-check must still run')
  const rp = a.prompts['review:#21'] || fail('review must run after the fix pass')
  rp.includes('Fix-pass from: <sha>') || fail('Reviewer must find the fix diff')
  rp.includes('pr-security-review') || fail('Reviewer must run the security pass QA skipped')
  ;/only a Bug or a Gap against an AC bounces/.test(rp) || fail('Reviewer must scope bounces outside the fix diff')
  a.out.cards[0].lanesRun === 'build:advanced → review:advanced' || fail(`unexpected lanes: ${a.out.cards[0].lanesRun}`)

  // 2 — the Builder found a QA bounce: QA runs and Review gets no fix-pass scope.
  const b = await run({ ...base, cards: [fixCard] }, reply('QA'))
  b.prompts['qa:#21'] || fail('a QA bounce must go back through QA')
  b.prompts['review:#21'].includes('Fix-pass from') && fail('after QA ran, Review is a normal review')
  b.out.cards[0].lanesRun === 'build:advanced → qa:advanced → review:advanced' || fail(`unexpected lanes: ${b.out.cards[0].lanesRun}`)

  // 3 — a fix-pass Builder that bounces (loop:rebase) ends the chain.
  const c = await run({ ...base, cards: [fixCard] }, (l) => l.startsWith('build-fix')
    ? { status: 'bounced', column: 'Ready', detail: 'conflict' } : reply('Review')(l))
  has(c.prompts, 'review') && fail('a bounced fix pass must not reach Review')

  // 4 — loop:rebase, and a first pass, are not fix passes; pre-flight skips only the fix card.
  const d = await run({ ...base, cards: [{ number: 3, status: 'Ready', title: 't', labels: ['loop:rebase'] }, fixCard] }, reply('Review'))
  d.prompts['classify:#3'] || fail('a loop:rebase card is classified as usual')
  d.prompts['qa:#3'] || fail('a loop:rebase card goes through QA')
  d.prompts['build:#3'].includes('fix pass') && fail('a loop:rebase card is not a fix pass')
  const pf = Object.keys(d.prompts).find((l) => l.startsWith('preflight')) || fail('the first-pass card needs pre-flight')
  pf.includes('#21') && fail('pre-flight must not batch the fix-pass card')

  // 5 — truth skeptics: sonnet on the medium tier, read-only checks, session model on high.
  ;['truth:Code-grounder:#21', 'truth:Historian:#21'].forEach((l) => {
    a.models[l] === 'sonnet' || fail(`${l} must run on sonnet at medium tier, got ${a.models[l]}`)
    ;/Run no installs, builds, linters or tests/.test(a.prompts[l]) || fail(`${l} must not rerun the checks`)
  })
  const h = await run({ ...base, tier: 'high', cards: [fixCard] }, reply('Review'))
  h.models['truth:Historian:#21'] === undefined || fail('high tier keeps the session model for skeptics')

  // 6 — every review treats a stale PR-body citation as a Nit.
  ;/file:line citation in the PR body.*is a Nit/.test(rp) || fail('a stale citation must never bounce')
})().catch((e) => fail(e.stack))
JS
echo "PASS: test-wave-fix-pass.sh (6 scenarios)"
