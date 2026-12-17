// self-service: lets Claude look after its own session.
//
// Four tools for the model: read how full the context window is, compact and
// carry on, switch Remote Control on and off, and run the slash commands the
// person allows in the mod's `commands` option.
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

type $ = EngineInterface

const STATUS = 'mcp__self-service__session_status'
const COMPACT = 'mcp__self-service__compact'
const REMOTE = 'mcp__self-service__remote_control'
const RUN = 'mcp__self-service__run_command'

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

type Booking = { command: string; args: string } & Required<Resume>

// The command that waits for the turn to end, if any.
let booked: string | undefined

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')

const IN_SUBAGENT = { deny: 'Only the main conversation can do this, not a subagent.' }
const taken = () => ({ deny: `/${booked} is already waiting for this turn to end. End your turn first.` })

// Runs from a timer: $.command.run waits for the turn to end, and is refused
// inside a hook that the turn itself waits on.
function book($: $, b: Booking): void {
  booked = b.command
  $.clock.after(0, () => void run($, b))
}

async function run($: $, { command, args, resume }: Booking): Promise<void> {
  let output: string
  try {
    output = (await $.command.run({ command, args })).text ?? ''
  } catch (err) {
    // Also where a Stop by the person lands, so the model is not woken.
    $.ui.toast(`/${command} did not run: ${err instanceof Error ? err.message : String(err)}`)
    return
  } finally {
    booked = undefined
  }
  if (resume === '') return
  // Not starting with the slash: such a prompt is refused as a command.
  const ran = `The command /${command}${args ? ` ${args}` : ''} has run, as you asked.`
  const said = output ? `\n\nIts output:\n${output}` : ''
  await $.prompt.submit({ text: `${ran}${said}\n\nYour note to yourself:\n${resume}` })
}

// Undefined when the engine does not say. It answers true when it cannot tell.
async function isRemote($: $): Promise<boolean | undefined> {
  return (await $.session.usage({ breakdown: 'summary' })).context.breakdown?.isPersistedOffBox
}

export const register: Register = (on, options) => {
  const allowed = new Set(
    String(options.commands ?? '')
      .split(',')
      .map(name => name.trim().replace(/^\//, ''))
      .filter(name => name !== '' && !(name in OWN_TOOL)),
  )

  on('session.start', async ($, e, next) => {
    // Headless runs end with their turn: there is no idle session to act on.
    if (!e.isInteractive) return next(e)
    await $.tool.register({
      name: 'session_status',
      title: 'Session status',
      description:
        'Reads the state of this session: how full the context window is, when auto-compaction runs, ' +
        'and whether Remote Control is connected. Costs nothing. Use it to judge whether to compact.',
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
        inputSchema: {
          type: 'object',
          properties: {
            command: { type: 'string', enum: [...allowed], description: 'The name, without the slash.' },
            args: { type: 'string', description: 'What follows the name.' },
            resume: RESUME,
          },
          required: ['command'],
        },
      })
    }
    return next(e)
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
    if (booked !== undefined) return taken()
    book($, { command: 'compact', args: text(e.instructions), resume: text(e.resume) })
    return { result: 'The conversation is compacted now that your turn ends.', isEnd: true }
  })

  on('tool.run', { tool: RUN }, async ($, e) => {
    if (e.agentId !== undefined) return IN_SUBAGENT
    if (booked !== undefined) return taken()
    const command = text(e.command).replace(/^\//, '')
    if (command in OWN_TOOL) return { deny: `Use ${OWN_TOOL[command]} for /${command}.` }
    if (!allowed.has(command)) {
      return { deny: `/${command} is not allowed. The user can add it to the "commands" option of the self-service mod in /config.` }
    }
    book($, { command, args: text(e.args), resume: text(e.resume) })
    return { result: `/${command} runs now that your turn ends.`, isEnd: true }
  })

  on('tool.run', { tool: REMOTE }, async ($, e) => {
    if (e.agentId !== undefined) return IN_SUBAGENT
    // A model that has not loaded the tool's schema may send the word.
    const given = String(e.enabled)
    if (given !== 'true' && given !== 'false') return { deny: 'enabled must be true or false.' }
    const enabled = given === 'true'
    const connected = await isRemote($)

    if (enabled) {
      // While connected, /remote-control opens its disconnect dialog instead.
      if (connected !== false) return { result: 'Remote Control is already connected.' }
      if (booked !== undefined) return taken()
      book($, { command: 'remote-control', args: '', resume: '' })
      return { result: 'Remote Control connects when this turn ends. The user then sees the link in the terminal.' }
    }

    if (connected === false) return { result: 'Remote Control is already off.' }
    // The command only offers a dialog to disconnect. Writing the startup
    // setting also switches this session, so write back the value it has.
    // That only disconnects where the value is "false": any other would have
    // to be changed, for every later session too.
    const row = (await $.config.list()).find(r => r.key === REMOTE_ROW)
    if (row?.value !== 'false') {
      return {
        deny:
          'Remote Control is set to start by itself ("Enable Remote Control for all sessions" in /config is not "false"), ' +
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
