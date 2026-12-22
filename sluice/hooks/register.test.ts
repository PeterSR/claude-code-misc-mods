import { expect, mock, test } from 'claude-code/testing'

const START = { cwd: '/w', surface: 'terminal', isInteractive: true } as const
const PREFIX = { CLAUDE_CODE_SHELL_PREFIX: '/usr/local/bin/sluice-exec' }

type World = { env?: Record<string, string>; classify?: () => unknown; status?: unknown }

// Stands in for the engine and sluice; every command is heavy unless told.
function engine(on: any, world: World = {}) {
  const ran: string[] = []
  const argvs: string[][] = []
  let id = 0
  const clock = mock.clock(on)
  mock.env(on, world.env ?? PREFIX)
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 's1' }))
  on('session.cwd', () => ({ value: '/w' }))
  on('process.run', (_: any, e: any) => {
    argvs.push([...e.argv])
    const ok = (v: unknown) => ({ value: { exitCode: 0, stdout: JSON.stringify(v), stderr: '' } })
    if (e.argv[1] === 'status') return ok(world.status ?? {})
    if (e.argv[1] === 'forget') return ok({})
    return world.classify ? world.classify() : ok({ class: 'heavy', namespace: 'n', need: { cpu: 1.3333, memory: 734003.2 }, answer: ++id })
  })
  on('tool.call', (_: any, e: any) => {
    ran.push(e.command)
    return { result: {} }
  })
  // What a model takes to read a refusal and answer it.
  const later = () => clock.advance(5_000)
  return { ran, later, calls: (what: string) => argvs.filter(a => a[1] === what) }
}

const bash = ($: any, command: string, more: object = {}): Promise<any> => $.tool.call({ tool: 'Bash', command, ...more })

test('refused, sent in the background, then refused again', async ($, on) => {
  const { later, ran, calls } = engine(on)
  await $.session.start(START)
  const first = await bash($, 'npm test')
  expect(first.deny).toMatch(/needs cpu 1\.3, memory 717K/)
  expect(first.deny).toMatch(/you will be notified/)
  expect((await bash($, 'npm test', { run_in_background: true })).deny).toBe(undefined)
  await later()
  expect((await bash($, 'npm test')).deny).toMatch(/heavy/)
  expect(ran).toEqual(['npm test'])
  expect(calls('classify').map(a => a.includes('--patient'))).toEqual([false, true, false])
  expect(calls('forget').map(a => a[3])).toEqual(['1', '3'])
})

test('a second foreground send goes through, also with two commands in turn', async ($, on) => {
  const { later, ran } = engine(on)
  await $.session.start(START)
  await bash($, 'a')
  await bash($, 'b')
  await later()
  await bash($, 'a')
  await bash($, 'b')
  expect(ran).toEqual(['a', 'b'])
})

test('the same command twice at once is refused twice, then goes through', async ($, on) => {
  const { later, ran } = engine(on)
  await $.session.start(START)
  for (const r of await Promise.all([bash($, 'a'), bash($, 'a')])) expect(r.deny).toMatch(/heavy/)
  await later()
  await bash($, 'a')
  expect(ran).toEqual(['a'])
})

test('one agent does not use up the refusal of another, and is told to wait', async ($, on) => {
  const { later, ran } = engine(on)
  await $.session.start(START)
  await bash($, 'a')
  await later()
  const r = await bash($, 'a', { agentId: 'a1' })
  expect(r.deny).toMatch(/Wait for its result/)
  expect(r.deny).not.toMatch(/notified/)
  expect(ran).toEqual([])
})

const failures: Record<string, () => unknown> = {
  'it throws': () => {
    throw new Error('no daemon')
  },
  'it exits 1': () => ({ value: { exitCode: 1, stdout: '', stderr: '' } }),
  'it prints no JSON': () => ({ value: { exitCode: 0, stdout: 'oops', stderr: '' } }),
}
for (const [name, classify] of Object.entries(failures)) {
  test(`the command runs once, as it was, when ${name}`, async ($, on) => {
    const { ran } = engine(on, { classify })
    await $.session.start(START)
    await bash($, 'a "$(b)"')
    expect(ran).toEqual(['a "$(b)"'])
  })
}

const off: Record<string, Record<string, string>> = {
  'without the prefix': {},
  'in a sluice job': { ...PREFIX, SLUICE_JOB: '1' },
  'without background tasks': { ...PREFIX, CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' },
}
for (const [name, env] of Object.entries(off)) {
  test(`nothing is classified ${name}`, async ($, on) => {
    const { ran, calls } = engine(on, { env })
    await $.session.start(START)
    await bash($, 'a')
    expect(ran).toEqual(['a'])
    expect(calls('classify')).toEqual([])
  })
}
