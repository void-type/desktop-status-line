import { expect, mock, test } from 'claude-code/testing'

const HINT_LINE = {
  plugin: 'desktop-status-line',
  component: 'PromptHint',
  requestId: 'prompt-hint',
  props: { isDraft: false, isWorking: false, hint: '' },
} as const

const SNAPSHOT = { percent: 61, costUsd: 4.4 }

const PR = { branch: 'feature/x', number: 12, url: 'https://github.com/o/r/pull/12', state: 'OPEN', isDraft: false, checks: 'pass' }

const ROW = { type: 'claude', description: 'Run tests', activity: '', model: null, tokens: 0 }

const ROWS = [
  { ...ROW, id: 'a3', status: 'running' },
  { ...ROW, id: 'a2', status: 'completed' },
  { ...ROW, id: 'a1', status: 'completed' },
]

/** Answers `state.get` from a fixed map; a key it lacks reads as never set. */
function stateOf(values: Record<string, unknown>) {
  return (_: unknown, e: { key: string }) =>
    e.key in values ? { value: { value: values[e.key], version: 1 } } : { value: { value: undefined, version: 0 } }
}

/** A `state.get`/`state.set` pair over one map, so the plugin reads back what it wrote. */
function memoryState(on: any, store: Map<string, unknown>) {
  on('state.get', (_: unknown, e: { key: string }) => ({
    value: store.has(e.key) ? { value: store.get(e.key), version: 1 } : { value: undefined, version: 0 },
  }))
  on('state.set', (_: unknown, e: { key: string; value: unknown }) => {
    store.set(e.key, e.value)

    return { value: { isSet: true, version: 1 } }
  })
}

/** Everything on the line, in order. */
async function lineOf(ui: any): Promise<string | undefined> {
  return (await ui.find({ type: 'Box' }))?.text
}

test('every part is drawn in order, with 2-decimal dollars', async ($, on) => {
  on('state.get', stateOf({ snapshot: SNAPSHOT, lastTurnUsd: 0.384, agentRows: ROWS, title: 'My session', prs: [PR] }))

  const ui = await $.ui.mount({ ...HINT_LINE, surface: 'desktop' })

  expect(await lineOf(ui)).toBe('My session🤖 3 ▶1|⇄ #12✓|61%|$4.40|$0.38')
  expect((await ui.find({ type: 'Link' }))?.props.href).toBe(PR.url)
  await ui.unmount()
})

test('parts with nothing to show are left out', async ($, on) => {
  on('state.get', stateOf({ snapshot: SNAPSHOT, lastTurnUsd: null, agentRows: [] }))

  const ui = await $.ui.mount({ ...HINT_LINE, surface: 'desktop' })

  expect(await lineOf(ui)).toBe('61%|$4.40')
  await ui.unmount()
})

const THRESHOLDS: [number, string | undefined][] = [
  [0, undefined],
  [49, undefined],
  [50, 'warning'],
  [74, 'warning'],
  [75, 'error'],
  [100, 'error'],
]

for (const [percent, color] of THRESHOLDS) {
  test(`context ${percent}% is drawn ${color ?? 'in the default color'}`, async ($, on) => {
    on('state.get', stateOf({ snapshot: { ...SNAPSHOT, percent } }))

    const ui = await $.ui.mount({ ...HINT_LINE, surface: 'desktop' })
    const leaf = (await ui.findAll({ type: 'Text' })).find(t => t.text === `${percent}%`)

    expect(leaf).toBeDefined()
    expect(leaf?.props.color).toBe(color)
    await ui.unmount()
  })
}

test('agents: resumes counted once, listed-only agents counted, kept and ended after the list drops them', async ($, on) => {
  const store = new Map<string, unknown>()
  let listed: { id: string; status: string }[] = []
  let nextResult: { model: string; agentId?: string } | { deny: string } = { model: 'm', agentId: 'a1' }
  const rows = () =>
    Object.fromEntries((store.get('agentRows') as { id: string; status: string }[]).map(r => [r.id, r.status]))

  memoryState(on, store)
  on('agent.list', () => ({ value: listed }))
  on('agent.spawn', () => nextResult)

  listed = [{ id: 'a1', status: 'running' }]
  await $.agent.spawn({ prompt: 'one' })
  expect(rows()).toEqual({ a1: 'running' })

  // The list drops a1 while an idle teammate appears, then drops that too.
  nextResult = { model: 'm', agentId: 'a2' }
  listed = [{ id: 'a2', status: 'running' }, { id: 'mate', status: 'idle' }]
  await $.agent.spawn({ prompt: 'two' })
  expect(rows()).toEqual({ a1: 'completed', a2: 'running', mate: 'idle' })

  nextResult = { model: 'm', agentId: 'a1' }
  listed = [{ id: 'a1', status: 'running' }]
  await $.agent.spawn({ prompt: 'resume a1' })
  expect(rows()).toEqual({ a1: 'running', a2: 'completed', mate: 'completed' })

  // A refused spawn adds nothing.
  nextResult = { deny: 'refused' }
  await $.agent.spawn({ prompt: 'refused' })
  expect(Object.keys(rows()).length).toBe(3)
})

