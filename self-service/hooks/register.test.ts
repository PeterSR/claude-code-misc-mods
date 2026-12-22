import { expect, mock, test } from 'claude-code/testing'

const START = { cwd: '/', surface: 'terminal', isInteractive: true } as const
const tool = (name: string) => `mcp__self-service__${name}`

type World = { remote?: boolean | null; row?: string | null; commandFails?: boolean; drop?: boolean; promptFails?: boolean; judge?: (prompt: string) => unknown }

// Stands in for the engine; `log` is what the mod asked it to do.
function engine(on: any, world: World = {}) {
  const log: any[] = []
  const clock = mock.clock(on)
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('tool.register', (_: any, e: any) => {
    log.push(['register', e.name])
    return { value: { tool: tool(e.name) } }
  })
  on('session.usage', () => ({
    value: {
      startedAt: 0,
      rateLimits: [],
      context: {
        tokens: 50_000,
        window: 200_000,
        percent: 25,
        breakdown: { isAutoCompactEnabled: true, autoCompactThreshold: 160_000, isPersistedOffBox: world.remote === null ? undefined : (world.remote ?? false) },
      },
    },
  }))
  on('config.list', () => ({ value: world.row === null ? [] : [{ key: 'remoteControl', value: world.row ?? 'false' }] }))
  on('config.set', (_: any, e: any) => {
    log.push(['config', e.key, e.value])
    world.remote = false
    return { value: e.value }
  })
  on('command.list', () => ({ value: ['usage', 'context', 'rename', 'reload-plugins'].map(name => ({ name, description: '', source: 'builtin' })) }))
  on('turn.complete', (_: any, e: any) => ({ text: e.answer }))
  on('command.run', (_: any, e: any) => {
    log.push(['command', e.command, e.args])
    if (world.commandFails) throw new Error('stopped')
    return { text: 'done' }
  })
  on('prompt.submit', (_: any, e: any) => {
    if (e.origin.kind !== 'plugin') return { text: e.text }
    log.push(['prompt', e.text])
    if (world.promptFails) throw new Error('refused')
    if (world.drop) return { drop: 'no' }
    return { text: e.text }
  })
  on('model.complete', (_: any, e: any) => {
    log.push(['judge', e.prompt])
    return { value: world.judge?.(e.prompt) }
  })
  on('ui.toast', () => {
    log.push(['toast'])
    return { value: undefined }
  })
  return { log, clock, did: () => log.filter(([what]) => what !== 'register') }
}

async function endTurn($: any, clock: any, reason = 'answer') {
  await $.turn.complete({ turnId: 't1', answer: '', reason, durationMs: 1, isAborted: reason === 'aborted' })
  await clock.settle()
}

test('compact ends the turn, compacts, then resumes with the note', async ($, on) => {
  const { clock, did } = engine(on)
  await $.session.start(START)
  const r: any = await $.tool.run({ tool: tool('compact'), tool_use_id: 't', instructions: 'keep the plan', resume: 'do step 2' } as any)
  expect(r.isEnd).toBe(true)
  await endTurn($, clock)
  expect(did()[0]).toEqual(['command', 'compact', 'keep the plan'])
  expect(did()[1][0]).toBe('prompt')
  expect(did()[1][1]).toMatch(/do step 2/)
})

test('without a note the session waits', async ($, on) => {
  const { clock, did } = engine(on)
  await $.session.start(START)
  await $.tool.run({ tool: tool('compact'), tool_use_id: 't' } as any)
  await endTurn($, clock)
  expect(did()).toEqual([['command', 'compact', '']])
})

test('a command that did not run does not wake the model, and frees the slot', async ($, on) => {
  const { clock, did } = engine(on, { commandFails: true })
  await $.session.start(START)
  await $.tool.run({ tool: tool('compact'), tool_use_id: 't', resume: 'go on' } as any)
  const second: any = await $.tool.run({ tool: tool('compact'), tool_use_id: 'u' } as any)
  expect(second.deny).toMatch(/already waiting/)
  await endTurn($, clock)
  expect(did().map(([what]) => what)).toEqual(['command', 'toast'])
  const third: any = await $.tool.run({ tool: tool('compact'), tool_use_id: 'v' } as any)
  expect(third.deny).toBe(undefined)
})

test('only allowed commands run', { options: { commands: '/usage, compact' } }, async ($, on) => {
  const { clock, did } = engine(on)
  await $.session.start(START)
  const run = (command: string): Promise<any> => $.tool.run({ tool: tool('run_command'), tool_use_id: 't', command } as any)
  expect((await run('permissions')).deny).toMatch(/not allowed/)
  expect((await run('compact')).deny).toMatch(/Use mcp__self-service__compact/)
  expect((await run('/usage')).isEnd).toBe(true)
  await endTurn($, clock)
  expect(did()).toEqual([['command', 'usage', '']])
})

