// sluice: connects Claude Code to sluice (github.com/PeterSR/systemd-sluice).
//
// sluice shapes Bash commands through Claude Code's shell prefix
// (CLAUDE_CODE_SHELL_PREFIX pointing at sluice-exec): a heavy command waits
// until the machine has room for it. A foreground Bash call would run into
// its own timeout while it waits, so this mod asks sluice how it classifies
// each Bash call before it runs, and has the heavy ones run in the
// background, where the model is notified when the command ends. sluice
// binds the later run to this answer, so both agree on what the command is.
//
// Changing the call's input would void auto mode's review of it, so a
// heavy command sent in the foreground is refused with a message that asks
// the model to send it again in the background.
//
// The line above the prompt shows sluice's queue while anything waits.
//
// The mod does nothing unless the shell prefix is sluice: without it,
// commands are not shaped and backgrounding them would only cost turns.
// Every failure (no daemon, a slow answer, bad output) leaves the call as
// it was.

import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { SluiceBand } from '../types'

type $ = EngineInterface

const band = atom({ plugin: 'sluice', key: 'band' } as const, null as SluiceBand)

const POLL_MS = 10_000
const REFUSE_FOR_MS = 10 * 60 * 1000
// Closer together than this, the same command was sent twice at once, not
// sent again by a model that has read the refusal.
const DUPLICATE_MS = 1_000
const CLASSIFY_TIMEOUT_MS = 2_000

type Plan = {
  op?: string
  namespace?: string
  class?: string
  need?: Record<string, number>
  answer?: number // the answer's id, for forget
}

type JobStatus = { namespace: string; class: string; command?: string; reason?: string }
type Status = { running?: JobStatus[] | null; waiting?: JobStatus[] | null; degraded?: string }

const S = {
  bin: undefined as string | undefined, // the sluice binary, when the prefix is sluice
  // Background tasks turned off: heavy calls cannot be sent there, so none
  // is refused.
  noBackground: false,
  // Inside a sluice job (a claude -p run as one), Bash calls run directly,
  // so nothing is classified or refused.
  inJob: false,
  // Whether a person is at the prompt. A headless session may end, and stop
  // its background commands, with its turn.
  isInteractive: true,
  // Commands refused lately, by session, agent, folder and command: one sent
  // in the foreground again within REFUSE_FOR_MS goes through.
  refused: new Map<string, number>(),
  poll: undefined as { cancel: () => void } | undefined,
}

// The prefix is .../sluice-exec, a link to the sluice binary beside it.
async function findBin($: $): Promise<string | undefined> {
  const prefix = await $.env.get('CLAUDE_CODE_SHELL_PREFIX')
  if (!prefix?.startsWith('/') || !prefix.endsWith('/sluice-exec')) return undefined
  return prefix.slice(0, -'-exec'.length)
}

// Every call is classified for this session, binding the run that follows.
// A background call is classified --patient: its run may wait in the queue
// as long as it takes. A foreground call binds as impatient, so a run the
// mod lets through keeps the short wait Claude Code's Bash timeout allows,
// and it replaces any answer left from a background call that never ran.
async function classify($: $, command: string, background: boolean): Promise<Plan | undefined> {
  if (S.bin === undefined) return undefined
  try {
    const cwd = await $.session.cwd()
    const session = await $.session.id()
    const r = await $.process.run([S.bin, 'classify', ...(background ? ['--patient'] : []), '--session', session, '--cwd', cwd, '--', command], {
      timeoutMs: CLASSIFY_TIMEOUT_MS,
    })
    if (r.exitCode !== 0) return undefined
    return JSON.parse(r.stdout) as Plan
  } catch {
    return undefined
  }
}

async function forget($: $, command: string, answer: number | undefined): Promise<void> {
  if (S.bin === undefined || answer === undefined) return
  try {
    const cwd = await $.session.cwd()
    const session = await $.session.id()
    await $.process.run([S.bin, 'forget', '--id', String(answer), '--session', session, '--cwd', cwd, '--', command], {
      timeoutMs: CLASSIFY_TIMEOUT_MS,
    })
  } catch {
    // Left alone, the answer runs out by itself. Until then the background
    // resend may start early rather than queue.
  }
}

function size(v: number): string {
  if (v >= 1 << 30) return `${(v / (1 << 30)).toFixed(1)}G`
  if (v >= 1 << 20) return `${Math.round(v / (1 << 20))}M`
  if (v >= 1 << 10) return `${Math.round(v / (1 << 10))}K`
  return String(Math.round(v * 10) / 10)
}

