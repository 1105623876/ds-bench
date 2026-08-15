/**
 * dsh-bench (P0) — run ONE task across several model/config variants and report
 * the trajectory metrics side by side.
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
 *
 * Deliberate P0 limits, each with a reason rather than an oversight:
 *  - Trials run SEQUENTIALLY. Concurrency would pollute `llmMs`/`ttftMs` with
 *    queueing delay and make the wall-time columns incomparable.
 *  - Aggregates are MEDIANS and a completion count, never means. Trajectory
 *    outcomes are closer to Bernoulli than to Gaussian, and a mean over a
 *    bimodal sample reports a value no run produced.
 *  - No preset axis: `SubagentStartRequest` has no preset override (children
 *    join their parent's preset), so that axis needs `ctx.agents.create()`.
 *  - No context-ablation axis and no pass/fail check command yet.
 *
 * Dependency-free on purpose: it is mounted by absolute path from outside the
 * profile, where bare specifiers like `@deepseek-ai/dsh-tools` do not resolve.
 * Everything it needs is reachable through `ctx`.
 */

/** Cordis plugin name used by loader diagnostics. */
export const name = 'dsh-bench'

/**
 * Hard requirements. The two metric seams are NOT listed here: they are picked
 * up through `ctx.inject(…)` below so a composition without them still yields
 * the tool-mix and completion columns.
 *
 * Cordis gates service ACCESS, not just activation: reading `ctx.tokenMeter`
 * without declaring it throws `cannot get property "tokenMeter" without
 * inject`. A try/catch around the read is therefore not enough — an undeclared
 * optional dependency is unreadable, never merely undefined.
 */
export const inject = ['tools', 'subagents']

const DEFAULT_PROVIDER = 'spawn'
const DEFAULT_MAX_TRIALS = 24

/** Median of a numeric sample; 0 for an empty one. Even-length takes the lower middle. */
function median(values) {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor((sorted.length - 1) / 2)]
}

/** `read×3, bash×2` — the trial's tool mix, busiest first, at most four entries. */
function formatToolMix(counts) {
  const entries = [...counts.entries()].sort((a, b) => b[1] - a[1])
  if (entries.length === 0) return '—'
  const shown = entries.slice(0, 4).map(([toolName, n]) => `${toolName}×${n}`)
  return entries.length > 4 ? `${shown.join(', ')}, …` : shown.join(', ')
}