test('a subagent cannot act on the session', async ($, on) => {
  const { clock, did } = engine(on)
  await $.session.start(START)
  for (const name of ['compact', 'run_command', 'remote_control']) {
    const r: any = await $.tool.run({ tool: tool(name), tool_use_id: 't', agentId: 'a1', command: 'usage', enabled: true } as any)
    expect(r.deny).toMatch(/subagent/)
  }
  await endTurn($, clock)
  expect(did()).toEqual([])
})

test('Remote Control connects once, and never through the dialog', async ($, on) => {
  const world = { remote: false }
  const { clock, did } = engine(on, world)
  await $.session.start(START)
  await $.tool.run({ tool: tool('remote_control'), tool_use_id: 't', enabled: true } as any)
  await endTurn($, clock)
  expect(did()).toEqual([['command', 'remote-control', '']])
  world.remote = true
  const again: any = await $.tool.run({ tool: tool('remote_control'), tool_use_id: 'u', enabled: true } as any)
  expect(again.result).toMatch(/connected already/)
  await endTurn($, clock)
  expect(did().length).toBe(1)
})

test('Remote Control disconnects by writing the setting it already has', async ($, on) => {
  const { did } = engine(on, { remote: true })
  await $.session.start(START)
  const r: any = await $.tool.run({ tool: tool('remote_control'), tool_use_id: 't', enabled: false } as any)
  expect(r.result).toBe('Remote Control is off.')
  expect(did()).toEqual([['config', 'remoteControl', 'false']])
})

test('a startup setting the person chose is not changed', async ($, on) => {
  const { did } = engine(on, { remote: true, row: 'true' })
  await $.session.start(START)
  const r: any = await $.tool.run({ tool: tool('remote_control'), tool_use_id: 't', enabled: false } as any)
  expect(r.deny).toMatch(/every session/)
  expect(did()).toEqual([])
})

test('a headless run gets no tools', async ($, on) => {
  const { log } = engine(on)
  await $.session.start({ cwd: '/', surface: null, isInteractive: false })
  expect(log).toEqual([])
})

test('the status is text, and says whether Remote Control is connected', async ($, on) => {
  engine(on, { remote: true })
  await $.session.start(START)
  const r: any = await $.tool.call({ tool: tool('session_status') } as any)
  expect(typeof r.result).toBe('string')
  expect(JSON.parse(r.result)).toEqual({
    contextTokens: 50_000,
    contextWindow: 200_000,
    contextPercent: 25,
    autoCompactAtTokens: 160_000,
    remoteControl: 'connected',
  })
})

test('nothing runs before the turn ends, nor after an interrupted one', async ($, on) => {
  const { clock, did } = engine(on)
  await $.session.start(START)
  await $.tool.run({ tool: tool('compact'), tool_use_id: 't', resume: 'go on' } as any)
  await clock.settle()
  expect(did()).toEqual([])
  await endTurn($, clock, 'aborted')
  expect(did()).toEqual([['toast']])
  await endTurn($, clock)
  expect(did()).toEqual([['toast']])
})

test('off takes back an on from the same turn', async ($, on) => {
  const { clock, did } = engine(on)
  await $.session.start(START)
  const set = (enabled: boolean): Promise<any> => $.tool.run({ tool: tool('remote_control'), tool_use_id: 't', enabled } as any)
  await set(true)
  expect((await set(false)).result).toMatch(/will not connect/)
  await endTurn($, clock)
  expect(did()).toEqual([])
})

test('connecting is skipped when the person has connected meanwhile', async ($, on) => {
  const world: World = { remote: false }
  const { clock, did } = engine(on, world)
  await $.session.start(START)
  await $.tool.run({ tool: tool('remote_control'), tool_use_id: 't', enabled: true } as any)
  world.remote = true
  await endTurn($, clock)
  expect(did()).toEqual([])
})

test('an unknown Remote Control state is not called connected', async ($, on) => {
  engine(on, { remote: null, row: null })
  await $.session.start(START)
  for (const enabled of [true, false]) {
    const r: any = await $.tool.run({ tool: tool('remote_control'), tool_use_id: 't', enabled } as any)
    expect(r.deny).toMatch(/Cannot/)
  }
})

for (const world of [{ drop: true }, { promptFails: true }] as World[]) {
  test(`a resume that does not arrive is told: ${JSON.stringify(world)}`, async ($, on) => {
    const { clock, did } = engine(on, world)
    await $.session.start(START)
    await $.tool.run({ tool: tool('compact'), tool_use_id: 't', resume: 'go on' } as any)
    await endTurn($, clock)
    expect(did().map(([what]) => what)).toEqual(['command', 'prompt', 'toast'])
  })
}

