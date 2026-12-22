// self-service: lets Claude look after its own session.
//
// Tools for the model: read how full the context window is, compact and
// carry on, switch Remote Control on and off, and run the slash commands the
// person allows. Those in the `sensitiveCommands` option have a tool of their own,
// so that a permission rule for the everyday ones never covers them, and run
// only when a model that reads what the person wrote says they asked for it.
//
// A slash command cannot run while a turn does, so a tool call only books it:
// the call ends the turn, the command runs once the session is idle, and the
// `resume` note the model left then starts its next turn. Without a note the
// session waits for the person.
//
// The tools that change something answer at tool.run, behind the permission
// check, so permission rules and auto mode apply to them. Reading the status
// changes nothing and answers ahead of the check.

import type { EngineInterface, Register } from 'claude-code'

import type { Resume } from '../types'
import { isAskedFor } from './judge'
import type { Said } from './judge'

type $ = EngineInterface

const STATUS = 'mcp__self-service__session_status'
const COMPACT = 'mcp__self-service__compact'
const REMOTE = 'mcp__self-service__remote_control'
const RUN = 'mcp__self-service__run_command'
const SENSITIVE = 'mcp__self-service__run_sensitive_command'

// The /config row "Enable Remote Control for all sessions".
const REMOTE_ROW = 'remoteControl'

// These have a tool that knows how to run them safely.
const OWN_TOOL: Record<string, string> = { compact: COMPACT, 'remote-control': REMOTE }

const RESUME = {
  type: 'string',
  description:
    'A note to yourself that starts your next turn once the command has run: what you were doing ' +
    'and what comes next. Leave it out to stop there and wait for the user.',
}

const commandSchema = (list: Set<string>) => ({
  type: 'object',
  properties: {
    command: { type: 'string', enum: [...list], description: 'The name, without the slash.' },
    args: { type: 'string', description: 'What follows the name.' },
    resume: RESUME,
  },
  required: ['command'],
})

type Booking = { command: string; args: string } & Required<Resume>

// The command that waits for the turn to end, and whether it has been sent off.
let booked: (Booking & { isSent: boolean }) | undefined

// Turns the mod has started by itself since the person last said something.
// Without a bound, compacting and resuming could go on all night.
const MAX_RESUMES = 10
let resumes = 0

// What the person and the model said lately, for the judge of sensitive
// commands. Kept here, not read from the transcript, where the mod's own resume
// notes and other mods' messages also stand as the user's.
const MAX_SAID = 16
const MAX_CHARS = 6_000
let said: Said[] = []

function hear(who: Said['who'], message: string): void {
  if (message.trim() === '') return
  said = [...said, { who, text: message.slice(0, MAX_CHARS) }].slice(-MAX_SAID)
}

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
const reason = (err: unknown): string => (err instanceof Error ? err.message : String(err))

const IN_SUBAGENT = { deny: 'Only the main conversation can do this, not a subagent.' }

// Why nothing can be booked now, if so.
function refusal(resume: string): { deny: string } | undefined {
  if (booked !== undefined) return { deny: `/${booked.command} is already waiting to run. End your turn first.` }
  if (resume !== '' && resumes >= MAX_RESUMES) {
    return {
      deny:
        `This session has resumed itself ${MAX_RESUMES} times since the user last wrote. ` +
        'Leave out the resume note, or tell the user where you are and wait.',
    }
  }
  return undefined
}

// Runs from a timer once the turn has ended: $.command.run is refused inside a
// hook that the turn itself waits on.
async function run($: $): Promise<void> {
  const b = booked
  if (b === undefined) return
  try {
    // The person may have connected since: the command would open its dialog.
    if (b.command === 'remote-control' && (await isRemote($)) === true) return
    const output = (await $.command.run({ command: b.command, args: b.args })).text ?? ''
    if (b.resume === '') return
    resumes++
    // Not starting with the slash: such a prompt is refused as a command.
    const ran = `The command /${b.command}${b.args ? ` ${b.args}` : ''} was run, as you asked.`
    const said = output ? `\n\nIts output:\n${output}` : ''
    const { drop } = await $.prompt.submit({
      text:
        `${ran}${said}\n\nYour note to yourself:\n${b.resume}\n\n` +
        'If the user has written something since you left this note, that comes first.',
    })
    if (drop !== undefined) $.ui.toast(`Not resumed after /${b.command}: ${drop}`)
  } catch (err) {
    // Also where a Stop by the person lands, so the model is not woken.
    $.ui.toast(`/${b.command} did not run or resume: ${reason(err)}`)
  } finally {
    booked = undefined
  }
}

