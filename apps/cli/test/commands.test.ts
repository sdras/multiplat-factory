import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Run, emptyView, type RunStatus, type RunView, type Stage } from '@mpf/core'
import { answerProblem, parseBudgetArg } from '../src/commands/control.ts'
import { portInput } from '../src/commands/port.ts'
import { runNote } from '../src/commands/runs.ts'
import {
  CliError,
  checkFlags,
  exitCodeFor,
  nextSteps,
  stoppedAtUntil,
} from '../src/commands/shared.ts'

const dir = mkdtempSync(join(tmpdir(), 'mpf-cli-'))
const file = join(dir, 'file.txt')
writeFileSync(file, 'x')

function run(
  status: RunStatus,
  over: { costUsd?: number; budgetUsd?: number; until?: string } = {},
) {
  return Run.parse({
    id: '01TESTRUN0000000000000000A',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    status,
    source: { locator: '/src' },
    targets: ['web'],
    options: { budgetUsd: over.budgetUsd ?? 30, until: over.until },
    runDir: '/runs/x',
    costUsd: over.costUsd ?? 0,
  })
}

function stage(id: string, status: Stage['status'], error?: { class: string; message: string }) {
  return { id, kind: id.split(':')[0], status, error } as unknown as Stage
}

function view(over: Partial<RunView>): RunView {
  return { ...emptyView(), ...over }
}

const ctx = { url: 'http://127.0.0.1:4310', embedded: false }
const text = (v: RunView, c = ctx) =>
  nextSteps(v, c)
    .map((s) => s.text)
    .join('\n')

describe('portInput', () => {
  it('builds the run input from valid arguments', () => {
    const input = portInput({ source: dir, to: 'ios, Android,ios', budget: '$60', until: 'plan' })
    expect(input.source.locator).toBe(dir)
    expect(input.targets).toEqual(['ios', 'android'])
    expect(input.options?.budgetUsd).toBe(60)
    expect(input.options?.until).toBe('plan')
    expect(input.options?.fake).toBe(false)
  })

  it('keeps a git URL as it is', () => {
    const input = portInput({ source: 'https://example.com/a/b.git', to: 'web' })
    expect(input.source.locator).toBe('https://example.com/a/b.git')
  })

  it.each([
    [{ source: dir, to: 'ios,windows' }, /unknown target "windows".*web, ios, android/],
    [{ source: dir, to: ' , ' }, /--to needs at least one/],
    [{ source: dir, to: 'web', budget: 'abc' }, /invalid --budget "abc"/],
    [{ source: dir, to: 'web', budget: '0' }, /invalid --budget/],
    [{ source: dir, to: 'web', budget: '-5' }, /invalid --budget/],
    [{ source: dir, to: 'web', budget: '501' }, /at most 500/],
    [
      { source: dir, to: 'web', until: 'test:android' },
      /stage kind, not a stage id: use --until test/,
    ],
    [{ source: dir, to: 'web', until: 'plann' }, /unknown stage "plann".*plan/],
    [{ source: dir, to: 'web', core: 'yes' }, /invalid --core "yes".*auto, always, never/],
    [{ source: dir, to: 'web', 'web-framework': 'angular' }, /invalid --web-framework/],
    [{ source: dir, to: 'web', provider: 'claude' }, /invalid --provider "claude".*anthropic/],
    [{ source: join(dir, 'missing'), to: 'web' }, /source path does not exist/],
    [{ source: file, to: 'web' }, /not a directory/],
    [{ source: 'ssh://host/repo.git', to: 'web' }, /unsupported source URL/],
    [{ source: '  ', to: 'web' }, /path or a git URL/],
  ])('refuses %j', (args, message) => {
    expect(() => portInput(args)).toThrow(CliError)
    expect(() => portInput(args)).toThrow(message)
  })
})

describe('parseBudgetArg', () => {
  it('reads a total or an addition', () => {
    expect(parseBudgetArg('60')).toEqual({ budgetUsd: 60 })
    expect(parseBudgetArg('$60')).toEqual({ budgetUsd: 60 })
    expect(parseBudgetArg('+30')).toEqual({ addUsd: 30 })
    expect(parseBudgetArg('+$7.5')).toEqual({ addUsd: 7.5 })
  })

  it.each(['', '+', 'abc', '0', '-3', '+0', '600'])('refuses %j', (raw) => {
    expect(() => parseBudgetArg(raw)).toThrow(CliError)
  })
})

describe('answerProblem', () => {
  const waiting = view({
    run: run('waiting_human'),
    stages: [stage('plan', 'waiting_human'), stage('generate:web', 'pending')],
    pending: {
      stageId: 'plan',
      reason: 'Review the plan',
      choices: [
        { id: 'continue', label: 'Go' },
        { id: 'reject', label: 'Stop' },
      ],
    },
  })

  it('accepts an offered choice, and approve or reject for any checkpoint', () => {
    expect(answerProblem(waiting, 'plan', 'continue')).toBeUndefined()
    expect(answerProblem(waiting, 'plan', 'approve')).toBeUndefined()
    expect(answerProblem(waiting, 'plan', 'reject')).toBeUndefined()
  })

  it('refuses a typo instead of letting it count as a go-ahead', () => {
    expect(answerProblem(waiting, 'plan', 'rejct')).toMatch(/not a choice.*continue, reject/)
  })

  it('names the waiting stage when another one is addressed', () => {
    expect(answerProblem(waiting, 'generate:web', 'approve')).toMatch(/is pending.*waiting: plan/)
    expect(answerProblem(waiting, 'plann', 'approve')).toMatch(/no stage "plann".*plan/)
  })
})

