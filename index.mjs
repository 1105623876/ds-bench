/**
 * dsh-bench — run ONE task across several model/config variants and report the
 * trajectory metrics side by side.
 *
 * The harness already produces every number this needs; the plugin only drives
 * the matrix and folds the results:
 *
 *  - `ctx.subagents.start('spawn', …)` runs one trial as a fresh one-shot child
 *    (a `spawn` child starts from the given prompt only — no parent history —
 *    which is what makes trials comparable).
 *  - `sessionStats` (session-projection unit) already folds turns/steps and the
 *    llm/tool wall times over the child's durable log.
 *  - `ctx.tokenMeter.measure(session)` prices the child's surface.
 *  - `session.events` carries `tool/call` with the tool `name`, so the tool mix
 *    is a plain fold rather than new instrumentation.
 *  - `ctx.subprocess.spawn(…)` runs the optional pass/fail check.
 *
 * Cost and quality are separate columns on purpose. Tokens and wall time answer
 * "what did this arm cost"; only the check command answers "did it work". An
 * arm that is 3x cheaper while failing its check is not the cheaper arm.
 *
 * Deliberate limits, each with a reason rather than an oversight:
 *  - Trials run SEQUENTIALLY. Concurrency would pollute `llmMs`/`ttftMs` with
 *    queueing delay and make the wall-time columns incomparable.
 *  - Aggregates are MEDIANS and counts, never means. Trajectory outcomes are
 *    closer to Bernoulli than to Gaussian, and a mean over a bimodal sample
 *    reports a value no run produced.
 *  - No preset axis: `SubagentStartRequest` has no preset override (children
 *    join their parent's preset), so that axis needs `ctx.agents.create()`.
 *  - The ablation axis strips `agent/pre-step` context sources per arm, so
 *    "is this injected section worth its tokens" is a row rather than a guess.
 *
 * Dependency-free on purpose: it is mounted by absolute path from outside the
 * profile, where bare specifiers like `@deepseek-ai/dsh-tools` do not resolve.
 * Everything it needs is reachable through `ctx` — except session reclamation,
 * which needs directory moves that `ctx.fs` does not expose (it has `listDir`
 * and `stat`, but no rename, mkdir, or remove), so `bench_gc` uses node
 * builtins. Builtins resolve from any mount path; npm packages would not.
 */

import { mkdir, rename, rm, readdir, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'dsh-bench'

/**
 * Hard requirements. The metric and subprocess seams are NOT listed here: they
 * are picked up through `ctx.inject(…)` below so a composition without them
 * still yields the columns it can.
 *
 * Cordis gates service ACCESS, not just activation: reading `ctx.tokenMeter`
 * without declaring it throws `cannot get property "tokenMeter" without
 * inject`. A try/catch around the read is therefore not enough — an undeclared
 * optional dependency is unreadable, never merely undefined.
 */
export const inject = ['tools', 'subagents']

const DEFAULT_PROVIDER = 'spawn'
const DEFAULT_MAX_TRIALS = 24
const DEFAULT_TRIAL_TIMEOUT_MS = 300_000
const DEFAULT_CHECK_TIMEOUT_MS = 60_000

/**
 * Tools denied to every trial by default.
 *
 * `ask_user_question`: a bench child is one-shot and has NO human behind it, so
 * a question tool can only stall the trial and inflate its wall time. Worse for
 * the comparison, an arm that stops to ask did not attempt the task, yet its row
 * would sit in the same columns as an arm that finished one.
 *
 * `bench_run` / `bench_history` / `bench_gc`: a trial is an ordinary agent and
 * sees the whole catalog — including these. A child that starts its own matrix
 * spends real money outside the caller's `maxTrials` budget, which caps one
 * call and not a tree of them; and a trial that reclaims sessions would delete
 * the log of the very run measuring it.
 *
 * This default is a guard rail, not a prohibition: comparing how well two
 * models DRIVE a benchmark is a real experiment, so naming a tool in an arm's
 * `allow` lifts it out of this list. A stated intent beats a safe default; an
 * unstated one does not.
 */
const DEFAULT_DENY_TOOLS = ['ask_user_question', 'bench_run', 'bench_history', 'bench_gc']

/** Output bytes handed to the check command; enough to grep, small enough for an env var. */
const CHECK_OUTPUT_LIMIT = 8192

/** Ledger identity in the storage seam; lands as `$DSH_HOME/storages/<unit>.json` under the json backend. */
const LEDGER_BACKEND = 'json'
const LEDGER_UNIT = 'bench_runs'
const LEDGER_TABLE = 'runs'

/**
 * Reclaimed sessions land here, a SIBLING of the sessions root rather than a
 * child of it: the persistence backend treats every directory under its root
 * as a workspace slug, and a trash folder inside it would be read as one.
 */
const TRASH_DIR_NAME = 'bench-trash'

/** `$DSH_HOME` as the harness resolves it, without importing its (unresolvable) helper. */
function defaultDshHome() {
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim().length > 0) return resolve(fromEnv.trim())
  return join(homedir(), '.dsh')
}

/** Bytes under a directory tree; missing entries count as 0 rather than throwing. */
async function treeBytes(dir) {
  let total = 0
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) total += await treeBytes(full)
    else {
      try {
        total += (await stat(full)).size
      } catch { /* raced with a concurrent delete: not this run's problem */ }
    }
  }
  return total
}

/** `11.4 MB` / `812 KB` — a size a human reads without counting digits. */
function humanBytes(n) {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * Locate one session's durable directory under the sessions root.
 *
 * Sessions are stored as `<root>/<workspace-slug>/<sessionId>`, and the slug is
 * derived from a cwd this plugin does not own. Scanning for the id instead of
 * reconstructing the slug keeps reclamation correct if that scheme ever changes.
 *
 * @param root - the configured sessions root.
 * @param id - the session id to find.
 * @returns the absolute directory path, or undefined when it is already gone.
 */
async function findSessionDir(root, id) {
  let slugs
  try {
    slugs = await readdir(root, { withFileTypes: true })
  } catch {
    return undefined
  }
  for (const slug of slugs) {
    if (!slug.isDirectory()) continue
    const candidate = join(root, slug.name, id)
    try {
      if ((await stat(candidate)).isDirectory()) return candidate
    } catch { /* not under this slug */ }
  }
  return undefined
}

/** Median of a numeric sample; 0 for an empty one. Even-length takes the lower middle. */
function median(values) {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor((sorted.length - 1) / 2)]
}

/** `5` / `1.5` — trims a trailing `.0` so whole numbers do not read as estimates. */
function trim(n) {
  return Number.isInteger(n) ? String(n) : n.toFixed(1)
}

/**
 * `read×5, bash×1.5` — the arm's tool mix PER RUN, busiest first, at most four
 * entries. Per-run rather than summed so it shares the units of the tool-call
 * column beside it; a summed mix next to a per-run count reads as a
 * contradiction.
 */
function formatToolMix(counts, runs) {
  const entries = [...counts.entries()].sort((a, b) => b[1] - a[1])
  if (entries.length === 0 || runs === 0) return '—'
  const shown = entries.slice(0, 4).map(([toolName, n]) => `${toolName}×${trim(n / runs)}`)
  return entries.length > 4 ? `${shown.join(', ')}, …` : shown.join(', ')
}

/**
 * Render a measured zero as `—`. A real trial cannot cost 0 tokens or wait 0ms
 * for its first token, so a literal `0` in those columns means "not measured"
 * and should not read as "instant".
 */
