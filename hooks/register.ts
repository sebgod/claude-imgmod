import type { EngineInterface, Register } from 'claude-code'

// What imgcat decodes (SharpAstro.Codecs)
const IMAGE = /\.(png|jpe?g|gif|webp|bmp|tiff?|hei[cf]|jxl|jp2|jxr|exr|hdr|tga|p[bgpn]m)$/i

// imgcat's exit codes
const NOT_IN_FRONT = 3
const NO_VIEWER = 4
const WRONG_USAGE = 2

// A session's log keeps its last lines, and one not written for a week goes
const LOG_LINES = 400
const KEEP_LOGS = 7 * 24 * 3600 * 1000
// How long the focus stays in this pane before images that waited split it: a person going through the tabs passes it for
// less, and wt splits the pane they went on to
const SETTLE = 1000
// A split takes the keyboard for a moment and gives it back: .1 s, on a busy machine up to 3 s. Once it left this pane and is not back
// after BACK_WAIT, the person had gone, and the split is where they went. LATE_WAIT is how much later than that the terminal may tell it
const BACK_WAIT = 4000
const LATE_WAIT = 6000
const LOOK = 250
const CLOSE_TRIES = 5

// isByTitle: the focus was not known, so the title of the tab in front decided
type Outcome = { isShown: true } | { isShown: false; isWaiting: true; isByTitle: boolean } | { isShown: false; isWaiting: false; reason: string }

/** Who asks to show them: the person, by `/img` in this pane; Claude, by a call or a file it sent; or the wait, once the focus
 * comes back or the poll looks again. */
type Asker = 'person' | 'claude' | 'wait'

let isOn = false
let last: readonly string[] = []
// Images that had no split yet, because the keyboard was elsewhere: wt can only split the pane that has it
let waiting: readonly string[] = []
let poll: { cancel: () => void } | undefined
let queue: Promise<unknown> = Promise.resolve()
let logged: Promise<unknown> = Promise.resolve()
let told: Promise<unknown> = Promise.resolve()
// When the keyboard came to this pane and left it, the newest at the end
let moves: readonly { at: number; isHere: boolean }[] = []
// An imgcat from before 7.3 does not know the late look
let hasLateLook = true

const failed = (error: Error): Outcome => ({ isShown: false, isWaiting: false, reason: error.message })

// Beside imgcat's own lists of what each viewer shows
const logFolder = async ($: EngineInterface) =>
  `${(await $.env.get('LOCALAPPDATA')) ?? (await $.env.get('TEMP')) ?? '/tmp'}/imgcat`

/**
 * Adds a line to this session's log, `claude-<session id>.log`: what it was asked, the focus it read and what imgcat answered,
 * to tell afterwards why a split opened where it did or did not open. One line at a time, and never in the way of showing.
 */
const log = ($: EngineInterface, text: string) => {
  $.ui.log(`imgcat: ${text}`, { to: 'debug' })
  logged = logged
    .then(async () => {
      const file = `${await logFolder($)}/claude-${await $.session.id()}.log`
      const before = (await $.fs.read(file).catch(() => '')).split('\n').filter(line => line !== '')
      const line = `${new Date(await $.clock.now()).toISOString()} ${text}`
      await $.fs.write(file, `${[...before, line].slice(-LOG_LINES).join('\n')}\n`)
    })
    .catch(() => undefined)
}

const pruneLogs = async ($: EngineInterface) => {
  const folder = await logFolder($)
  const now = await $.clock.now()
  for (const entry of await $.fs.list(folder).catch(() => [])) {
    if (entry.kind !== 'file' || !/^claude-.+\.(log|focus)$/.test(entry.name) || now - entry.mtimeMs <= KEEP_LOGS) continue
    await $.fs.remove(`${folder}/${entry.name}`).catch(() => undefined)
  }
}

// One imgcat at a time, so that two images sent together do not open two splits
const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
  const done = queue.then(work, work)
  queue = done.catch(() => undefined)

  return done
}