test('a listed command the session lacks is refused', { options: { commands: 'nosuch, constructor' } }, async ($, on) => {
  engine(on)
  await $.session.start(START)
  for (const command of ['nosuch', 'constructor']) {
    const r: any = await $.tool.run({ tool: tool('run_command'), tool_use_id: 't', command } as any)
    expect(r.deny).toMatch(/has no command/)
  }
})

test('the session resumes itself 10 times, until the person writes', async ($, on) => {
  const { clock } = engine(on)
  await $.session.start(START)
  const compact = (): Promise<any> => $.tool.run({ tool: tool('compact'), tool_use_id: 't', resume: 'go on' } as any)
  for (let i = 0; i < 10; i++) {
    expect((await compact()).deny).toBe(undefined)
    await endTurn($, clock)
  }
  expect((await compact()).deny).toMatch(/10 times/)
  await $.prompt.submit({ text: 'carry on', origin: { kind: 'composer' } } as any)
  expect((await compact()).deny).toBe(undefined)
})

const SENSITIVE = { options: { commands: 'usage, reload-plugins', sensitiveCommands: 'reload-plugins' } }
const answer = (text: string) => ({ isAnswered: true, text, usage: { input_tokens: 1, output_tokens: 1 } })
const command = ($: any, name: string, command: string, more = {}): Promise<any> =>
  $.tool.run({ tool: tool(name), tool_use_id: 't', command, ...more })
const say = ($: any, text: string, kind = 'composer') => $.prompt.submit({ text, origin: { kind, name: 'x' } })

test('a sensitive command runs from its own tool, when the judge says it was asked for', SENSITIVE, async ($, on) => {
  const { clock, did, log } = engine(on, { judge: () => answer('{"asked": true}') })
  await $.session.start(START)
  expect(log.map(([, name]) => name)).toContain('run_sensitive_command')
  await say($, 'genindlæs mine plugins')
  expect((await command($, 'run_command', 'reload-plugins')).deny).toMatch(/run_sensitive_command/)
  expect((await command($, 'run_sensitive_command', 'usage')).deny).toMatch(/not allowed/)
  expect((await command($, 'run_sensitive_command', 'reload-plugins', { agentId: 'a1' })).deny).toMatch(/subagent/)
  expect(did().length).toBe(0)
  expect((await command($, 'run_sensitive_command', 'reload-plugins')).isEnd).toBe(true)
  await endTurn($, clock)
  expect(did().map(([what]) => what)).toEqual(['judge', 'command'])
})

test('the judge reads the person, the model and what ran, not other mods', SENSITIVE, async ($, on) => {
  const { clock, did } = engine(on, { judge: () => answer('{"asked": true}') })
  await $.session.start(START)
  await say($, 'from the person')
  await say($, 'from a mod', 'plugin')
  await command($, 'run_sensitive_command', 'reload-plugins')
  await $.turn.complete({ turnId: 't1', answer: 'from the model', reason: 'answer', durationMs: 1, isAborted: false } as any)
  await clock.settle()
  await command($, 'run_sensitive_command', 'reload-plugins')
  const prompts = did().filter(([what]) => what === 'judge').map(([, p]) => JSON.parse(p.split('\n')[0]).conversation)
  expect(prompts[0]).toEqual([{ who: 'user', text: 'from the person' }])
  expect(prompts[1]).toEqual([
    { who: 'user', text: 'from the person' },
    { who: 'ran', text: '/reload-plugins' },
    { who: 'assistant', text: 'from the model' },
  ])
})

const noes: Record<string, (prompt: string) => unknown> = {
  'says no': () => answer('{"asked": false}'),
  'makes no sense': () => answer('yes, sure'),
  'cannot be reached': () => ({ isAnswered: false, reason: 'api-error', status: 529, usage: {} }),
  fails: () => {
    throw new Error('blocked model')
  },
}
for (const [name, judge] of Object.entries(noes)) {
  test(`a sensitive command is refused when the judge ${name}`, SENSITIVE, async ($, on) => {
    const { clock, did } = engine(on, { judge })
    await $.session.start(START)
    await say($, 'reload the plugins')
    expect((await command($, 'run_sensitive_command', 'reload-plugins')).deny).toMatch(/not clear that they have/)
    await endTurn($, clock)
    expect(did().map(([what]) => what)).toEqual(['judge'])
  })
}

test('nothing from the person means no, without asking the judge', SENSITIVE, async ($, on) => {
  const { did } = engine(on, { judge: () => answer('{"asked": true}') })
  await $.session.start(START)
  await say($, 'reload the plugins', 'plugin')
  expect((await command($, 'run_sensitive_command', 'reload-plugins')).deny).toMatch(/not clear/)
  expect(did().map(([what]) => what)).toEqual(['prompt'])
})

test('there is no sensitive tool by default', async ($, on) => {
  const { log } = engine(on)
  await $.session.start(START)
  expect(log.map(([, name]) => name)).not.toContain('run_sensitive_command')
})