function dash(n) {
  return n === 0 ? '—' : String(n)
}

/** `error×2` — non-`completed` stop reasons, so a failure is legible as a kind, not just a low count. */
function formatOutcomes(rows) {
  const bad = new Map()
  for (const row of rows) {
    if (row.stopReason === 'completed') continue
    const key = row.timedOut ? 'timeout' : String(row.stopReason)
    bad.set(key, (bad.get(key) ?? 0) + 1)
  }
  if (bad.size === 0) return 'ok'
  return [...bad.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k}×${n}`).join(', ')
}

/**
 * `08-16 23:40` in LOCAL time. Provider load tracks local business hours, so a
 * reader comparing an evening run with a morning one needs their own clock,
 * not UTC.
 */
function localStamp(at) {
  const d = new Date(at ?? 0)
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** First words of a task, so the history table stays readable. */
function shorten(task) {
  const text = String(task ?? '').replace(/\s+/g, ' ').trim()
  return text.length <= 32 ? text : `${text.slice(0, 31)}…`
}

/** `+12%` / `-8%` / `=` — signed relative change, or `—` when the baseline was not measured. */
function delta(now, before) {
  if (!(before > 0) || !(now > 0)) return '—'
  const pct = Math.round(((now - before) / before) * 100)
  if (pct === 0) return '='
  return pct > 0 ? `+${pct}%` : `${pct}%`
}

/**
 * Compare each task's newest run against the previous one, per arm.
 *
 * This is the whole point of keeping a ledger: first-token latency is the most
 * time-variable number in the report, and one measurement cannot tell a slow
 * endpoint from a busy minute. Two runs can.
 *
 * @param runs - ledger records, newest first.
 * @returns one line per arm that appears in two runs of the same task.
 */
function driftLines(runs) {
  const byTask = new Map()
  for (const run of runs) {
    const key = String(run.task ?? '')
    if (!byTask.has(key)) byTask.set(key, [])
    byTask.get(key).push(run)
  }

  const lines = []
  for (const [task, group] of byTask) {
    if (group.length < 2) continue
    const [newest, previous] = group
    for (const v of newest.variants ?? []) {
      const before = (previous.variants ?? []).find((p) => p.label === v.label)
      if (before === undefined) continue
      const ttft = delta(v.medTtftMs, before.medTtftMs)
      const throughput = delta(v.medTokPerSec, before.medTokPerSec)
      if (ttft === '—' && throughput === '—') continue
      lines.push(
        `\`${v.label}\` on ${JSON.stringify(shorten(task))} — ttft ${ttft}, tok/s ${throughput} `
        + `(${localStamp(previous.at)} → ${localStamp(newest.at)})`,
      )
    }
  }
  return lines
}

/** `+1295ms` / `-852ms` — a signed duration that never renders as `+-852ms`. */
function signedMs(ms) {
  const n = Math.round(ms)
  return n < 0 ? `${n}ms` : `+${n}ms`
}

/** Below this relative gap in decode tokens the arms count as equal-volume. */
const VOLUME_TOLERANCE = 0.15

/**
 * Split one arm's extra GENERATING time into volume and throughput.
 *
 * Generating time is tokens / rate, so a bigger `decodeMs` can mean the model
 * is slower OR that the arm simply wrote more — and those have opposite fixes.
 * A deny-shell arm that falls back to reading files one by one generates twice
 * the tokens at a HIGHER tok/s and still loses; reporting that as "80%
 * generating" invites the reader to blame the model for the tool surface.
 *
 * The decomposition is exact: pricing the volume delta at the fastest arm's
 * rate and charging the remainder to rate leaves no residual.
 *
 * @param slower - the arm being explained.
 * @param fastest - the baseline arm.
 * @returns signed millisecond components, or undefined when the volumes are
 *   close enough that the caller's "at comparable token volume" caveat holds.
 */
function splitGenerating(slower, fastest) {
  if (!(fastest.medDecodeTokens > 0) || !(fastest.medDecodeMs > 0)) return undefined
  if (!(slower.medDecodeTokens > 0)) return undefined
  const ratio = slower.medDecodeTokens / fastest.medDecodeTokens
  if (Math.abs(ratio - 1) < VOLUME_TOLERANCE) return undefined
  const fastestRate = fastest.medDecodeTokens / fastest.medDecodeMs
  const volumeMs = (slower.medDecodeTokens - fastest.medDecodeTokens) / fastestRate
  return { ratio, volumeMs, rateMs: (slower.medDecodeMs - fastest.medDecodeMs) - volumeMs }
}

/** The one-line reading of a volume/throughput split, in plain cause terms. */
function generatingVerdict(split) {
  const volume = Math.abs(split.volumeMs)
  const rate = Math.abs(split.rateMs)
  if (volume >= rate * 2) return 'mostly WHAT IT WROTE, not how fast it writes; the lever is the trajectory or the tool surface, not the model'
  if (rate >= volume * 2) return 'mostly GENERATION SPEED despite the volume gap; that lever is the model or the route'
  return 'output length and generation speed contribute comparably, so neither alone explains the gap'
}

/**
 * Split each slower arm's extra model time against the fastest arm into
 * waiting and generating.
 *
 * "2.6x the first-token latency and a third less throughput" does not say
 * which one to act on; "half the gap is queueing" does — that half may vanish
 * on another gateway or at another hour, and the rest never will.
 *
 * The two components rarely sum to the raw `llmMs` delta (framing and
 * per-step overhead live outside both), so the split is reported as a share of
 * what was actually attributed rather than of the whole gap.
 *
 * @param variants - measured arms, in report order.
 * @returns one human-readable line per slower arm; empty when nothing is attributable.
 */
function attributeSlowness(variants) {
  const usable = variants.filter((v) => v.runs > 0 && v.medLlmMs > 0 && (v.medTtftTotalMs > 0 || v.medDecodeMs > 0))
  if (usable.length < 2) return []
  const fastest = usable.reduce((best, v) => (v.medLlmMs < best.medLlmMs ? v : best))

  const lines = []
  for (const v of usable) {
    if (v === fastest) continue
    const extraWait = v.medTtftTotalMs - fastest.medTtftTotalMs
    const extraGen = v.medDecodeMs - fastest.medDecodeMs
    const attributed = extraWait + extraGen
    if (attributed <= 0) continue
    const total = `- **${v.label}** spent ${v.medLlmMs - fastest.medLlmMs}ms more than \`${fastest.label}\`: `
    // Percentages only mean something when both components point the same way.
    // One arm waiting longer while GENERATING faster is a real and common
    // pattern; reporting it as "292% waiting, 0% generating" was nonsense.
    if (extraWait < 0 || extraGen < 0) {
      lines.push(`${total}waiting ${signedMs(extraWait)}, generating ${signedMs(extraGen)} — the two move in opposite directions, so no split applies`)
    } else {
      const waitPct = Math.round((extraWait / attributed) * 100)
      lines.push(`${total}${waitPct}% waiting (${signedMs(extraWait)}), ${100 - waitPct}% generating (${signedMs(extraGen)})`)
    }
    // The generating share is only a MODEL verdict when both arms wrote about
    // the same amount. When they did not, say so here rather than leaving the
    // reader to notice it in the tokens column.
    const split = splitGenerating(v, fastest)
    if (split !== undefined) {
      lines.push(
        `  - the generating share splits again: ${signedMs(split.volumeMs)} from output volume `
        + `(${split.ratio.toFixed(1)}x the decode tokens, ${fastest.medDecodeTokens} → ${v.medDecodeTokens}), `
        + `${signedMs(split.rateMs)} from throughput — ${generatingVerdict(split)}`,
      )
    }
  }
  return lines
}