const imgcat = async ($: EngineInterface, args: readonly string[]) => {
  const bundled = `${$.plugin.root}/viewer/imgcat.exe`
  const isBundled = await $.fs.exists(bundled)
  // In a terminal tab imgcat keys its viewer by the pane. A background session has no pane of its own
  const isInPane = (await $.env.get('WT_SESSION')) !== undefined
  const channel = isInPane ? [] : ['--channel', `claude-${await $.session.id()}`]

  const ran = await $.process.run([isBundled ? bundled : 'imgcat', ...channel, ...args]).catch((error: Error) => {
    log($, `imgcat ${args.filter(arg => arg.startsWith('--')).join(' ')} did not start: ${error.message}`)
    if (isBundled) throw error
    throw new Error(`imgcat did not start (${error.message}). To install it: dotnet tool install --global SharpAstro.Imgcat`)
  })
  const files = args.filter(arg => !arg.startsWith('--')).length
  const said = ran.stderr.trim()
  log($, `imgcat ${[...channel, ...args.filter(arg => arg.startsWith('--'))].join(' ')}${files > 0 ? ` (${files} files)` : ''}: ${ran.exitCode}${said === '' ? '' : `, ${said}`}`)

  return ran
}

/**
 * The file behind `[Image #6]`, which the prompt box makes of an image path or a picture pasted into it, so that a command
 * gets the label alone. Claude Code keeps a copy of each in the session's temporary folder; no call names that place, so it is
 * looked up by the session's id. Any other text is a path and stays as it is.
 */