// Undefined when the engine does not say. It also answers true when it cannot tell.
async function isRemote($: $): Promise<boolean | undefined> {
  return (await $.session.usage({ breakdown: 'summary' })).context.breakdown?.isPersistedOffBox
}

type CommandCall = { agentId?: string; command: string; args?: string } & Resume

// Serves both command tools: `list` is what the called one may run, `option`
// names it, and `sensitive` is what belongs to the other tool.
async function runCommand($: $, e: CommandCall, list: Set<string>, option: string, sensitive: Set<string>) {
  if (e.agentId !== undefined) return IN_SUBAGENT
  const command = text(e.command).replace(/^\//, '')
  if (Object.hasOwn(OWN_TOOL, command)) return { deny: `Use ${OWN_TOOL[command]} for /${command}.` }
  if (!list.has(command)) {
    if (sensitive.has(command)) return { deny: `Use ${SENSITIVE} for /${command}, once the user has asked for it.` }
    return { deny: `/${command} is not allowed. The user can add it to the "${option}" option of the self-service mod in /config.` }
  }
  if (sensitive.has(command) && !(await isAskedFor($, command, said))) {
    return {
      deny:
        `/${command} runs only when the user has asked for it, and it is not clear that they have. Do not look for another way ` +
        `to run it. Ask the user whether to, or they can type /${command} themselves.`,
    }
  }
  if (!(await $.command.list()).some(c => c.name === command)) return { deny: `This session has no command /${command}.` }
  const b = { command, args: text(e.args), resume: text(e.resume) }
  const no = refusal(b.resume)
  if (no) return no
  if (sensitive.has(command)) hear('ran', `/${command}`)
  booked = { ...b, isSent: false }
  return { result: `/${command} runs now that your turn ends.`, isEnd: true }
}

export const register: Register = (on, options) => {
  const names = (value: unknown): string[] =>
    String(value ?? '')
      .split(',')
      .map(name => name.trim().replace(/^\//, ''))
      .filter(name => name !== '' && !Object.hasOwn(OWN_TOOL, name))
  const sensitive = new Set(names(options.sensitiveCommands))
  // On both lists, a command counts as sensitive.
  const allowed = new Set(names(options.commands).filter(name => !sensitive.has(name)))

  on('session.start', async ($, e, next) => {
    // Headless runs end with their turn: there is no idle session to act on.
    if (!e.isInteractive) return next(e)
    await $.tool.register({
      name: 'session_status',
      title: 'Session status',
      description:
        'Reads the state of this session: how full the context window is, when auto-compaction runs, ' +
        'and whether Remote Control is connected ("connected" also where Claude Code cannot tell). ' +
        'Use it to judge whether to compact.',
      isReadOnly: true,
      isDeferred: false,
    })
    await $.tool.register({
      name: 'compact',
      title: 'Compact',
      description:
        'Compacts this conversation, as /compact does: a summary takes the place of the messages so far. ' +
        'Use it at a natural break (a piece of work finished and verified, a large exploration over) when ' +
        'the context holds much that the rest of the work does not need. Not in the middle of something ' +
        'whose details you still need. This ends your turn, so call it last and on its own.',
      inputSchema: {
        type: 'object',
        properties: {
          instructions: { type: 'string', description: 'What the summary must keep: decisions, file paths, open questions.' },
          resume: RESUME,
        },
      },
      isDeferred: false,
    })
    await $.tool.register({
      name: 'remote_control',
      title: 'Remote Control',
      description:
        'Switches Remote Control on or off for this session. On, the user can follow and steer the session ' +
        'from claude.ai or the Claude app, and the conversation is sent there. Use it when the user asks, or ' +
        'has said they want it, such as when they are about to leave the computer.',
      searchHint: 'remote control phone connect disconnect',
      inputSchema: {
        type: 'object',
        properties: { enabled: { type: 'boolean', description: 'true to connect, false to disconnect.' } },
        required: ['enabled'],
      },
    })
    if (allowed.size > 0) {
      await $.tool.register({
        name: 'run_command',
        title: 'Run slash command',
        description:
          `Runs a slash command in this session, as if the user typed it. Allowed: ${[...allowed].join(', ')}. ` +
          'This ends your turn, so call it last and on its own. You see the output only if you leave a resume note.',
        searchHint: 'run slash command in this session',
        inputSchema: commandSchema(allowed),
      })
    }
    if (sensitive.size > 0) {
      await $.tool.register({
        name: 'run_sensitive_command',
        title: 'Run sensitive slash command',
        description:
          `Runs a slash command the user marked as sensitive: ${[...sensitive].join(', ')}. ` +
          'It runs only when the user has asked for that command. Otherwise ask them first. ' +
          'This ends your turn, so call it last and on its own. You see the output only if you leave a resume note.',
        searchHint: `run sensitive slash command ${[...sensitive].join(' ')}`.slice(0, 256),
        inputSchema: commandSchema(sensitive),
      })
    }
    return next(e)
  })

  // Only watches: what the person writes starts the count of resumes over, and
  // is what the judge of sensitive commands reads.
  on('prompt.submit', ($, e, next) => {
    if (e.origin.kind === 'composer' || e.origin.kind === 'bridge') {
      resumes = 0
      if (sensitive.size > 0) hear('user', e.text)
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId === undefined && sensitive.size > 0) hear('assistant', e.answer)
    if (e.agentId !== undefined || booked === undefined || booked.isSent) return result
    if (e.reason === 'answer') {
      booked.isSent = true
      $.clock.after(0, () => void run($))
    } else {
      // Interrupted or failed: the person decides what happens next.
      $.ui.toast(`/${booked.command} was not run: the turn did not end by itself`)
      booked = undefined
    }
    return result
  })

  on('tool.call', { tool: STATUS }, async $ => {
    const { context } = await $.session.usage({ breakdown: 'summary' })
    const b = context.breakdown
    const status = {
      contextTokens: context.tokens ?? b?.totalTokens,
      contextWindow: context.window,
      contextPercent: context.percent,
      autoCompactAtTokens: b?.isAutoCompactEnabled ? b.autoCompactThreshold : undefined,
      remoteControl: b?.isPersistedOffBox === undefined ? 'unknown' : b.isPersistedOffBox ? 'connected' : 'off',
    }
    // A registered tool's result is text: an object fails the call.
    return { result: JSON.stringify(status) }
  })

  on('tool.run', { tool: COMPACT }, async ($, e) => {
    if (e.agentId !== undefined) return IN_SUBAGENT
    const b = { command: 'compact', args: text(e.instructions), resume: text(e.resume) }
    const no = refusal(b.resume)
    if (no) return no
    booked = { ...b, isSent: false }
    return { result: 'The conversation is compacted now that your turn ends.', isEnd: true }
  })

  on('tool.run', { tool: RUN }, ($, e) => runCommand($, e, allowed, 'commands', sensitive))
  on('tool.run', { tool: SENSITIVE }, ($, e) => runCommand($, e, sensitive, 'sensitiveCommands', sensitive))

  on('tool.run', { tool: REMOTE }, async ($, e) => {
    if (e.agentId !== undefined) return IN_SUBAGENT
    // A model that has not loaded the tool's schema may send the word.
    const given = String(e.enabled)
    if (given !== 'true' && given !== 'false') return { deny: 'enabled must be true or false.' }
    const enabled = given === 'true'
    const connected = await isRemote($)

    if (enabled) {
      // While connected, /remote-control opens its disconnect dialog instead.
      if (connected === true) {
        return { result: 'Remote Control appears to be connected already. The user can check with /remote-control.' }
      }
      if (connected === undefined) {
        return { deny: 'Cannot tell whether Remote Control is connected. Ask the user to run /remote-control.' }
      }
      const no = refusal('')
      if (no) return no
      booked = { command: 'remote-control', args: '', resume: '', isSent: false }
      return { result: 'Remote Control connects when this turn ends. The user then sees the link in the terminal.' }
    }

    if (booked?.command === 'remote-control') {
      if (booked.isSent) return { deny: 'Remote Control is connecting right now. Try again in a moment.' }
      booked = undefined
      if (connected === false) return { result: 'Remote Control will not connect after all. It is off.' }
    }
    if (connected === false) return { result: 'Remote Control is already off.' }
    // The command only offers a dialog to disconnect. Writing the startup
    // setting also switches this session, so write back the value it has.
    // That only disconnects where the value is "false": any other would have
    // to be changed, for every later session too.
    const row = (await $.config.list()).find(r => r.key === REMOTE_ROW)
    if (row === undefined) return { deny: 'Cannot switch Remote Control off from here. The user can, with /remote-control.' }
    if (row.value !== 'false') {
      return {
        deny:
          `"Enable Remote Control for all sessions" in /config is "${String(row.value)}", not "false", ` +
          'so switching it off here would change that setting for every session. The user can disconnect this one with /remote-control.',
      }
    }
    const { deny } = await $.config.set({ key: REMOTE_ROW, value: 'false' })
    if (deny !== undefined) return { deny }
    return (await isRemote($)) === false
      ? { result: 'Remote Control is off.' }
      : { result: 'Asked Remote Control to disconnect. Check session_status to confirm.' }
  })
}
