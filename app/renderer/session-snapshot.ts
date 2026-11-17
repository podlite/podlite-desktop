import { Platform } from '../platform/types'

export type EditorSnapshot = {
  cursorOffset?: number
  scrollTop?: number
  foldedRanges?: ReadonlyArray<{ from: number; to: number }>
  isPreviewMode?: boolean
  isHalfPreviewMode?: boolean
}

// a snapshot goes this long after the last change, and never later than the longest after the first one not sent
export const QUIET_MS = 300
export const LONGEST_MS = 1000

type Timers = { set: (run: () => void, ms: number) => unknown; clear: (timer: unknown) => void; now: () => number }

const realTimers: Timers = {
  set: (run, ms) => setTimeout(run, ms),
  clear: timer => clearTimeout(timer as ReturnType<typeof setTimeout>),
  now: () => Date.now(),
}

// What the editor of the window shows, sent to the shell for the session. The document generation is taken when the
// change happens, not when it is sent, so a snapshot of one document never goes as another's; each send has a number
// that grows in the window. A save or a new document drops the snapshot waiting and sends the whole state anew once
// it is known how it went.
export const makeSnapshotSender = (shell: Pick<Platform, 'sessionState'>, timers: Timers = realTimers) => {
  let seq = 0
  let waiting: { state: EditorSnapshot; generation: number; first: number } | undefined
  let timer: unknown
  const send = () => {
    timer = undefined
    if (!waiting) return
    const { state, generation } = waiting
    waiting = undefined
    shell.sessionState({ generation, seq: ++seq, editorState: state })
  }
  const schedule = () => {
    if (timer !== undefined) timers.clear(timer)
    const wait = Math.max(0, Math.min(QUIET_MS, waiting!.first + LONGEST_MS - timers.now()))
    timer = timers.set(send, wait)
  }
  return {
    changed(state: EditorSnapshot, generation: number) {
      const first = waiting && waiting.generation === generation ? waiting.first : timers.now()
      waiting = { state, generation, first }
      schedule()
    },
    // a save or a new document is under way: what waits belongs to the document before it
    drop() {
      if (timer !== undefined) timers.clear(timer)
      timer = undefined
      waiting = undefined
    },
    // the save or the taking ended: the whole state goes now, with the generation it ended with
    resend(state: EditorSnapshot, generation: number) {
      this.drop()
      waiting = { state, generation, first: timers.now() }
      send()
    },
  }
}