test('the session name leads the line and a click copies it', async ($, on) => {
  const copied: string[] = []

  on('state.get', stateOf({ snapshot: SNAPSHOT, lastTurnUsd: null, title: 'Status line mod' }))
  on('ui.copy', (_: unknown, e: { text: string }) => {
    copied.push(e.text)

    return { value: { isCopied: true } }
  })
  on('ui.toast', () => ({ value: undefined }))

  const ui = await $.ui.mount({ ...HINT_LINE, surface: 'desktop' })
  expect(await lineOf(ui)).toContain('Status line mod')

  await ui.press({ key: 'copy-title' })
  expect(copied).toEqual(['Status line mod'])
  await ui.unmount()
})

const JSONL = [
  '{"type":"user","message":"hi"}',
  '{"type":"ai-title","aiTitle":"Auto name","sessionId":"s1"}',
  '{"type":"custom-title","customTitle":"Old name","sessionId":"s1"}',
  '{"type":"custom-title","customTitle":"Renamed session","sessionId":"s1"}',
  '{"type":"assistant","message":"ok"}',
].join('\n')

test('a turn reads the newest custom title from the end of a large transcript', async ($, on) => {
  const store = new Map<string, unknown>()
  const reads: { offset?: number; length?: number }[] = []

  memoryState(on, store)
  on('session.id', () => ({ value: 's1' }))
  on('session.info', () => ({ value: { transcriptPath: '/t/s1.jsonl' } }))
  on('session.usage', () => ({ value: { context: { window: 1_000_000 }, rateLimits: [] } }))
  on('fs.stat', () => ({ value: { kind: 'file', size: 7_000_000, mtimeMs: 0, isLink: false } }))
  on('fs.read', (_: unknown, e: any) => {
    reads.push(e)

    return { value: JSONL }
  })
  on('turn.start', () => ({ turnId: 't1' }))

  await $.turn.start({ turnId: 't1' } as never)

  expect(store.get('title')).toBe('Renamed session')
  expect(JSON.stringify(reads)).toContain(String(7_000_000 - 512 * 1024))
})

test('a new session id drops what the old session left', async ($, on) => {
  const store = new Map<string, unknown>([
    ['sessionId', 'old'],
    ['title', 'Old name'],
    ['agentRows', ROWS],
    ['lastTurnUsd', 1],
    ['prs', [PR]],
  ])

  memoryState(on, store)
  on('session.id', () => ({ value: 'new' }))
  on('session.info', () => ({ value: { transcriptPath: '' } }))
  on('session.usage', () => ({ value: { context: { window: 1_000_000 }, rateLimits: [] } }))
  on('turn.start', () => ({ turnId: 't1' }))

  await $.turn.start({ turnId: 't1' } as never)

  expect([store.get('title'), store.get('agentRows'), store.get('lastTurnUsd'), store.get('prs')]).toEqual([null, [], null, []])
})

const STATES: [string, object, string, string | null][] = [
  ['ready', {}, 'success', '✓'],
  ['draft', { isDraft: true, checks: 'pending' }, 'inactive', '…'],
  ['failing', { checks: 'fail' }, 'success', '✗'],
  ['merged', { state: 'MERGED' }, 'merged', null],
  ['closed', { state: 'CLOSED' }, 'error', null],
]

for (const [name, change, color, mark] of STATES) {
  test(`a ${name} pull request is drawn ${color}${mark ? ` with ${mark}` : ''}`, async ($, on) => {
    on('state.get', stateOf({ snapshot: SNAPSHOT, prs: [{ ...PR, ...change }] }))

    const ui = await $.ui.mount({ ...HINT_LINE, surface: 'desktop' })
    const label = (await ui.findAll({ type: 'Text' })).find(t => t.text === '⇄ #12' && t.props.color)

    expect(label?.props.color).toBe(color)
    expect(await lineOf(ui)).toBe(`⇄ #12${mark ?? ''}|61%|$4.40`)
    await ui.unmount()
  })
}

test('each pull request gets its own link', async ($, on) => {
  const prs = [
    { ...PR, number: 14, url: 'https://github.com/o/r/pull/14', isDraft: true, checks: 'none' },
    { ...PR, number: 12, state: 'MERGED' },
  ]
  on('state.get', stateOf({ snapshot: SNAPSHOT, prs }))

  const ui = await $.ui.mount({ ...HINT_LINE, surface: 'desktop' })
  const links = await ui.findAll({ type: 'Link' })

  expect(links.map((link: any) => link.props.href)).toEqual([prs[0].url, PR.url])
  expect(await lineOf(ui)).toBe('⇄ #14⇄ #12|61%|$4.40')
  await ui.unmount()
})