export function apply(ctx, config) {
  const providerName = typeof config?.providerName === 'string' ? config.providerName : DEFAULT_PROVIDER
  const maxTrials = Number.isSafeInteger(config?.maxTrials) && config.maxTrials > 0 ? config.maxTrials : DEFAULT_MAX_TRIALS

  // Optional metric seams. Each callback runs only while its service is
  // composed and unloads when it goes away, so the captured context is either
  // live or absent — never stale.
  let projectionsCtx
  let meterCtx
  ctx.inject(['sessionProjections'], (injected) => {
    projectionsCtx = injected
    injected.on('dispose', () => { if (projectionsCtx === injected) projectionsCtx = undefined })
  })
  ctx.inject(['tokenMeter'], (injected) => {
    meterCtx = injected
    injected.on('dispose', () => { if (meterCtx === injected) meterCtx = undefined })
  })

  /**
   * Fold one settled child's durable log into the trial row. Every optional
   * seam degrades to a note instead of failing the run: a missing metric is
   * worth reporting, but it must not discard trials the user already paid for.
   */
  const collect = (run, result, notes) => {
    const session = run.localAgent?.session
    const row = {
      stopReason: result.stopReason,
      steps: 0,
      toolCalls: 0,
      tokens: 0,
      llmMs: 0,
      toolMix: new Map(),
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

    if (projectionsCtx === undefined) notes.add('session-projection seam not composed: step counts and wall times are 0')
    else {
      try {
        const stats = projectionsCtx.sessionProjections.snapshot(session).values.sessionStats
        if (stats === undefined) notes.add('sessionStats projection unit not registered: step counts and wall times are 0')
        else {
          row.steps = stats.steps
          row.llmMs = stats.llmMs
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

  /** Start one child, await its terminal result, fold it, and always release it. */
  const runTrial = async (variant, task, parent, signal) => {
    const agentOptions = {}
    if (variant.provider !== undefined) agentOptions.provider = variant.provider
    if (variant.model !== undefined) agentOptions.model = variant.model
    if (variant.maxTokens !== undefined) agentOptions.maxTokens = variant.maxTokens

    const run = await ctx.subagents.start(providerName, {
      label: `bench:${variant.label}`,
      prompt: [{ type: 'text', text: task }],
      parent,
      signal,
      ...(Object.keys(agentOptions).length > 0 ? { agentOptions } : {}),
    })
    try {
      return { run, result: await run.result }
    } finally {
      await run.dispose()
    }
  }

  const renderReport = (value) => {
    const lines = []
    // A dry run has no measurements, so it renders as a plan rather than a
    // table of zeros that reads like every arm scored nothing.
    if (value.dryRun) {
      lines.push(`**Dry run** — ${value.plannedTrials} trials planned, nothing was sent. Pass \`confirm: true\` to execute.`)
      lines.push('')
      for (const v of value.variants) lines.push(`- \`${v.label}\` — ${v.provider}/${v.model} × ${v.runs}`)
      lines.push('')
      lines.push(`> Task: ${JSON.stringify(value.task)}`)
      return lines.join('\n')
    }

    lines.push(`Ran **${value.ranTrials}/${value.plannedTrials}** trials.`)
    lines.push('')
    lines.push('| variant | provider/model | runs | completed | steps | tool calls | tokens | llm ms | tool mix |')
    lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |')
    for (const v of value.variants) {
      lines.push(
        `| ${v.label} | ${v.provider}/${v.model} | ${v.runs} | ${v.completed}/${v.runs} `
        + `| ${v.medSteps} | ${v.medToolCalls} | ${v.medTokens} | ${v.medLlmMs} | ${v.topTools} |`,
      )
    }
    lines.push('')
    lines.push('_Medians across runs; `completed` counts trials whose stop reason was `completed`._')
    if (value.notes.length > 0) {
      lines.push('')
      for (const note of value.notes) lines.push(`- ⚠ ${note}`)
    }
    return lines.join('\n')
  }

  ctx.tools.register({
    name: 'bench_run',
    description:
      'Run one task across several model/config variants and compare their trajectories '
      + '(steps, tool calls, tokens, model wall time). Trials run sequentially as fresh one-shot '
      + 'subagents that see ONLY the given task text. Spends real tokens: it plans and returns '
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
            },
          },
        },
        repeat: {
          type: 'integer',
          description: 'Runs per variant (default 1). Use 3+ when comparing outcomes rather than shape.',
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
              required: ['label', 'provider', 'model', 'runs', 'completed', 'medSteps', 'medToolCalls', 'medTokens', 'medLlmMs', 'topTools'],
              properties: {
                label: { type: 'string' },
                provider: { type: 'string' },
                model: { type: 'string' },
                runs: { type: 'integer' },
                completed: { type: 'integer' },
                medSteps: { type: 'integer' },
                medToolCalls: { type: 'integer' },
                medTokens: { type: 'integer' },
                medLlmMs: { type: 'integer' },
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
            medSteps: 0,
            medToolCalls: 0,
            medTokens: 0,
            medLlmMs: 0,
            topTools: '—',
          })),
          report: '',
        }
        value.report = renderReport(value)
        return value
      }

      const variants = []
      let ranTrials = 0
      for (const variant of args.variants) {
        const rows = []
        for (let attempt = 0; attempt < repeat; attempt += 1) {
          if (exec.signal.aborted) {
            notes.add('cancelled: remaining trials were not run')
            break
          }
          let settled
          try {
            settled = await runTrial(variant, task, parent, exec.signal)
          } catch (error) {
            // The first failure is a composition problem (bad provider name, bad
            // model route, depth budget), not a flaky trial: fail loud rather
            // than burning the rest of the matrix against the same fault.
            if (ranTrials === 0) throw error
            notes.add(`variant ${variant.label}: trial failed to start — ${String(error?.message ?? error)}`)
            break
          }
          ranTrials += 1
          rows.push(collect(settled.run, settled.result, notes))
        }

        const mix = new Map()
        for (const row of rows) {
          for (const [toolName, n] of row.toolMix) mix.set(toolName, (mix.get(toolName) ?? 0) + n)
        }
        variants.push({
          label: variant.label,
          provider: variant.provider ?? inherited.provider ?? '(inherit)',
          model: variant.model ?? inherited.model ?? '(inherit)',
          runs: rows.length,
          completed: rows.filter((row) => row.stopReason === 'completed').length,
          medSteps: median(rows.map((row) => row.steps)),
          medToolCalls: median(rows.map((row) => row.toolCalls)),
          medTokens: median(rows.map((row) => row.tokens)),
          medLlmMs: Math.round(median(rows.map((row) => row.llmMs))),
          topTools: formatToolMix(mix),
        })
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
        : `Bench plan (dry run)`,
      kind: 'other',
      rawInput: args,
    }),
  })
}