const fileOf = async ($: EngineInterface, text: string): Promise<string> => {
  const number = /^\[Image #(\d+)\]$/.exec(text)?.[1]
  if (number === undefined) return text

  const root = `${(await $.env.get('CLAUDE_CODE_TMPDIR')) ?? (await $.env.get('TEMP')) ?? '/tmp'}/claude`
  const id = await $.session.id()
  for (const folder of await $.fs.list(root).catch(() => [])) {
    if (folder.kind !== 'dir') continue
    const images = `${root}/${folder.name}/${id}/images`
    const copy = (await $.fs.list(images).catch(() => [])).find(image => image.name.startsWith(`${number}.`))
    if (copy !== undefined) return `${images}/${copy.name}`
  }

  throw new Error(`the file behind ${text} was not found; type its path, or put it in quotes`)
}

const stopPolling = () => {
  poll?.cancel()
  poll = undefined
}

/** Whether this pane has the keyboard, as the terminal reports it to Claude Code; `unknown` where it does not. */
const focusOf = async ($: EngineInterface) => (await $.state.get({ plugin: 'engine', key: 'focus' })).value ?? 'unknown'

/** Notes that the keyboard came to this pane or left it. By the engine's word on each change, and by a look, should one be missed. */
const note = async ($: EngineInterface, focus: string) => {
  const isHere = focus === 'focused'
  if ((!isHere && focus !== 'blurred') || moves.at(-1)?.isHere === isHere) return
  moves = [...moves, { at: await $.clock.now(), isHere }].slice(-20)
}

/**
 * Writes where the keyboard is into this session's file, `claude-<session id>.focus`, which imgcat reads right before it splits: it
 * takes seconds to start on a busy machine, and the person may be in another tab by then. What is written is what holds then, not when it
 * was asked for, so the last one written is always true.
 */
const tellFocus = ($: EngineInterface): Promise<string> => {
  const writing = told.then(async () => {
    const file = `${await logFolder($)}/claude-${await $.session.id()}.focus`
    await $.fs.write(file, `${await focusOf($)}`)

    return file
  })
  told = writing.catch(() => undefined)

  return writing
}

/**
 * Whether a split made since a time is beside this session: it took the keyboard from this pane and gave it back. Where the keyboard
 * left and stays away, the person had gone on before the split, and wt split the pane they went to. Where it never left, the split
 * can only be here.
 */
const isBesideUs = async ($: EngineInterface, since: number): Promise<boolean> => {
  const opened = await $.clock.now()
  for (;;) {
    await note($, await focusOf($))
    const now = await $.clock.now()
    const seen = moves.filter(move => move.at >= since)
    const left = seen.findIndex(move => !move.isHere)
    if (left >= 0 && seen.slice(left).some(move => move.isHere)) return true
    if (left >= 0 && now - (seen[left]?.at ?? now) >= BACK_WAIT) return false
    if (left < 0 && now - opened >= LATE_WAIT) return true
    await $.clock.sleep(LOOK)
  }
}

/** Closes this session's viewer; one that is only starting is not there yet, so more than once. */
const closeViewer = async ($: EngineInterface) => {
  for (let i = 0; i < CLOSE_TRIES; i++) {
    if ((await imgcat($, ['--close'])).exitCode !== NO_VIEWER) return
    await $.clock.sleep(SETTLE)
  }
}

/** Opens the split, or hands the images to the viewer that is open. */
const openPane = async ($: EngineInterface, files: readonly string[], focus: string) => {
  // Without a word on the focus imgcat compares the titles of this pane and of the tab in front, which can be wrong: a tab
  // can show another title than its session's console has
  if (focus === 'unknown') return imgcat($, ['--pane', '--if-front', ...files])

  const file = hasLateLook && (await focusOf($)) !== 'unknown' ? await tellFocus($).catch(() => undefined) : undefined
  if (file === undefined) return imgcat($, ['--pane', ...files])
  const ran = await imgcat($, ['--pane', '--if-focused', file, ...files])
  if (ran.exitCode !== WRONG_USAGE) return ran
  hasLateLook = false

  return imgcat($, ['--pane', ...files])
}

/**
 * Shows images in this session's viewer. A viewer that is open takes them at any time. A new one is a split, and wt splits the
 * pane that has the keyboard, so it opens while that is this one; else the images wait for it. One that opened elsewhere all the same
 * is closed again, and they wait too.
 */
const show = ($: EngineInterface, files: readonly string[], by: Asker): Promise<Outcome> =>
  inTurn(async () => {
    if (files.length > 0) last = files
    const wanted = [...waiting, ...files.filter(file => !waiting.includes(file))]
    if (wanted.length === 0) return { isShown: true }

    const since = await $.clock.now()
    const focus = by === 'person' ? 'focused' : await focusOf($)
    log($, `${wanted.length} to show for ${by}, the focus is ${focus}`)
    // --add only serves an open viewer, so it tells whether there is one; --pane then turns that viewer to these images
    let ran = focus === 'blurred' ? await imgcat($, ['--add', ...wanted]) : undefined
    if (ran === undefined || ran.exitCode === 0) ran = await openPane($, wanted, focus)
    let isElsewhere = false
    if (/^split\b/m.test(ran.stdout) && (await focusOf($)) !== 'unknown' && !(await isBesideUs($, since))) {
      log($, 'the split is not beside this session: the keyboard had gone before it opened. Closing it')
      await closeViewer($)
      isElsewhere = true
    }
    if (isElsewhere || ran.exitCode === NOT_IN_FRONT || ran.exitCode === NO_VIEWER) {
      // A toast is drawn in this pane, which may not be the one being looked at; a bell marks the tab. Once, not at every look
      if (waiting.length === 0) await imgcat($, ['--ring']).catch(() => undefined)
      waiting = wanted
      // The focus tells it (below). This is for a terminal that does not report it
      poll ??= $.clock.every(5000, () => showWaiting($))

      return { isShown: false, isWaiting: true, isByTitle: focus === 'unknown' }
    }
    waiting = []
    stopPolling()

    return ran.exitCode === 0
      ? { isShown: true }
      : { isShown: false, isWaiting: false, reason: ran.stderr.trim().replace(/^imgcat: /, '') || `imgcat ended with ${ran.exitCode}` }
  })

/**
 * Shows the images that waited, once the person is here: the focus is in this pane, and still is a moment later. A split that
 * followed the focus at once opened in another session's tab (2026-12-19), most likely as the person went past this one.
 */
const showWaiting = async ($: EngineInterface) => {
  if (waiting.length === 0) return
  const focus = await focusOf($)
  if (focus === 'blurred') return
  if (focus === 'focused') {
    await $.clock.sleep(SETTLE)
    if (waiting.length === 0 || (await focusOf($)) !== 'focused') return
  }

  await show($, [], 'wait')
}

/** As show, from a hook that must not wait for it or fail with it. */
const showLater = ($: EngineInterface, files: readonly string[]) => {
  $.clock.after(0, async () => {
    const shown = await show($, files, 'claude').catch(failed)
    if (shown.isShown) return
    if (!shown.isWaiting) {
      log($, shown.reason)

      return
    }
    $.ui.toast(`${files.length === 1 ? 'An image opens' : `${files.length} images open`} here when you are back in this pane`)
  })
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    isOn = e.surface === 'terminal' && e.isInteractive
    if (!isOn) return started

    const pane = (await $.env.get('WT_SESSION')) ?? 'none'
    const version = await $.fs
      .read(`${$.plugin.root}/.claude-plugin/plugin.json`)
      .then(text => `${(JSON.parse(text) as { version?: unknown }).version}`)
      .catch(() => 'unknown')
    log($, `started: the mod ${version}, the terminal pane ${pane}`)
    $.clock.after(0, () => pruneLogs($))

    await $.command.register({
      name: 'img',
      description: 'Show images in a split beside this session; `/img` alone opens the last ones again',
      argumentHint: '[path ...]',
    })
    await $.tool.register({
      name: 'show_image',
      description:
        'Show image files to the user in a viewer beside this terminal session, as real pixels, with zoom and flipping ' +
        'between them. Use it when the user asks to see, show, open, view or compare images. Images of the same size keep ' +
        'zoom and place while flipping, so pass versions to compare in one call. It does not read them into your context: ' +
        'you will not see them; use Read when you need to look yourself. Files sent with SendUserFile show there already.',
      inputSchema: {
        type: 'object',
        properties: {
          paths: {
            type: 'array',
            items: { type: 'string' },
            minItems: 1,
            description: 'The image files, absolute or relative to the working directory, in the order to flip through',
          },
        },
        required: ['paths'],
        additionalProperties: false,
      },
      isDeferred: false,
    })

    return started
  })

  on('tool.run', { tool: 'mcp__imgcat__show_image' }, async ($, e) => {
    const paths = Array.isArray(e.paths) ? e.paths.filter((path): path is string => typeof path === 'string') : []
    if (paths.length === 0) return { deny: 'paths is a list of at least one image file' }

    const shown = await Promise.all(paths.map(path => fileOf($, path)))
      .then(files => show($, files, 'claude'))
      .catch(failed)
    if (shown.isShown) {
      return { result: `The viewer beside this session shows ${paths.join(', ')} to the user now. You have not seen what is in it.` }
    }

    if (!shown.isWaiting) return { deny: shown.reason }

    const why = shown.isByTitle
      ? 'The terminal does not report whether this pane has the keyboard, and the tab in front has another title than this one'
      : 'The user is not in this pane right now'

    return { result: `${why}, so the viewer opens with ${paths.join(', ')} when they come back to it. Typing /img opens it at once.` }
  })

  on('command.run', { command: 'img' }, async ($, e) => {
    // Paths with spaces are quoted; a backslash is a separator here, not an escape
    const typed = [...e.args.matchAll(/"([^"]+)"|'([^']+)'|(\[Image #\d+\]|\S+)/g)].map(match => match[1] ?? match[2] ?? match[3] ?? '')
    if (typed.length === 0 && last.length === 0) return { text: 'No image yet: /img <path> [path ...]' }

    const shown = await Promise.all(typed.length > 0 ? typed.map(text => fileOf($, text)) : last)
      .then(files => show($, files, 'person'))
      .catch(failed)
    if (shown.isShown) return {}

    return { text: shown.isWaiting ? 'The viewer opens when you are back in this pane.' : shown.reason }
  })

  // What Claude sends the person is meant to be looked at: it opens the viewer
  on('tool.call', { tool: 'SendUserFile' }, async ($, e, next) => {
    const sent = await next(e)
    const images = isOn && sent.deny === undefined && sent.isError !== true ? e.files.filter(file => IMAGE.test(file)) : []
    if (images.length > 0) showLater($, images)

    return sent
  }).catch(($, e, next) => next(e))

  // What Claude reads for itself only joins a viewer that is open, behind the image that is being looked at
  on('tool.call', { tool: 'Read' }, async ($, e, next) => {
    const ran = await next(e)
    if (isOn && e.agentId === undefined && ran.deny === undefined && ran.isError !== true && IMAGE.test(e.file_path)) {
      $.clock.after(0, () => inTurn(() => imgcat($, ['--add', e.file_path])).then(() => undefined, () => undefined))
    }

    return ran
  }).catch(($, e, next) => next(e))

  on('state.set', { plugin: 'engine', key: 'focus' }, async ($, e, next) => {
    const set = await next(e)
    if (isOn) {
      await note($, `${e.value}`)
      tellFocus($).catch(() => undefined)
      log($, `the focus is ${e.value} now`)
    }
    if (e.value === 'focused' && waiting.length > 0) $.clock.after(0, () => showWaiting($))

    return set
  })
}
