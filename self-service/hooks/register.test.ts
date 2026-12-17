import { expect, mock, test } from 'claude-code/testing'

const START = { cwd: '/', surface: 'terminal', isInteractive: true } as const
const tool = (name: string) => `mcp__self-service__${name}`

// Stands in for the engine; `log` is what the mod asked it to do.
function engine(on: any, world: { remote?: boolean; row?: string; commandFails?: boolean } = {}) {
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
        breakdown: { isAutoCompactEnabled: true, autoCompactThreshold: 160_000, isPersistedOffBox: world.remote ?? false },
      },
    },
  }))
  on('config.list', () => ({ value: [{ key: 'remoteControl', value: world.row ?? 'false' }] }))
  on('config.set', (_: any, e: any) => {
    log.push(['config', e.key, e.value])
    world.remote = false
    return { value: e.value }
  })
  on('command.run', (_: any, e: any) => {
    log.push(['command', e.command, e.args])
    if (world.commandFails) throw new Error('stopped')
    return { text: 'done' }
  })
  on('prompt.submit', (_: any, e: any) => {
    log.push(['prompt', e.text])
    return { text: e.text }
  })
  on('ui.toast', () => {
    log.push(['toast'])
    return { value: undefined }
  })
  return { log, clock, did: () => log.filter(([what]) => what !== 'register') }
}

test('compact ends the turn, compacts, then resumes with the note', async ($, on) => {
  const { clock, did } = engine(on)
  await $.session.start(START)
  const r: any = await $.tool.run({ tool: tool('compact'), tool_use_id: 't', instructions: 'keep the plan', resume: 'do step 2' } as any)
  expect(r.isEnd).toBe(true)
  await clock.settle()
  expect(did()[0]).toEqual(['command', 'compact', 'keep the plan'])
  expect(did()[1][0]).toBe('prompt')
  expect(did()[1][1]).toMatch(/do step 2/)
})

test('without a note the session waits', async ($, on) => {
  const { clock, did } = engine(on)
  await $.session.start(START)
  await $.tool.run({ tool: tool('compact'), tool_use_id: 't' } as any)
  await clock.settle()
  expect(did()).toEqual([['command', 'compact', '']])
})

test('a command that did not run does not wake the model, and frees the slot', async ($, on) => {
  const { clock, did } = engine(on, { commandFails: true })
  await $.session.start(START)
  await $.tool.run({ tool: tool('compact'), tool_use_id: 't', resume: 'go on' } as any)
  const second: any = await $.tool.run({ tool: tool('compact'), tool_use_id: 'u' } as any)
  expect(second.deny).toMatch(/already waiting/)
  await clock.settle()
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
  await clock.settle()
  expect(did()).toEqual([['command', 'usage', '']])
})

test('a subagent cannot act on the session', async ($, on) => {
  const { clock, did } = engine(on)
  await $.session.start(START)
  for (const name of ['compact', 'run_command', 'remote_control']) {
    const r: any = await $.tool.run({ tool: tool(name), tool_use_id: 't', agentId: 'a1', command: 'usage', enabled: true } as any)
    expect(r.deny).toMatch(/subagent/)
  }
  await clock.settle()
  expect(did()).toEqual([])
})

test('Remote Control connects once, and never through the dialog', async ($, on) => {
  const world = { remote: false }
  const { clock, did } = engine(on, world)
  await $.session.start(START)
  await $.tool.run({ tool: tool('remote_control'), tool_use_id: 't', enabled: true } as any)
  await clock.settle()
  expect(did()).toEqual([['command', 'remote-control', '']])
  world.remote = true
  const again: any = await $.tool.run({ tool: tool('remote_control'), tool_use_id: 'u', enabled: true } as any)
  expect(again.result).toMatch(/already connected/)
  await clock.settle()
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