describe('nextSteps', () => {
  it('gives the exact answer command for a waiting run', () => {
    const out = text(
      view({
        run: run('waiting_human'),
        stages: [stage('critique:ios', 'waiting_human')],
        pending: {
          stageId: 'critique:ios',
          reason: 'One finding remains',
          choices: [
            { id: 'accept', label: 'Accept' },
            { id: 'reject', label: 'Reject' },
          ],
        },
      }),
    )
    expect(out).toContain('One finding remains')
    expect(out).toContain('mpf answer 01TESTRUN0000000000000000A critique:ios <accept|reject>')
  })

  it('finds the waiting stage without the question (a view built from a snapshot)', () => {
    const out = text(view({ run: run('waiting_human'), stages: [stage('plan', 'waiting_human')] }))
    expect(out).toContain('mpf answer 01TESTRUN0000000000000000A plan <approve|reject>')
  })

  it('points a run paused at its cap to the budget command', () => {
    const atCap = view({ run: run('paused', { costUsd: 30.4 }) })
    expect(text(atCap)).toMatch(/budget cap \(\$30\.40 of \$30 spent\).*mpf budget .* \+<usd>/)
    // A worker that ran out of its own share pauses the run below the cap.
    const workerCap = view({ run: run('paused', { costUsd: 22 }), pauseReason: 'budget exhausted' })
    expect(text(workerCap)).toMatch(/paused for budget.*mpf resume .*mpf budget/)
    const ceiling = view({ run: run('paused', { costUsd: 500, budgetUsd: 500 }) })
    expect(text(ceiling)).toContain('$500 is the ceiling')
    expect(text(ceiling)).not.toContain('mpf budget')
  })

  it('tells a requested stop from a pause', () => {
    const stopped = view({
      run: run('paused', { until: 'plan' }),
      stages: [stage('plan', 'succeeded')],
    })
    expect(stoppedAtUntil(stopped)).toBe(true)
    expect(exitCodeFor(stopped)).toBe(0)
    expect(text(stopped)).toMatch(/stopped after "plan" as requested.*mpf resume/)

    // Paused before the named stage finished: not what was asked for.
    const early = view({
      run: run('paused', { until: 'plan', costUsd: 30 }),
      stages: [stage('plan', 'paused')],
    })
    expect(stoppedAtUntil(early)).toBe(false)
    expect(exitCodeFor(early)).toBe(1)

    const byUser = view({ run: run('paused'), pauseReason: 'paused by user' })
    expect(text(byUser)).toMatch(/paused \(paused by user\).*mpf resume/)
  })

  it('names the blocked stage and how to retry it', () => {
    const out = text(
      view({
        run: run('failed'),
        stages: [
          stage('build:android', 'succeeded'),
          stage('test:android', 'blocked', { class: 'test', message: '3 flows fail' }),
        ],
      }),
    )
    expect(out).toContain('blocked test:android: 3 flows fail')
    expect(out).toContain('mpf rerun 01TESTRUN0000000000000000A test:android')
  })

  it('says so when a run marked running has no driver or the stream was lost', () => {
    const running = view({ run: run('running') })
    expect(text(running, { ...ctx, active: true } as never)).toBe('')
    expect(nextSteps(running, { ...ctx, active: false })[0]?.text).toMatch(/not driving it.*resume/)
    expect(nextSteps(running, { ...ctx, stalled: true })[0]?.text).toMatch(/nothing is driving/)
    expect(nextSteps(running, { ...ctx, lost: true })[0]?.text).toMatch(/lost the connection/)
  })

  it('has nothing to add to a success', () => {
    expect(nextSteps(view({ run: run('succeeded') }), ctx)).toEqual([])
  })
})

describe('runNote', () => {
  it('flags a cap pause and a running run nobody drives', () => {
    expect(runNote(run('paused', { costUsd: 30 }), new Set(), false)).toContain('at budget cap')
    expect(runNote(run('running'), new Set(), false)).toContain('not driven by the daemon')
    expect(runNote(run('running'), new Set(), true)).toContain('another process')
    expect(runNote(run('running'), new Set(['01TESTRUN0000000000000000A']), false)).toBe('')
    expect(runNote(run('running'), undefined, false)).toBe('')
    expect(runNote(run('succeeded'), new Set(), false)).toBe('')
  })
})

describe('checkFlags', () => {
  const known = { budget: true, resume: true, 'web-framework': true }

  it('passes the flags a command defines, their negations, and values', () => {
    expect(() =>
      checkFlags(['run1', '--budget', '60', '--no-resume', '--web-framework=vue', '-5'], known),
    ).not.toThrow()
    expect(() => checkFlags(['--help'], {})).not.toThrow()
    expect(() => checkFlags(['--', '--anything'], known)).not.toThrow()
  })

  it('refuses a misspelt flag instead of running on the defaults', () => {
    expect(() => checkFlags(['src', '--buget', '100'], known)).toThrow(
      /unknown option --buget; this command takes: --budget, --resume, --web-framework/,
    )
    expect(() => checkFlags(['--no-budgett'], known)).toThrow(CliError)
  })
})