/** A turn that ends on branch `main`, `gh` answering `gh`; resolves the stored PR once the lookup ran. */
async function lookUp($: any, on: any, gh: { exitCode: number; stdout: string; stderr: string }, before?: object) {
  const store = new Map<string, unknown>(before ? [['prs', [before]]] : [])
  const clock = mock.clock(on)

  memoryState(on, store)
  on('session.id', () => ({ value: 's1' }))
  on('session.info', () => ({ value: { transcriptPath: '' } }))
  on('session.surfaces', () => ({ value: ['desktop'] }))
  on('session.usage', () => ({ value: { context: { window: 1_000_000 }, rateLimits: [] } }))
  on('agent.list', () => ({ value: [] }))
  on('turn.complete', () => ({ text: 'done' }))
  on('process.run', (_: unknown, e: unknown) => ({
    value: JSON.stringify(e).includes('"gh"') ? gh : { exitCode: 0, stdout: 'main\n', stderr: '' },
  }))

  await $.turn.complete({ turnId: 't1', reason: 'answer', answer: 'done' } as never)
  await clock.advance(1)

  return store.get('prs') as { number: number; checks: string }[]
}

const ROLLUPS: [string, object[], string][] = [
  ['no checks', [], 'none'],
  ['all passed', [{ status: 'COMPLETED', conclusion: 'SUCCESS' }, { state: 'SUCCESS' }], 'pass'],
  ['one running', [{ status: 'IN_PROGRESS', conclusion: '' }], 'pending'],
  ['one failed', [{ status: 'IN_PROGRESS', conclusion: '' }, { state: 'FAILURE' }], 'fail'],
]

for (const [name, statusCheckRollup, checks] of ROLLUPS) {
  test(`a turn looks up the pull request: ${name}`, async ($, on) => {
    const view = { number: 7, url: PR.url, state: 'OPEN', isDraft: false, statusCheckRollup }
    const prs = await lookUp($, on, { exitCode: 0, stdout: JSON.stringify([view]), stderr: '' })

    expect(prs[0]?.checks).toBe(checks)
  })
}

test('a failed lookup keeps the same branch pull request', async ($, on) => {
  const prs = await lookUp($, on, { exitCode: 1, stdout: '', stderr: 'timeout' }, { ...PR, branch: 'main' })

  expect(prs.map(pr => pr.number)).toEqual([12])
})

test('a lookup lists every pull request, newest first', async ($, on) => {
  const listed = [7, 9, 8].map(number => ({ number, url: PR.url, state: 'MERGED', isDraft: false, statusCheckRollup: [] }))
  const prs = await lookUp($, on, { exitCode: 0, stdout: JSON.stringify(listed), stderr: '' })

  expect(prs.map(pr => pr.number)).toEqual([9, 8, 7])
})

test('a branch with no pull request clears it', async ($, on) => {
  const gh = { exitCode: 0, stdout: '[]', stderr: '' }

  expect(await lookUp($, on, gh, { ...PR, branch: 'main' })).toEqual([])
})

test('terminal leaves the hint line to the engine', async ($, on) => {
  on('state.get', () => ({ value: { value: SNAPSHOT, version: 1 } }))
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)

    return <Text>engine</Text>
  })

  const ui = await $.ui.mount({ ...HINT_LINE, surface: 'terminal' })

  expect((await ui.find({ type: 'Text', text: /engine/ }))?.text).toBe('engine')
  await ui.unmount()
})

test('a turn records what it cost, its start kept in state', async ($, on) => {
  const store = new Map<string, unknown>()
  let usd = 1.25

  memoryState(on, store)
  on('session.usage', () => ({ value: { context: { window: 1_000_000 }, rateLimits: [], cost: { usd } } }))
  mock.clock(on)
  on('session.id', () => ({ value: 's1' }))
  on('session.info', () => ({ value: { transcriptPath: '' } }))
  on('agent.list', () => ({ value: [] }))
  on('turn.start', () => ({ turnId: 't1' }))
  on('turn.complete', () => ({ text: 'done' }))

  await $.turn.start({ turnId: 't1' } as never)
  expect(store.get('turnStartUsd')).toBe(1.25)

  usd = 1.75
  await $.turn.complete({ turnId: 't1', reason: 'answer', answer: 'done' } as never)
  expect(store.get('lastTurnUsd')).toBe(0.5)
  expect(store.get('turnStartUsd')).toBe(null)
})

test('the agents panel lists each agent, ended ones included', async ($, on) => {
  const rows = [
    { id: 'a2', type: 'Explore', description: 'Find the config', activity: 'Reading files', status: 'running', model: 'm', tokens: 12_400 },
    { id: 'a1', type: 'claude', description: 'Run tests', activity: 'Run tests', status: 'completed', model: null, tokens: 0 },
  ]

  on('state.get', stateOf({ agentRows: rows }))
  const ui = await $.ui.mount({
    plugin: 'desktop-status-line',
    component: 'Pane',
    requestId: 'agents',
    surface: 'desktop',
    props: {},
  } as never)

  const drawn = (await ui.find({ type: 'Box' }))?.text ?? ''
  for (const part of ['Find the config', 'Explore | m | 12k tokens', 'Reading files', 'Run tests']) {
    expect(drawn).toContain(part)
  }

  await ui.unmount()
})