// One line of the band: the first line, cut to about 80 characters.
function short(s: string): string {
  const line = s.split('\n')[0] ?? ''
  return line.length > 80 ? `${line.slice(0, 79)}…` : line
}

function describeNeed(p: Plan): string {
  const parts = Object.entries(p.need ?? {}).map(([k, v]) => `${k} ${size(v)}`)
  return parts.length > 0 ? ` (needs ${parts.join(', ')})` : ''
}

async function refreshBand($: $): Promise<void> {
  let text: SluiceBand = null
  if (S.bin !== undefined) {
    try {
      const r = await $.process.run([S.bin, 'status', '--json'], { timeoutMs: 2_000 })
      if (r.exitCode === 0) {
        const st = JSON.parse(r.stdout) as Status
        const waiting = st.waiting ?? []
        const head = waiting[0]
        if (st.degraded) {
          // The daemon holds the socket but could not start: every command
          // runs directly, so this shows even when nothing waits.
          text = `sluice: degraded: ${short(st.degraded)}`
        } else if (head !== undefined) {
          const running = st.running?.length ?? 0
          const why = head.reason ? `: ${short(head.reason)}` : ''
          text = `sluice: ${running} running, ${waiting.length} waiting${why}`
        }
      }
    } catch {
      text = null
    }
  }
  try {
    if (text !== (await read($, band))) await update($, band, () => text)
  } catch {
    // Unloading, or refused: the next poll tries again.
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    S.bin = await findBin($)
    const off = await $.env.get('CLAUDE_CODE_DISABLE_BACKGROUND_TASKS')
    S.noBackground = off !== undefined && off !== '' && off !== '0' && off !== 'false'
    S.inJob = ((await $.env.get('SLUICE_JOB')) ?? '') !== ''
    S.isInteractive = e.isInteractive
    S.poll?.cancel()
    S.poll = S.bin === undefined ? undefined : $.clock.every(POLL_MS, () => void refreshBand($))
    void refreshBand($)
    return next(e)
  })

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    if (S.bin === undefined || S.noBackground || S.inJob) return next(e)
    // Classified in the background too: that binds the run that follows to
    // this answer, so sluice queues it rather than treating it as a call
    // with a timeout.
    const plan = await classify($, e.command, e.run_in_background === true)
    const key = [await $.session.id(), e.agentId ?? '', await $.session.cwd(), e.command].join('\u0000')
    if (e.run_in_background === true) {
      const result = await next(e)
      // Sent in the background as asked: the next foreground send is a new
      // one, to be refused again.
      if (result.deny === undefined) S.refused.delete(key)
      return result
    }
    // Another mod's call cannot act on a refusal written for the model.
    if (plan?.class !== 'heavy' || next.origin.plugin !== 'engine') return next(e)
    // Sent in the foreground again after a refusal: let it through rather
    // than refuse forever. Bound as impatient, so sluice normally starts it
    // within 20 s, inside the Bash timeout (not while the namespace is paused).
    const now = await $.clock.now()
    for (const [k, at] of S.refused) if (now - at > REFUSE_FOR_MS) S.refused.delete(k)
    const refusedAt = S.refused.get(key)
    if (refusedAt !== undefined && now - refusedAt >= DUPLICATE_MS) {
      S.refused.delete(key)
      return next(e)
    }
    // A duplicate keeps the first one's time, so refusals cannot go on.
    if (refusedAt === undefined) S.refused.set(key, now)
    // This call will not run: take its answer back, so it does not bind
    // the next run of the command (the background resend).
    await forget($, e.command, plan.answer)
    // Changing the call here (setting run_in_background) would void auto
    // mode's review of it, so the model is asked to send it again itself.
    void refreshBand($)
    return {
      deny:
        `sluice: this is a heavy command in namespace ${plan.namespace}${describeNeed(plan)}. ` +
        'Run the same command again with run_in_background set to true: it may wait in ' +
        "sluice's queue for room on the machine before it starts" +
        // A subagent's or a headless session's background commands may be
        // stopped at its final answer, with no notice.
        (e.agentId === undefined && S.isInteractive
          ? ', and you will be notified when it ends. '
          : '. Wait for its result before your final answer, because it may be stopped when you ' +
            'finish. If you cannot wait, send it again in the foreground instead. ') +
        'Do this for heavy commands (test suites, type checks, builds, e2e) ' +
        'from the start.',
    }
  }).catch(($, e, next) => next(e)) // a failure here must never stop the command

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const text = await read($, band)
    if (text === null || e.props.hasSurvey) return next(e)
    const { Box, Text } = $.ui.resolve(e)
    return (
      <Box>
        <Text dimColor>{text}</Text>
      </Box>
    )
  })
}
