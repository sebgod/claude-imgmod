import type { EngineInterface, Register } from 'claude-code'

// What imgcat decodes (SharpAstro.Codecs)
const IMAGE = /\.(png|jpe?g|gif|webp|bmp|tiff?|hei[cf]|jxl|jp2|jxr|exr|hdr|tga|p[bgpn]m)$/i

// imgcat's exit codes
const NOT_IN_FRONT = 3
const NO_VIEWER = 4

// isByTitle: the focus was not known, so the title of the tab in front decided
type Outcome = { isShown: true } | { isShown: false; isWaiting: true; isByTitle: boolean } | { isShown: false; isWaiting: false; reason: string }

let isOn = false
let last: readonly string[] = []
// Images that had no split yet, because the keyboard was elsewhere: wt can only split the pane that has it
let waiting: readonly string[] = []
let poll: { cancel: () => void } | undefined
let queue: Promise<unknown> = Promise.resolve()

const failed = (error: Error): Outcome => ({ isShown: false, isWaiting: false, reason: error.message })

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

  return $.process.run([isBundled ? bundled : 'imgcat', ...channel, ...args]).catch((error: Error) => {
    if (isBundled) throw error
    throw new Error(`imgcat did not start (${error.message}). To install it: dotnet tool install --global SharpAstro.Imgcat`)
  })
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

/**
 * Shows images in this session's viewer. A viewer that is open takes them at any time. A new one is a split, and wt splits the
 * pane that has the keyboard, so it opens while that is this one; else the images wait for it. `isHere` is for what the person
 * typed in this pane.
 */
const show = ($: EngineInterface, files: readonly string[], isHere = false): Promise<Outcome> =>
  inTurn(async () => {
    if (files.length > 0) last = files
    const wanted = [...waiting, ...files.filter(file => !waiting.includes(file))]
    if (wanted.length === 0) return { isShown: true }

    const focus = isHere ? 'focused' : await focusOf($)
    $.ui.log(`imgcat: ${wanted.length} to show, the focus is ${focus}${isHere ? ' (asked for here)' : ''}`, { to: 'debug' })
    // --add only serves an open viewer, so it tells whether there is one; --pane then turns that viewer to these images
    let ran = focus === 'blurred' ? await imgcat($, ['--add', ...wanted]) : undefined
    if (ran === undefined || ran.exitCode === 0) {
      // Without a word on the focus imgcat compares the titles of this pane and of the tab in front, which can be wrong
      ran = await imgcat($, ['--pane', ...(focus === 'unknown' ? ['--if-front'] : []), ...wanted])
    }
    if (ran.exitCode === NOT_IN_FRONT || ran.exitCode === NO_VIEWER) {
      // A toast is drawn in this pane, which may not be the one being looked at; a bell marks the tab. Once, not at every look
      if (waiting.length === 0) await imgcat($, ['--ring']).catch(() => undefined)
      waiting = wanted
      // The focus tells it at once (below). This is for a terminal that does not report it
      poll ??= $.clock.every(5000, () => showWaiting($))

      return { isShown: false, isWaiting: true, isByTitle: focus === 'unknown' }
    }
    waiting = []
    stopPolling()

    return ran.exitCode === 0
      ? { isShown: true }
      : { isShown: false, isWaiting: false, reason: ran.stderr.trim().replace(/^imgcat: /, '') || `imgcat ended with ${ran.exitCode}` }
  })

const showWaiting = async ($: EngineInterface) => {
  if (waiting.length > 0 && (await focusOf($)) !== 'blurred') await show($, [])
}

/** As show, from a hook that must not wait for it or fail with it. */
const showLater = ($: EngineInterface, files: readonly string[]) => {
  $.clock.after(0, async () => {
    const shown = await show($, files).catch(failed)
    if (shown.isShown) return
    if (!shown.isWaiting) {
      $.ui.log(`imgcat: ${shown.reason}`, { to: 'debug' })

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
      .then(files => show($, files))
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
      .then(files => show($, files, true))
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
    if (e.value === 'focused' && waiting.length > 0) $.clock.after(0, () => showWaiting($))

    return set
  })
}