export function apply(ctx, config) {
  const providerName = typeof config?.providerName === 'string' ? config.providerName : DEFAULT_PROVIDER
  const maxTrials = Number.isSafeInteger(config?.maxTrials) && config.maxTrials > 0 ? config.maxTrials : DEFAULT_MAX_TRIALS
  const trialTimeoutMs = Number.isSafeInteger(config?.trialTimeoutMs) && config.trialTimeoutMs > 0
    ? config.trialTimeoutMs
    : DEFAULT_TRIAL_TIMEOUT_MS
  const checkTimeoutMs = Number.isSafeInteger(config?.checkTimeoutMs) && config.checkTimeoutMs > 0
    ? config.checkTimeoutMs
    : DEFAULT_CHECK_TIMEOUT_MS
  const denyTools = Array.isArray(config?.denyTools) ? config.denyTools : DEFAULT_DENY_TOOLS
  // The persistence backend takes its own `root`; there is no service that
  // reports it back, so this is a config key with the stock default rather
  // than a guess a non-default deployment could not correct.
  const sessionsRoot = typeof config?.sessionsRoot === 'string' && config.sessionsRoot.length > 0
    ? resolve(config.sessionsRoot)
    : join(defaultDshHome(), 'sessions')
  const trashRoot = join(sessionsRoot, '..', TRASH_DIR_NAME)

  // Optional seams. Each callback runs only while its service is composed and
  // unloads when it goes away, so a captured context is either live or absent —
  // never stale.
  let projectionsCtx
  let meterCtx
  let subprocessCtx
  ctx.inject(['sessionProjections'], (injected) => {
    projectionsCtx = injected
    injected.on('dispose', () => { if (projectionsCtx === injected) projectionsCtx = undefined })
  })
  ctx.inject(['tokenMeter'], (injected) => {
    meterCtx = injected
    injected.on('dispose', () => { if (meterCtx === injected) meterCtx = undefined })
  })
  ctx.inject(['subprocess'], (injected) => {
    subprocessCtx = injected
    injected.on('dispose', () => { if (subprocessCtx === injected) subprocessCtx = undefined })
  })

  // The results ledger. A benchmark whose numbers live only in chat scrollback
  // cannot answer its own most useful question — "is this better than last
  // week?" — and cannot support the one experiment that separates a busy hour
  // from a slow model: the same matrix, run twice, hours apart.
  let storageCtx
  let unitPromise
  ctx.inject(['storage'], (injected) => {
    storageCtx = injected
    unitPromise = undefined
    injected.on('dispose', async () => {
      const opening = unitPromise
      storageCtx = undefined
      unitPromise = undefined
      // Reopening a unit that is still open rejects, so HMR must release it.
      if (opening !== undefined) {
        try { await (await opening).close() } catch { /* teardown is best effort */ }
      }
    })
  })

  /**
   * Last timestamp handed to the ledger. History is ordered by `at`, and two
   * runs landing in the same millisecond would tie — leaving the order to the
   * record map's insertion order, which reads the drift backwards. Clamping
   * keeps `at` strictly increasing within this process; across processes the
   * real clock gap dominates.
   */
  let lastRecordedAt = 0
  const nextRecordAt = () => {
    lastRecordedAt = Math.max(Date.now(), lastRecordedAt + 1)
    return lastRecordedAt
  }

  /** Open the ledger unit once and reuse it; `undefined` when storage is not composed. */
  const openLedger = async (notes) => {
    if (storageCtx === undefined) {
      notes?.add('storage seam not composed: this run was not recorded in the ledger')
      return undefined
    }
    if (unitPromise === undefined) {
      unitPromise = (async () => {
        const backend = storageCtx.storage.backend.get(LEDGER_BACKEND)
        if (backend?.kv === undefined) throw new Error(`storage backend ${JSON.stringify(LEDGER_BACKEND)} serves no key-value facet`)
        return backend.kv.open({ name: LEDGER_UNIT, version: 1, tables: [LEDGER_TABLE], hasGlobal: false })
      })()
    }
    try {
      return await unitPromise
    } catch (error) {
      unitPromise = undefined
      notes?.add(`ledger unavailable: ${String(error?.message ?? error)}`)
      return undefined
    }
  }

  /**
   * The trial currently in flight, or `undefined` between trials.
   *
   * Context ablation cannot be registered per child the way `toolFilter` can:
   * the suppression has to be in place before the child's FIRST pre-step, and
   * `start()` only resolves once that turn is already under way. Trials run
   * sequentially, so one slot is enough — and the filter still checks the
   * child's durable parentage, so a bench run never touches another session's
   * context, not even a concurrent one in another workspace.
   */
  let activeTrial

  let filterWarned = false
  const warnFilterOnce = (message) => {
    if (filterWarned) return
    filterWarned = true
    try { ctx.logger.warn(message) } catch { /* logger optional */ }
  }

  // Registered with `prepend: true` so this strip stays the OUTERMOST
  // after-next transform: waterfall transforms apply in reverse registration
  // order, and the injections being ablated (skill catalog, workspace
  // instructions) are added by plugins that registered before this one.
  ctx.on('agent/pre-step', async ({ agent }, next) => {
    const decision = await next()
    if (decision.kind === 'reject') return decision
    try {
      const trial = activeTrial
      if (trial === undefined || !Array.isArray(decision.messages)) return decision
      // Durable parentage, not a global flag: only children of THIS bench call.
      if (agent?.session?.header?.parentSession !== trial.parentSessionId) return decision

      const kept = []
      for (const message of decision.messages) {
        const kind = message?.source?.kind
        if (typeof kind === 'string') trial.observed.add(kind)
        if (typeof kind === 'string' && trial.suppress.has(kind)) trial.stripped += 1
        else kept.push(message)
      }
      return kept.length === decision.messages.length ? decision : { ...decision, messages: kept }
    } catch (error) {
      // A filter bug must never eat a session's context.
      warnFilterOnce(`${name}: pre-step ablation failed, keeping context: ${String(error?.message ?? error)}`)
      return decision
    }
  }, { prepend: true })

  /**
   * Per-trial tool scoping, applied where it actually works.
   *
   * `SubagentStartRequest.toolFilter` is NOT usable here: it becomes a
   * `tools.restrict()`, which masks GLOBAL tools only and fails on scope-local
   * names — and in a stock profile every interesting tool (bash, pwsh, read,
   * glob, todo, web, ask_user_question) is registered by the AGENT PRESET, not
   * globally. A restrict-based filter therefore either fails every trial or,
   * after intersecting with the global registry, silently narrows to nothing.
   * The live run that exposed this reported `ask_user_question is not
   * registered` while children had been calling it all along.
   *
   * Filtering the assembled catalog works regardless of where a tool was
   * registered — it is how `anchored-standard`'s bootstrap narrows a session to
   * one shell plus `read` — and a guard backstops it so a hallucinated call
   * cannot execute a tool the prompt no longer offers.
   */
  const scopeFor = (agent) => {
    const trial = activeTrial
    if (trial === undefined) return undefined
    if (agent?.session?.header?.parentSession !== trial.parentSessionId) return undefined
    return trial
  }

  ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
    const assembled = await next()
    try {
      const trial = scopeFor(context?.agent)
      if (trial === undefined || (trial.allow === undefined && trial.deny.size === 0)) return assembled
      if (!Array.isArray(assembled?.tools)) return assembled
      for (const tool of assembled.tools) trial.offered.add(tool.name)
      const kept = assembled.tools.filter((tool) => {
        if (trial.allow !== undefined && !trial.allow.has(tool.name)) return false
        return !trial.deny.has(tool.name)
      })
      if (kept.length === assembled.tools.length) return assembled
      trial.hidden += assembled.tools.length - kept.length
      return { ...assembled, tools: kept }
    } catch (error) {
      // Never brick a session over a bench filter.
      warnFilterOnce(`${name}: catalog filter failed, exposing the full catalog: ${String(error?.message ?? error)}`)
      return assembled
    }
  }, { prepend: true })

  // Backstop: the catalog no longer advertises the tool, but a model may still
  // name it from memory. Denying execution keeps the arm honest.
  ctx.tools.guard((execution) => {
    const trial = scopeFor(execution?.agent)
    if (trial === undefined) return undefined
    if (trial.allow !== undefined && !trial.allow.has(execution.name)) {
      return `dsh-bench: ${execution.name} is outside this trial's allowed tool set`
    }
    if (trial.deny.has(execution.name)) return `dsh-bench: ${execution.name} is denied for this trial`
    return undefined
  })

  /**
   * Fold one settled child's durable log into the trial row. Every optional
   * seam degrades to a note instead of failing the run: a missing metric is
   * worth reporting, but it must not discard trials the user already paid for.
   */
  const collect = (run, result, timedOut, notes) => {
    const session = run.localAgent?.session
    const row = {
      // Every trial leaves a durable session directory behind and nothing in
      // the harness reclaims it. Recording the id is what lets `bench_gc`
      // delete only sessions this plugin created, instead of guessing from a
      // header that marks every subagent child identically.
      sessionId: typeof session?.id === 'string' ? session.id : undefined,
      stopReason: result?.stopReason ?? 'error',
      timedOut,
      steps: 0,
      toolCalls: 0,
      tokens: 0,
      llmMs: 0,
      ttftMs: 0,
      ttftTotalMs: 0,
      decodeMs: 0,
      decodeTokens: 0,
      tokPerSec: 0,
      toolMs: 0,
      toolMix: new Map(),
      output: '',
    }
    if (session === undefined) {
      notes.add('remote run: no local session, per-trial metrics unavailable')
      return row
    }

    for (const event of session.events) {
      if (event.type !== 'tool/call') continue
      row.toolCalls += 1
      const toolName = event.data?.name ?? '(unnamed)'
      row.toolMix.set(toolName, (row.toolMix.get(toolName) ?? 0) + 1)
    }

    for (const block of result?.output ?? []) {
      if (block?.type === 'text' && typeof block.text === 'string') row.output += block.text
    }

    if (projectionsCtx === undefined) notes.add('session-projection seam not composed: step counts and wall times are 0')
    else {
      try {
        const stats = projectionsCtx.sessionProjections.snapshot(session).values.sessionStats
        if (stats === undefined) notes.add('sessionStats projection unit not registered: step counts and wall times are 0')
        else {
          row.steps = stats.steps
          row.llmMs = stats.llmMs
          row.toolMs = stats.toolMs
          // `llmMs` alone cannot say WHY an arm is slow: waiting and generating
          // are different problems with opposite fixes. Splitting the harness's
          // own ttft/decode figures separates provider queueing (ttft) from
          // model throughput (tok/s), so "2.5x slower at equal token volume"
          // becomes a diagnosis instead of an observation.
          if (stats.ttftSteps > 0) row.ttftMs = stats.ttftMs / stats.ttftSteps
          if (stats.decodeMs > 0) row.tokPerSec = (stats.decodeTokens / stats.decodeMs) * 1000
          // Totals (not per-step) are what the attribution split needs: how
          // many of an arm's extra milliseconds went to waiting vs generating.
          row.ttftTotalMs = stats.ttftMs
          row.decodeMs = stats.decodeMs
          // Generating time is volume x rate. Without the volume the split
          // below cannot tell "the model is slow" from "the arm wrote twice
          // as much", and those have opposite fixes.
          row.decodeTokens = stats.decodeTokens
        }
      } catch (error) {
        notes.add(`sessionStats unavailable: ${String(error?.message ?? error)}`)
      }
    }

    if (meterCtx === undefined) notes.add('token-meter seam not composed: token counts are 0')
    else {
      try {
        row.tokens = meterCtx.tokenMeter.measure(session).totalTokens
      } catch (error) {
        notes.add(`tokenMeter unavailable: ${String(error?.message ?? error)}`)
      }
    }

    return row
  }

  /**
   * Run the caller's verification command for one settled trial.
   *
   * `argv` is never shell-interpreted by the subprocess seam, and this tool
   * does not add a shell: a caller wanting shell semantics passes its own
   * (`['pwsh', '-c', '…']`). Hidden per-platform quoting is a worse default
   * than an explicit argv.
   */
  const runCheck = async (argv, row, variant, attempt, cwd, notes) => {
    if (subprocessCtx === undefined) {
      notes.add('subprocess seam not composed: check command skipped')
      return { ran: false, pass: false, exitCode: null, detail: 'skipped' }
    }
    if (cwd === undefined) {
      notes.add('session has no cwd: check command skipped')
      return { ran: false, pass: false, exitCode: null, detail: 'skipped' }
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), checkTimeoutMs)
    try {
      const handle = await subprocessCtx.subprocess.spawn({
        argv,
        cwd,
        stdio: {
          stdin: 'ignore',
          stdout: { maxBytes: 65_536 },
          stderr: { maxBytes: 65_536 },
        },
        graceMs: 5_000,
        signal: controller.signal,
        env: {
          DSH_BENCH_LABEL: variant.label,
          DSH_BENCH_RUN: String(attempt + 1),
          DSH_BENCH_STOP_REASON: String(row.stopReason),
          DSH_BENCH_OUTPUT: row.output.slice(0, CHECK_OUTPUT_LIMIT),
        },
      })
      const outcome = await handle.done
      const pass = outcome.exitCode === 0
      let detail = pass ? 'pass' : `exit ${outcome.exitCode ?? outcome.signal}`
      if (!pass) {
        try {
          const tail = handle.collected.stderr?.readFrom(0).text ?? ''
          if (tail.trim().length > 0) detail += `: ${tail.trim().split('\n').slice(-1)[0].slice(0, 120)}`
        } catch {
          // Diagnostics only; a failed stderr read must not change the verdict.
        }
      }
      return { ran: true, pass, exitCode: outcome.exitCode, detail }
    } catch (error) {
      notes.add(`check command failed to run: ${String(error?.message ?? error)}`)
      return { ran: false, pass: false, exitCode: null, detail: 'spawn failed' }
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Start one child, await its terminal result under a deadline, and always
   * release it. The trial owns its own AbortController so a timeout cancels
   * exactly this trial while the caller's signal still cancels the whole run —
   * without a deadline a single wedged route can hold the matrix open (a broken
   * provider spent five of one six-minute run on retry backoff alone).
   */
  const runTrial = async (variant, task, parent, callerSignal, observed, offered) => {
    const agentOptions = {}
    if (variant.provider !== undefined) agentOptions.provider = variant.provider
    if (variant.model !== undefined) agentOptions.model = variant.model
    if (variant.maxTokens !== undefined) agentOptions.maxTokens = variant.maxTokens

    const controller = new AbortController()
    const relay = () => controller.abort(callerSignal.reason)
    if (callerSignal.aborted) controller.abort(callerSignal.reason)
    else callerSignal.addEventListener('abort', relay, { once: true })

    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort(new Error(`bench trial exceeded ${trialTimeoutMs}ms`))
    }, trialTimeoutMs)

    // Armed before start(): the child's first pre-step can fire before the
    // returned promise settles.
    activeTrial = {
      parentSessionId: parent.session?.id,
      suppress: new Set(variant.suppress ?? []),
      allow: variant.allow === undefined ? undefined : new Set([...variant.allow]),
      // An explicit `allow` entry overrides the deployment's default deny —
      // opting back into a guarded tool is exactly what `allow` is for. A name
      // in this arm's own `deny` is a contradiction and was rejected upfront.
      deny: new Set([...denyTools, ...(variant.deny ?? [])].filter((n) => !(variant.allow ?? []).includes(n))),
      observed,
      offered,
      stripped: 0,
      hidden: 0,
    }

    let run
    try {
      run = await ctx.subagents.start(providerName, {
        label: `bench:${variant.label}`,
        prompt: [{ type: 'text', text: task }],
        parent,
        signal: controller.signal,
        ...(Object.keys(agentOptions).length > 0 ? { agentOptions } : {}),
      })
    } catch (error) {
      clearTimeout(timer)
      callerSignal.removeEventListener('abort', relay)
      const stripped = activeTrial?.stripped ?? 0
      activeTrial = undefined
      if (timedOut) return { run: undefined, result: undefined, timedOut: true, stripped, hidden: 0 }
      throw error
    }

    try {
      // The seam resolves a cancelled or failed run rather than rejecting, but
      // an infrastructure fault still rejects; a timeout must survive both.
      const result = await run.result.catch((error) => {
        if (timedOut) return undefined
        throw error
      })
      return { run, result, timedOut, stripped: activeTrial?.stripped ?? 0, hidden: activeTrial?.hidden ?? 0 }
    } finally {
      clearTimeout(timer)
      callerSignal.removeEventListener('abort', relay)
      activeTrial = undefined
      await run.dispose()
    }
  }

  const renderReport = (value) => {
    const lines = []
    if (value.dryRun) {
      // A dry run has no measurements, so it renders as a plan rather than a
      // table of zeros that reads like every arm scored nothing.
      lines.push(`**Dry run** — ${value.plannedTrials} trials planned, nothing was sent. Pass \`confirm: true\` to execute.`)
      lines.push('')
      for (const v of value.variants) lines.push(`- \`${v.label}\` — ${v.provider}/${v.model} × ${v.runs}`)
      lines.push('')
      lines.push(`> Task: ${JSON.stringify(value.task)}`)
      return lines.join('\n')
    }

    const checked = value.variants.some((v) => v.checked > 0)
    lines.push(`Ran **${value.ranTrials}/${value.plannedTrials}** trials.`)

    // Two tables rather than fourteen columns: quality and cost answer
    // different questions, and a row that wraps is a row nobody reads.
    lines.push('')
    lines.push('**Outcome**')
    lines.push('')
    lines.push(`| variant | provider/model | runs |${checked ? ' pass |' : ''} completed | outcome |`)
    lines.push(`| --- | --- | ---: |${checked ? ' ---: |' : ''} ---: | --- |`)
    for (const v of value.variants) {
      lines.push(
        `| ${v.label} | ${v.provider}/${v.model} | ${v.runs} |`
        + `${checked ? ` ${v.checked > 0 ? `${v.passed}/${v.checked}` : '—'} |` : ''}`
        + ` ${v.completed}/${v.runs} | ${v.outcomes} |`,
      )
    }
    lines.push('')
    lines.push(
      checked
        ? '_`pass` is the check command\'s verdict — the only quality signal here. `completed` means the child finished its turn, not that it did the task right._'
        : '_`completed` means the child finished its turn, NOT that it did the task correctly — pass a `check` command to measure that._',
    )

    lines.push('')
    lines.push('**Cost & latency** — medians across runs')
    lines.push('')
    lines.push('| variant | steps | tool calls | tokens | llm ms | ttft ms | tok/s | tool ms | tool mix /run |')
    lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |')
    for (const v of value.variants) {
      lines.push(
        `| ${v.label} | ${v.medSteps} | ${v.medToolCalls} | ${dash(v.medTokens)} | ${dash(v.medLlmMs)} `
        + `| ${dash(v.medTtftMs)} | ${dash(v.medTokPerSec)} | ${v.medToolMs} | ${v.topTools} |`,
      )
    }
    lines.push('')
    lines.push('_`llm ms` splits into `ttft ms` (waiting on the provider) and `tok/s` (generation throughput): at comparable token volume, a gap in the first is mostly queueing, a gap in the second is mostly the model — when the volumes are NOT comparable, the attribution below separates writing more from writing slower. `tool ms` is wall time spent inside tools, outside the model entirely._')

    const ablated = value.variants.filter((v) => v.suppress.length > 0)
    if (ablated.length > 0) {
      lines.push('')
      lines.push('**Context ablation**')
      lines.push('')
      for (const v of value.variants) {
        lines.push(v.suppress.length === 0
          ? `- \`${v.label}\` — full context`
          : `- \`${v.label}\` — suppressed ${v.suppress}: ${v.medSuppressed} message(s) stripped per run`)
      }
      lines.push('')
      lines.push('_A suppressed arm that stripped 0 messages ran with FULL context; the notes below name the source kinds actually seen._')
    }

    const attribution = attributeSlowness(value.variants)
    if (attribution.length > 0) {
      lines.push('')
      lines.push('**Where the extra time went**')
      lines.push('')
      // Already bulleted: the split carries its own nested sub-lines.
      for (const line of attribution) lines.push(line)
      lines.push('')
      lines.push('_Waiting is provider-side and moves with load. Throughput is mostly the model, but shared batching degrades it under load too — measured across two runs an hour apart, one arm\'s throughput fell 17% while another\'s rose 19%. Treat the generating share as an UPPER BOUND on the model\'s own disadvantage, and re-run at a different hour before trusting either half._')
    }
    if (value.notes.length > 0) {
      lines.push('')
      for (const note of value.notes) lines.push(`- ⚠ ${note}`)
    }
    return lines.join('\n')
  }

  ctx.tools.register({
    name: 'bench_run',
    description:
      'Run one task across several model/config variants and compare their cost and outcome '
      + '(pass/fail, steps, tool calls, tokens, model wall time). Trials run sequentially as fresh '
      + 'one-shot subagents that see ONLY the given task text. Supply `check` to measure whether an '
      + 'arm actually worked rather than only what it cost. Spends real tokens: it plans and returns '
      + 'without sending unless `confirm` is true.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['task', 'variants'],
      properties: {
        task: {
          type: 'string',
          description: 'The exact prompt every trial receives as its only user message.',
        },
        variants: {
          type: 'array',
          minItems: 1,
          description: 'The arms to compare. An arm that omits provider/model inherits the caller\'s.',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['label'],
            properties: {
              label: { type: 'string', description: 'Short unique name for this arm, used as the table row.' },
              provider: { type: 'string', description: 'Registered provider route; inherits when omitted.' },
              model: { type: 'string', description: 'Model id for that provider; inherits when omitted.' },
              maxTokens: { type: 'integer', description: 'Per-request output cap for this arm.' },
              allow: {
                type: 'array',
                items: { type: 'string' },
                description:
                  'Keep ONLY these tools for this arm — the tool-surface axis. Naming a tool here also '
                  + 'lifts it out of the deployment default deny (e.g. to measure an agent driving bench_run itself).',
              },
              deny: {
                type: 'array',
                items: { type: 'string' },
                description: 'Remove these tools for this arm, on top of the always-denied question tools.',
              },
              suppress: {
                type: 'array',
                items: { type: 'string' },
                description:
                  'Strip these agent/pre-step context sources for this arm — the ablation axis. '
                  + 'Typical kinds: "skill-catalog" (the available-skills reminder) and '
                  + '"agent-instructions" (the AGENTS.md/CLAUDE.md digest). The report states how many '
                  + 'messages were actually stripped, and names the kinds it saw when none matched.',
              },
            },
          },
        },
        repeat: {
          type: 'integer',
          description: 'Runs per variant (default 1). Use 3+ before reading the medians as a trend.',
        },
        check: {
          type: 'array',
          minItems: 1,
          items: { type: 'string' },
          description:
            'Verification command as argv (NOT shell-interpreted; pass your own shell if you need one). '
            + 'Runs in the workspace after each trial; exit 0 is a pass. The trial\'s final text is in '
            + '$DSH_BENCH_OUTPUT, with $DSH_BENCH_LABEL and $DSH_BENCH_RUN identifying the trial.',
        },
        confirm: {
          type: 'boolean',
          description: 'Must be true to actually spend tokens. Omitted or false returns the plan only.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['dryRun', 'task', 'plannedTrials', 'ranTrials', 'variants', 'notes', 'report'],
        properties: {
          dryRun: { type: 'boolean' },
          task: { type: 'string' },
          plannedTrials: { type: 'integer' },
          ranTrials: { type: 'integer' },
          report: { type: 'string' },
          notes: { type: 'array', items: { type: 'string' } },
          variants: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: [
                'label', 'provider', 'model', 'runs', 'completed', 'checked', 'passed',
                'outcomes', 'medSteps', 'medToolCalls', 'medTokens', 'medLlmMs',
                'medTtftMs', 'medTokPerSec', 'medToolMs', 'medTtftTotalMs', 'medDecodeMs',
                'medDecodeTokens',
                'suppress', 'medSuppressed', 'topTools',
              ],
              properties: {
                label: { type: 'string' },
                provider: { type: 'string' },
                model: { type: 'string' },
                runs: { type: 'integer' },
                completed: { type: 'integer' },
                checked: { type: 'integer' },
                passed: { type: 'integer' },
                outcomes: { type: 'string' },
                medSteps: { type: 'integer' },
                medToolCalls: { type: 'integer' },
                medTokens: { type: 'integer' },
                medLlmMs: { type: 'integer' },
                medTtftMs: { type: 'integer' },
                medTokPerSec: { type: 'integer' },
                medToolMs: { type: 'integer' },
                medTtftTotalMs: { type: 'integer' },
                medDecodeMs: { type: 'integer' },
                medDecodeTokens: { type: 'integer' },
                suppress: { type: 'string' },
                medSuppressed: { type: 'integer' },
                topTools: { type: 'string' },
              },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.report }],
    },

    async execute(args, exec) {
      const parent = exec.agent
      if (!parent) throw new Error('bench_run requires an owning agent session')

      const task = args.task.trim()
      if (task.length === 0) throw new Error('bench_run: `task` must be a non-empty prompt')

      const labels = new Set()
      for (const variant of args.variants) {
        if (labels.has(variant.label)) throw new Error(`bench_run: duplicate variant label ${JSON.stringify(variant.label)}`)
        labels.add(variant.label)
        const contradiction = (variant.allow ?? []).filter((n) => (variant.deny ?? []).includes(n))
        if (contradiction.length > 0) {
          throw new Error(`bench_run: variant ${JSON.stringify(variant.label)} both allows and denies ${contradiction.map((n) => JSON.stringify(n)).join(', ')}`)
        }
      }

      const repeat = args.repeat ?? 1
      if (!Number.isSafeInteger(repeat) || repeat < 1) throw new Error('bench_run: `repeat` must be a positive integer')
      const plannedTrials = args.variants.length * repeat
      if (plannedTrials > maxTrials) {
        throw new Error(`bench_run: ${plannedTrials} trials exceeds the configured maxTrials of ${maxTrials}`)
      }

      const inherited = parent.options ?? {}
      const notes = new Set()

      // Dry run is the DEFAULT so a mistaken matrix costs nothing.
      if (args.confirm !== true) {
        const value = {
          dryRun: true,
          task,
          plannedTrials,
          ranTrials: 0,
          notes: [],
          variants: args.variants.map((variant) => ({
            label: variant.label,
            provider: variant.provider ?? inherited.provider ?? '(inherit)',
            model: variant.model ?? inherited.model ?? '(inherit)',
            runs: repeat,
            completed: 0,
            checked: 0,
            passed: 0,
            outcomes: '—',
            medSteps: 0,
            medToolCalls: 0,
            medTokens: 0,
            medLlmMs: 0,
            medTtftMs: 0,
            medTokPerSec: 0,
            medToolMs: 0,
            medTtftTotalMs: 0,
            medDecodeMs: 0,
            medDecodeTokens: 0,
            suppress: (variant.suppress ?? []).join(', '),
            medSuppressed: 0,
            topTools: '—',
          })),
          report: '',
        }
        value.report = renderReport(value)
        return value
      }

      // With fewer than three runs a "median" is just one of the samples, so
      // say so rather than letting the column imply a central tendency.
      if (repeat < 3) {
        notes.add(`repeat=${repeat}: the median columns are a single sample per arm, not a trend — use repeat 3+ to see variance`)
      }
      if (args.check === undefined) {
        notes.add('no `check` command: this run measured cost only, not whether any arm did the task correctly')
      }

      const cwd = parent.session?.header?.cwd
      const variants = []
      /** Every `agent/pre-step` source kind this run saw, for diagnosing a suppression that matched nothing. */
      const observedKinds = new Set()
      /** Every tool name offered to a trial, for diagnosing an allow/deny that matched nothing. */
      const offeredTools = new Set()
      /** Durable session ids this run created, so `bench_gc` can reclaim exactly these. */
      const sessionIds = []
      let ranTrials = 0
      for (const variant of args.variants) {
        const rows = []
        const checks = []
        for (let attempt = 0; attempt < repeat; attempt += 1) {
          if (exec.signal.aborted) {
            notes.add('cancelled: remaining trials were not run')
            break
          }
          let settled
          try {
            settled = await runTrial(variant, task, parent, exec.signal, observedKinds, offeredTools)
          } catch (error) {
            // The first failure is a composition problem (bad provider name, bad
            // model route, depth budget), not a flaky trial: fail loud rather
            // than burning the rest of the matrix against the same fault.
            if (ranTrials === 0) throw error
            notes.add(`variant ${variant.label}: trial failed to start — ${String(error?.message ?? error)}`)
            break
          }
          ranTrials += 1
          if (settled.run === undefined) {
            rows.push({
              stopReason: 'error', timedOut: true, steps: 0, toolCalls: 0, tokens: 0, llmMs: 0,
              ttftMs: 0, ttftTotalMs: 0, decodeMs: 0, tokPerSec: 0, toolMs: 0,
              suppressed: settled.stripped ?? 0, hidden: settled.hidden ?? 0, toolMix: new Map(), output: '',
            })
            continue
          }
          const row = collect(settled.run, settled.result, settled.timedOut, notes)
          if (row.sessionId !== undefined) sessionIds.push(row.sessionId)
          row.suppressed = settled.stripped ?? 0
          row.hidden = settled.hidden ?? 0
          rows.push(row)
          if (args.check !== undefined) {
            checks.push(await runCheck(args.check, row, variant, attempt, cwd, notes))
          }
        }

        const mix = new Map()
        for (const row of rows) {
          for (const [toolName, n] of row.toolMix) mix.set(toolName, (mix.get(toolName) ?? 0) + n)
        }
        const ranChecks = checks.filter((check) => check.ran)
        const failing = ranChecks.filter((check) => !check.pass)
        if (failing.length > 0) {
          notes.add(`variant ${variant.label}: ${failing.length} check failure(s) — ${failing[0].detail}`)
        }
        // Ablation fails SILENTLY when a kind never matches — no error, just an
        // arm that quietly ran with full context — so the mismatch is surfaced
        // alongside the kinds actually seen.
        // Same silent-failure risk as ablation: a misspelled tool name would
        // otherwise leave the arm running the full catalog while its label
        // claims otherwise.
        // Per NAME, not per arm: the default deny hides something in almost
        // every run, which would mask a typo in the caller's own list.
        const scoped = [...(variant.allow ?? []), ...(variant.deny ?? [])]
        const missing = scoped.filter((toolName) => !offeredTools.has(toolName))
        if (missing.length > 0 && rows.length > 0) {
          notes.add(
            `variant ${variant.label}: ${missing.map((n) => JSON.stringify(n)).join(', ')} was never offered to a trial, `
            + `so scoping it changed nothing. Tools offered this run: ${offeredTools.size > 0 ? [...offeredTools].sort().join(', ') : '(none seen)'}`,
          )
        }

        const requested = variant.suppress ?? []
        const strippedTotal = rows.reduce((sum, row) => sum + (row.suppressed ?? 0), 0)
        if (requested.length > 0 && strippedTotal === 0 && rows.length > 0) {
          notes.add(
            `variant ${variant.label}: suppression of ${requested.map((k) => JSON.stringify(k)).join(', ')} stripped NOTHING — `
            + `this arm ran with full context. Source kinds seen this run: ${observedKinds.size > 0 ? [...observedKinds].join(', ') : '(none)'}`,
          )
        }

        variants.push({
          label: variant.label,
          provider: variant.provider ?? inherited.provider ?? '(inherit)',
          model: variant.model ?? inherited.model ?? '(inherit)',
          runs: rows.length,
          suppress: requested.join(', '),
          medSuppressed: median(rows.map((row) => row.suppressed ?? 0)),
          completed: rows.filter((row) => row.stopReason === 'completed').length,
          checked: ranChecks.length,
          passed: ranChecks.filter((check) => check.pass).length,
          outcomes: formatOutcomes(rows),
          medSteps: median(rows.map((row) => row.steps)),
          medToolCalls: median(rows.map((row) => row.toolCalls)),
          medTokens: median(rows.map((row) => row.tokens)),
          medLlmMs: Math.round(median(rows.map((row) => row.llmMs))),
          medTtftMs: Math.round(median(rows.map((row) => row.ttftMs))),
          medTokPerSec: Math.round(median(rows.map((row) => row.tokPerSec))),
          medToolMs: Math.round(median(rows.map((row) => row.toolMs))),
          medTtftTotalMs: Math.round(median(rows.map((row) => row.ttftTotalMs))),
          medDecodeMs: Math.round(median(rows.map((row) => row.decodeMs))),
          medDecodeTokens: Math.round(median(rows.map((row) => row.decodeTokens))),
          topTools: formatToolMix(mix, rows.length),
        })
      }

      // When every arm walks the same trajectory, the task did not separate
      // them BY METHOD — it only timed them. Saying so matters because an
      // identical-shape table is easily misread as "these models are
      // equivalent", when it usually means the task left no room to differ.
      const measured = variants.filter((v) => v.runs > 0)
      if (measured.length > 1) {
        const shape = `${measured[0].medSteps}/${measured[0].medToolCalls}`
        if (measured.every((v) => `${v.medSteps}/${v.medToolCalls}` === shape)) {
          notes.add(
            `every arm ran the same trajectory shape (${measured[0].medSteps} steps, ${measured[0].medToolCalls} tool calls): `
            + 'this task does not separate them by method — read the pass and latency columns, and give the task more room if you wanted to compare strategies',
          )
        }
      }

      const at = nextRecordAt()
      const unit = await openLedger(notes)
      if (unit !== undefined) {
        try {
          // The key is time-ordered so history reads sort without parsing.
          await unit.putRecord(LEDGER_TABLE, `${at}-${Math.random().toString(36).slice(2, 8)}`, {
            at,
            task,
            repeat,
            checked: args.check !== undefined,
            plannedTrials,
            ranTrials,
            variants,
            // Flat, not per-variant: reclamation cares which directories this
            // run owns, never which arm produced them.
            sessionIds,
          })
        } catch (error) {
          notes.add(`ledger write failed: ${String(error?.message ?? error)}`)
        }
      }

      const value = {
        dryRun: false,
        task,
        plannedTrials,
        ranTrials,
        variants,
        notes: [...notes],
        report: '',
      }
      value.report = renderReport(value)
      return value
    },

    presentCall: (args) => ({
      card: 'generic',
      title: args.confirm === true
        ? `Bench ${args.variants?.length ?? 0} variants × ${args.repeat ?? 1}`
        : 'Bench plan (dry run)',
      kind: 'other',
      rawInput: args,
    }),
  })

  ctx.tools.register({
    name: 'bench_history',
    description:
      'List past bench_run results from the ledger, newest first, and report how each arm drifted '
      + 'between runs of the same task. Use it to tell a durable difference from a busy hour: '
      + 'generation throughput that holds while first-token latency moves was provider load, not the model.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: [],
      properties: {
        limit: { type: 'integer', description: 'How many past runs to show (default 10).' },
        task: { type: 'string', description: 'Only runs whose task contains this text.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['totalRuns', 'shown', 'report'],
        properties: {
          totalRuns: { type: 'integer' },
          shown: { type: 'integer' },
          report: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.report }],
    },

    async execute(args) {
      const limit = args.limit ?? 10
      if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('bench_history: `limit` must be a positive integer')

      const unit = await openLedger()
      if (unit === undefined) {
        return { totalRuns: 0, shown: 0, report: 'No ledger: the storage seam is not composed, so runs are not being recorded.' }
      }

      const snapshot = await unit.loadAll()
      // Newest first, tie-broken on the record key so a shared millisecond
      // still yields one stable order rather than the map's insertion order.
      const all = Object.entries(snapshot.tables?.[LEDGER_TABLE] ?? {})
        .filter(([, run]) => run !== null && typeof run === 'object')
        .sort(([ka, a], [kb, b]) => (b.at ?? 0) - (a.at ?? 0) || kb.localeCompare(ka))
        .map(([, run]) => run)
      const matching = args.task === undefined ? all : all.filter((run) => String(run.task ?? '').includes(args.task))
      const shown = matching.slice(0, limit)

      if (shown.length === 0) {
        return {
          totalRuns: all.length,
          shown: 0,
          report: all.length === 0
            ? 'The ledger is empty — no confirmed bench_run has been recorded yet.'
            : `No recorded run matches ${JSON.stringify(args.task)} (${all.length} in the ledger).`,
        }
      }

      const lines = [`${shown.length} of ${all.length} recorded runs, newest first.`, '']
      lines.push('| when | task | variant | pass | tokens | llm ms | ttft ms | tok/s |')
      lines.push('| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |')
      for (const run of shown) {
        for (const v of run.variants ?? []) {
          lines.push(
            `| ${localStamp(run.at)} | ${shorten(run.task)} | ${v.label} `
            + `| ${v.checked > 0 ? `${v.passed}/${v.checked}` : '—'} | ${dash(v.medTokens)} `
            + `| ${dash(v.medLlmMs)} | ${dash(v.medTtftMs)} | ${dash(v.medTokPerSec)} |`,
          )
        }
      }

      const drift = driftLines(matching)
      if (drift.length > 0) {
        lines.push('')
        lines.push('**Drift since the previous run of the same task**')
        lines.push('')
        for (const line of drift) lines.push(`- ${line}`)
        lines.push('')
        lines.push('_Throughput that holds while first-token latency moves is provider load. Both moving together is a route or model change._')
      }

      return { totalRuns: all.length, shown: shown.length, report: lines.join('\n') }
    },

    presentCall: (args) => ({
      card: 'generic',
      title: 'Bench history',
      kind: 'other',
      rawInput: args,
    }),
  })

  ctx.tools.register({
    name: 'bench_gc',
    description:
      'Reclaim the durable session directories that past bench_run trials left behind. Nothing in the '
      + 'harness expires them, and one matrix of 2 arms x repeat 3 leaves 6. Targets come from the ledger, '
      + 'so only sessions this plugin created are ever touched. It reports without changing anything '
      + 'unless `confirm` is true, and reclaiming MOVES directories to a trash folder; `purge` is the '
      + 'separate, irreversible step that empties it.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: [],
      properties: {
        task: { type: 'string', description: 'Only reclaim sessions from runs whose task contains this text.' },
        confirm: { type: 'boolean', description: 'Actually move the directories. Without it this only reports.' },
        purge: { type: 'boolean', description: 'Permanently delete the trash folder instead of reclaiming. Irreversible; needs `confirm`.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['recorded', 'found', 'reclaimed', 'bytes', 'report'],
        properties: {
          recorded: { type: 'integer' },
          found: { type: 'integer' },
          reclaimed: { type: 'integer' },
          bytes: { type: 'integer' },
          report: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.report }],
    },

    async execute(args) {
      // Purge is a different operation on a different directory: it empties the
      // trash rather than filling it, so it never consults the ledger.
      if (args.purge === true) {
        const bytes = await treeBytes(trashRoot)
        if (bytes === 0) {
          return { recorded: 0, found: 0, reclaimed: 0, bytes: 0, report: `Nothing to purge — \`${trashRoot}\` is empty or absent.` }
        }
        if (args.confirm !== true) {
          return {
            recorded: 0, found: 0, reclaimed: 0, bytes,
            report: `Purge would permanently delete ${humanBytes(bytes)} from \`${trashRoot}\`. This cannot be undone. Pass \`confirm: true\` to do it.`,
          }
        }
        await rm(trashRoot, { recursive: true, force: true })
        return { recorded: 0, found: 0, reclaimed: 0, bytes, report: `Purged ${humanBytes(bytes)} — \`${trashRoot}\` is gone.` }
      }

      const unit = await openLedger()
      if (unit === undefined) {
        return { recorded: 0, found: 0, reclaimed: 0, bytes: 0, report: 'No ledger: the storage seam is not composed, so there is no record of which sessions bench_run created.' }
      }
      const snapshot = await unit.loadAll()
      const runs = Object.values(snapshot.tables?.[LEDGER_TABLE] ?? {})
        .filter((run) => run !== null && typeof run === 'object')
      const matching = args.task === undefined ? runs : runs.filter((run) => String(run.task ?? '').includes(args.task))

      // Runs recorded before session ids were kept can never be reclaimed from
      // the ledger. Saying how many rather than silently reporting a smaller
      // number keeps the count honest against what the user sees on disk.
      const legacy = matching.filter((run) => !Array.isArray(run.sessionIds)).length
      const ids = [...new Set(matching.flatMap((run) => (Array.isArray(run.sessionIds) ? run.sessionIds : [])))]

      const targets = []
      let bytes = 0
      for (const id of ids) {
        const dir = await findSessionDir(sessionsRoot, id)
        if (dir === undefined) continue
        const size = await treeBytes(dir)
        bytes += size
        targets.push({ id, dir, size })
      }

      const preface = []
      if (legacy > 0) {
        preface.push(`${legacy} older run(s) predate session-id recording and cannot be reclaimed from the ledger; delete those directories by hand if they are still around.`)
      }
      const gone = ids.length - targets.length
      if (gone > 0) preface.push(`${gone} recorded session(s) are no longer in the sessions root — already reclaimed, or deleted by hand.`)

      if (targets.length === 0) {
        const body = ids.length === 0
          ? 'No recorded bench session to reclaim.'
          : `All ${ids.length} recorded session(s) have already left the sessions root — reclaimed into \`${trashRoot}\`, or deleted by hand.`
        return { recorded: ids.length, found: 0, reclaimed: 0, bytes: 0, report: [body, ...preface].join('\n\n') }
      }

      if (args.confirm !== true) {
        const lines = [
          `${targets.length} bench session(s) on disk, ${humanBytes(bytes)} total.`,
          '',
          `They would be MOVED to \`${trashRoot}\` — not deleted. Pass \`confirm: true\` to do it, then \`purge\` when you no longer want them back.`,
        ]
        if (preface.length > 0) lines.push('', ...preface)
        return { recorded: ids.length, found: targets.length, reclaimed: 0, bytes, report: lines.join('\n') }
      }

      await mkdir(trashRoot, { recursive: true })
      let reclaimed = 0
      let movedBytes = 0
      const failures = []
      for (const target of targets) {
        try {
          await rename(target.dir, join(trashRoot, target.id))
          reclaimed += 1
          movedBytes += target.size
        } catch (error) {
          failures.push(`${target.id}: ${String(error?.message ?? error)}`)
        }
      }

      const lines = [`Reclaimed ${reclaimed} of ${targets.length} bench session(s), ${humanBytes(movedBytes)}, to \`${trashRoot}\`.`]
      if (failures.length > 0) {
        lines.push('', `${failures.length} could not be moved:`, ...failures.map((f) => `- ${f}`))
      }
      if (preface.length > 0) lines.push('', ...preface)
      lines.push('', '_Nothing is deleted yet: move them back to restore, or run `bench_gc` with `purge: true, confirm: true` to free the space. The session projection cache keeps its own entries for these ids and is left alone._')
      return { recorded: ids.length, found: targets.length, reclaimed, bytes: movedBytes, report: lines.join('\n') }
    },

    presentCall: (args) => ({
      card: 'generic',
      title: args?.purge === true ? 'Purge bench trash' : 'Reclaim bench sessions',
      kind: 'other',
      rawInput: args,
    }),
  })
}
