import type { On } from 'claude-code'
import { describe, expect, mock, test } from 'claude-code/testing'

// Stands for the engine and for imgcat: what it was run with, and what it answers
const stage = (on: On, options: { env?: Record<string, string> } = {}) => {
  const runs: string[][] = []
  const lateLooks: string[] = []
  const toasts: string[] = []
  // What was written, by path: the session's log
  const files = new Map<string, string>()
  const removed: string[] = []
  const world = {
    // What imgcat answers whatever it is asked, when not undefined
    exitCode: undefined as number | undefined,
    stderr: '',
    isBundled: true,
    isInstalled: true,
    hasViewer: false,
    isTitleInFront: true,
    focus: 'focused' as 'focused' | 'blurred' | 'unknown' | undefined,
    // The logs in imgcat's folder, by name, and when each was written last
    logs: new Map<string, number>(),
    // An imgcat from before 7.4 does not know --if-focused, nor does it say that it split
    isNew: true,
    saysSplit: false,
    // What goes on while imgcat starts, and once it has split
    beforeSplit: undefined as (() => void) | undefined,
    afterSplit: undefined as (() => void) | undefined,
  }
  // By the file's name: its folder can be spelled another way
  const said = (path: string) => [...files].find(([file]) => file.endsWith(slashed(path).split('/').at(-1) ?? path))?.[1]
  const answer = (args: readonly string[]) => {
    if (world.exitCode !== undefined) return world.exitCode
    if (args.includes('--add')) return world.hasViewer ? 0 : 4
    if (args.includes('--close')) {
      if (!world.hasViewer) return 4
      world.hasViewer = false

      return 0
    }
    if (!args.includes('--pane')) return 0
    const look = args.indexOf('--if-focused')
    if (look >= 0 && !world.isNew) return 2
    if (look >= 0 && !world.hasViewer && said(`${args[look + 1]}`) !== 'focused') return 3
    if (!world.hasViewer && args.includes('--if-front') && !world.isTitleInFront) return 3
    world.hasViewer = true

    return 0
  }
  // The engine hands paths on with backslashes
  const slashed = (path: string) => path.replaceAll('\\', '/')
  const clock = mock.clock(on)
  mock.env(on, options.env ?? { WT_SESSION: 'pane-1', TEMP: 'T:' })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'abc' }))
  on('command.register', () => ({ value: { command: 'img' } }))
  on('tool.register', () => ({ value: { tool: 'mcp__imgcat__show_image' } }))
  on('fs.exists', () => ({ value: world.isBundled }))
  on('fs.list', (_, e) => {
    const entry = (name: string, kind: 'dir' | 'file') => ({ name, kind, size: 1, mtimeMs: 0, isLink: false })
    const path = `${e.path}`.replaceAll('\\', '/')
    if (path === 'T:/claude') return { value: [entry('other', 'dir'), entry('this', 'dir'), entry('log.txt', 'file')] }
    if (path === 'T:/claude/this/abc/images') return { value: [entry('16.png', 'file'), entry('6.png', 'file')] }
    if (path === 'T:/imgcat') {
      return { value: [...world.logs].map(([name, mtimeMs]) => ({ ...entry(name, 'file'), mtimeMs })) }
    }

    return { deny: 'no such directory' }
  })
  on('fs.read', (_, e) => {
    const text = files.get(slashed(e.path))

    return text === undefined ? { deny: 'no such file' } : { value: text }
  })
  on('fs.write', (_, e) => {
    files.set(slashed(e.path), e.text)

    return { value: undefined }
  })
  on('fs.remove', (_, e) => {
    removed.push(slashed(e.path))

    return { value: undefined }
  })
  on('ui.log', () => ({ value: undefined }))
  on('ui.toast', (_, e) => {
    toasts.push(e.text)

    return { value: undefined }
  })
  on('process.run', (_, e) => {
    if (!world.isBundled && !world.isInstalled) return { deny: 'no such program' }
    expect(e.argv[0] === 'imgcat').toBe(!world.isBundled)
    // Without the late look and its file, which the tests below ask for by itself
    const look = e.argv.indexOf('--if-focused')
    if (look >= 0) lateLooks.push(slashed(`${e.argv[look + 1]}`))
    runs.push(e.argv.slice(1).filter((_, i) => look < 0 || (i + 1 !== look && i + 1 !== look + 1)))
    const isPane = e.argv.includes('--pane')
    if (isPane) world.beforeSplit?.()
    const hadViewer = world.hasViewer
    const exitCode = answer(e.argv)
    const isSplit = isPane && exitCode === 0 && !hadViewer
    if (isSplit) world.afterSplit?.()

    return { value: { exitCode, stdout: isSplit && world.saysSplit ? 'split\n' : '', stderr: world.stderr, isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('tool.call', () => ({ result: {} }))
  on('state.get', () => ({ value: { value: world.focus, version: 1 } }))

  return { runs, lateLooks, toasts, files, removed, world, clock }
}

const START = { cwd: '/', surface: 'terminal', isInteractive: true } as const
const sendFiles = (...files: string[]) => ({ tool: 'SendUserFile', files, status: 'normal' }) as const
const img = (args: string) =>
  ({ command: 'img', args, origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 200 } }) as const

describe('images Claude sends', () => {
  test('open the viewer, in one go and without the other files', async ($, on) => {
    const { runs, clock } = stage(on)
    await $.session.start(START)
    await $.tool.call(sendFiles('a.png', 'notes.md', 'b.JPG'))
    await clock.settle()
    expect(runs).toEqual([['--pane', 'a.png', 'b.JPG']])
  })

  test('wait while the keyboard is elsewhere, and all open once it is here', async ($, on) => {
    const { runs, toasts, world, clock } = stage(on)
    await $.session.start(START)
    world.focus = 'blurred'
    await $.tool.call(sendFiles('a.png'))
    await clock.settle()
    await $.tool.call(sendFiles('b.png', 'a.png'))
    await clock.settle()
    expect(toasts.length).toBe(2)
    // One bell, for the first of them; and nothing is run again and again while they wait
    await clock.advance(60000)
    expect(runs).toEqual([['--add', 'a.png'], ['--ring'], ['--add', 'a.png', 'b.png']])

    // At the next look, and a moment later
    world.focus = 'focused'
    await clock.advance(6000)
    expect(runs.slice(3)).toEqual([['--pane', 'a.png', 'b.png']])
    await clock.advance(20000)
    expect(runs.length).toBe(4)

    // `/img` alone still knows them
    await $.command.run(img(''))
    expect(runs.at(-1)).toEqual(['--pane', 'b.png', 'a.png'])
  })

  test('do not look at titles when the focus is known', async ($, on) => {
    // A tab can carry the name of another session: the title then says this is not the one in front
    const { runs, world, clock } = stage(on)
    await $.session.start(START)
    world.isTitleInFront = false
    await $.tool.call(sendFiles('a.png'))
    await clock.settle()
    expect(runs).toEqual([['--pane', 'a.png']])

    // Nor the other way round: the right title does not open a split while the keyboard is elsewhere
    world.isTitleInFront = true
    world.hasViewer = false
    world.focus = 'blurred'
    await $.tool.call(sendFiles('b.png'))
    await clock.settle()
    expect(runs.slice(1)).toEqual([['--add', 'b.png'], ['--ring']])
  })

  test('waiting images open once the focus has stayed in this pane, not as it goes past', async ($, on) => {
    // A split that followed the focus at once opened in another session's tab (2026-12-19). The title of the tab in front
    // does not tell it either: a tab can show another title than its session's console has
    const { runs, world, clock } = stage(on)
    await $.session.start(START)
    world.focus = 'blurred'
    world.isTitleInFront = false
    await $.tool.call(sendFiles('a.png', 'b.png'))
    await clock.settle()

    // Past it: the look at 5 s finds the focus here, and gone a moment later
    world.focus = 'focused'
    await clock.advance(5400)
    world.focus = 'blurred'
    await clock.advance(600)
    expect(runs).toEqual([['--add', 'a.png', 'b.png'], ['--ring']])

    // Staying: the look at 10 s finds it, and still a moment later
    world.focus = 'focused'
    await clock.advance(4999)
    expect(runs.length).toBe(2)
    await clock.advance(1000)
    expect(runs.slice(2)).toEqual([['--pane', 'a.png', 'b.png']])
  })

  test('show in an open viewer at once, wherever the keyboard is', async ($, on) => {
    const { runs, toasts, world, clock } = stage(on)
    await $.session.start(START)
    world.hasViewer = true
    world.focus = 'blurred'
    await $.tool.call(sendFiles('a.png'))
    await clock.settle()
    expect(runs).toEqual([
      ['--add', 'a.png'],
      ['--pane', 'a.png'],
    ])
    expect(toasts).toEqual([])
  })

  test('go by the title where the focus is not known', async ($, on) => {
    const { runs, world, clock } = stage(on)
    await $.session.start(START)
    for (const focus of ['unknown', undefined] as const) {
      world.focus = focus
      world.hasViewer = false
      world.isTitleInFront = false
      await $.tool.call(sendFiles('a.png'))
      await clock.settle()
      await clock.advance(5000)
      world.isTitleInFront = true
      await clock.advance(5000)
      expect(runs.splice(0)).toEqual([
        ['--pane', '--if-front', 'a.png'],
        ['--ring'],
        ['--pane', '--if-front', 'a.png'],
        ['--pane', '--if-front', 'a.png'],
      ])
    }
  })

  test('do nothing in a session with no terminal', async ($, on) => {
    const { runs, clock } = stage(on)
    await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
    await $.tool.call(sendFiles('a.png'))
    await clock.settle()
    expect(runs).toEqual([])
  })
})

describe('a split goes where the keyboard is when it opens', () => {
  const FILE = 'T:/imgcat/claude-abc.focus'

  test('so imgcat looks once more right before it splits, and the images wait when the person has gone', async ($, on) => {
    // 2026-12-24: imgcat took 5.7 s to split on a busy machine, and the person was in another tab after .06 s
    const { runs, lateLooks, files, world, clock } = stage(on)
    await $.session.start(START)
    world.saysSplit = true
    world.beforeSplit = () => {
      expect(files.get(FILE)).toBe('focused')
      world.focus = 'blurred'
      // What the hook on the engine's focus writes; the kit has no way to raise that
      files.set(FILE, 'blurred')
    }
    await $.tool.call(sendFiles('a.png'))
    await clock.settle()
    expect(lateLooks).toEqual([FILE])
    expect(runs).toEqual([['--pane', 'a.png'], ['--ring']])

    // Back, and staying: the look at 5 s finds it, and still a moment later
    world.beforeSplit = undefined
    world.focus = 'focused'
    await clock.advance(5000)
    await clock.advance(1000)
    expect(files.get(FILE)).toBe('focused')
    expect(runs.slice(2)).toEqual([['--pane', 'a.png']])
    await clock.advance(20000)
    expect(runs.length).toBe(3)
  })

  test('and one that opened in another tab all the same is closed, and the images wait', async ($, on) => {
    const { runs, files, world, clock } = stage(on)
    await $.session.start(START)
    world.saysSplit = true
    world.afterSplit = () => {
      world.focus = 'blurred'
    }
    await $.tool.call(sendFiles('a.png'))
    await clock.settle()
    // It may still be the split itself that has the keyboard
    await clock.advance(3900)
    expect(runs).toEqual([['--pane', 'a.png']])
    await clock.advance(400)
    expect(runs.slice(1)).toEqual([['--close'], ['--ring']])
    expect(world.hasViewer).toBe(false)
    expect(files.get('T:/imgcat/claude-abc.log')).toMatch(/not beside this session/)

    world.afterSplit = undefined
    world.focus = 'focused'
    await clock.advance(20000)
    expect(runs.slice(3)).toEqual([['--pane', 'a.png']])
  })

  test('but one that took the keyboard and gave it back is beside this session', async ($, on) => {
    const { runs, world, clock } = stage(on)
    await $.session.start(START)
    world.saysSplit = true
    world.afterSplit = () => {
      world.focus = 'blurred'
    }
    await $.tool.call(sendFiles('a.png'))
    await clock.settle()
    await clock.advance(3100)
    world.focus = 'focused'
    await clock.advance(500)
    // Gone after that: the split stays
    world.focus = 'blurred'
    await clock.advance(20000)
    expect(runs).toEqual([['--pane', 'a.png']])
  })

  test('and so is one during which the keyboard never left', async ($, on) => {
    const { runs, world, clock } = stage(on)
    await $.session.start(START)
    world.saysSplit = true
    await $.tool.call(sendFiles('a.png'))
    await clock.advance(20000)
    expect(runs).toEqual([['--pane', 'a.png']])
  })

  test('a viewer that is only starting in the wrong tab is closed once it is there', async ($, on) => {
    const { runs, world, clock } = stage(on)
    await $.session.start(START)
    world.saysSplit = true
    world.afterSplit = () => {
      world.focus = 'blurred'
      world.hasViewer = false
    }
    await $.tool.call(sendFiles('a.png'))
    await clock.settle()
    await clock.advance(5000)
    world.hasViewer = true
    await clock.advance(1500)
    // Not there at 4 and 5 s
    expect(runs).toEqual([['--pane', 'a.png'], ['--close'], ['--close'], ['--close'], ['--ring']])
    expect(world.hasViewer).toBe(false)
  })

  test('an imgcat that does not know the late look is asked once', async ($, on) => {
    const { runs, lateLooks, world, clock } = stage(on)
    await $.session.start(START)
    world.isNew = false
    await $.tool.call(sendFiles('a.png'))
    await clock.settle()
    world.hasViewer = false
    await $.tool.call(sendFiles('b.png'))
    await clock.settle()
    expect(lateLooks.length).toBe(1)
    expect(runs).toEqual([
      ['--pane', 'a.png'],
      ['--pane', 'a.png'],
      ['--pane', 'b.png'],
    ])
  })
})

test('an image Claude reads only joins an open viewer', async ($, on) => {
  const { runs, toasts, clock } = stage(on)
  await $.session.start(START)
  await $.tool.call({ tool: 'Read', file_path: 'C:\\x\\a.png' })
  await $.tool.call({ tool: 'Read', file_path: 'C:\\x\\a.cs' })
  await clock.settle()
  expect(runs).toEqual([['--add', 'C:\\x\\a.png']])
  expect(toasts).toEqual([])
})

test('a background session has a viewer by its own id', async ($, on) => {
  const { runs, clock } = stage(on, { env: {} })
  await $.session.start(START)
  await $.tool.call(sendFiles('a.png'))
  await clock.settle()
  expect(runs).toEqual([['--channel', 'claude-abc', '--pane', 'a.png']])
})

test('/img takes quoted paths, and alone shows the last ones again', async ($, on) => {
  const { runs } = stage(on)
  await $.session.start(START)
  const run = (args: string) => $.command.run(img(args))
  expect((await run('')).text).toMatch(/No image yet/)
  await run('"C:\\my pictures\\a.png" b.png')
  await run('')
  expect(runs).toEqual([
    ['--pane', 'C:\\my pictures\\a.png', 'b.png'],
    ['--pane', 'C:\\my pictures\\a.png', 'b.png'],
  ])
})

test('a failure is told, with its reason', async ($, on) => {
  const { world } = stage(on)
  await $.session.start(START)
  world.exitCode = 1
  world.stderr = 'imgcat: no such file: x.png\n'
  const ran = await $.tool.run({ tool: 'mcp__imgcat__show_image', tool_use_id: 't1', paths: ['x.png'] })
  expect(ran.deny).toBe('no such file: x.png')
})

test('show_image waits too, says so, and opens by itself later', async ($, on) => {
  const { runs, world, clock } = stage(on)
  await $.session.start(START)
  world.focus = 'blurred'
  const ran = await $.tool.run({ tool: 'mcp__imgcat__show_image', tool_use_id: 't1', paths: ['a.png'] })
  expect(ran.result).toMatch(/when they come back/)
  world.focus = 'focused'
  await clock.advance(6000)
  expect(runs.map(args => args[0])).toEqual(['--add', '--ring', '--pane'])
})

test('show_image tells when only the title decided', async ($, on) => {
  const { world } = stage(on)
  await $.session.start(START)
  world.focus = 'unknown'
  world.isTitleInFront = false
  const ran = await $.tool.run({ tool: 'mcp__imgcat__show_image', tool_use_id: 't1', paths: ['a.png'] })
  expect(ran.result).toMatch(/does not report.*another title/)
})

test('an image pasted into the prompt is found by its label', async ($, on) => {
  const { runs } = stage(on)
  await $.session.start(START)
  expect(await $.command.run(img('[Image #6] [Image #16] c.png'))).toEqual({})
  expect(runs).toEqual([['--pane', 'T:/claude/this/abc/images/6.png', 'T:/claude/this/abc/images/16.png', 'c.png']])
  expect((await $.command.run(img('[Image #7]'))).text).toMatch(/behind \[Image #7\] was not found/)
  expect(runs.length).toBe(1)
})

test('the log says what was asked, the focus read and what imgcat answered', async ($, on) => {
  const { files, world, clock } = stage(on)
  await $.session.start(START)
  world.focus = 'blurred'
  await $.tool.call(sendFiles('a.png'))
  await clock.settle()
  const lines = (files.get('T:/imgcat/claude-abc.log') ?? '').trimEnd().split('\n').map(line => line.replace(/^\S+ /, ''))
  expect(lines).toEqual([
    'started: the mod unknown, the terminal pane pane-1',
    '1 to show for claude, the focus is blurred',
    'imgcat --add (1 files): 4',
    'imgcat --ring: 0',
  ])
})

test('logs not written for a week go', async ($, on) => {
  const { removed, world, clock } = stage(on)
  const now = clock.now()
  world.logs.set('claude-old.log', now - 8 * 24 * 3600 * 1000)
  world.logs.set('claude-old.focus', now - 8 * 24 * 3600 * 1000)
  world.logs.set('claude-new.log', now - 3600 * 1000)
  world.logs.set('other.log', now - 8 * 24 * 3600 * 1000)
  await $.session.start(START)
  await clock.settle()
  expect(removed).toEqual(['T:/imgcat/claude-old.log', 'T:/imgcat/claude-old.focus'])
})

test('without a viewer of its own the installed imgcat runs, and with none it says how to get it', async ($, on) => {
  const { runs, world } = stage(on)
  await $.session.start(START)
  world.isBundled = false
  expect(await $.command.run(img('a.png'))).toEqual({})
  expect(runs).toEqual([['--pane', 'a.png']])

  world.isInstalled = false
  expect((await $.command.run(img('a.png'))).text).toMatch(/dotnet tool install --global SharpAstro\.Imgcat/)
})
