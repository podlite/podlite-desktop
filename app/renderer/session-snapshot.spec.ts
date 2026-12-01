import { LONGEST_MS, makeSnapshotSender, QUIET_MS } from './session-snapshot'

// timers the test moves by hand: nothing here waits for the clock
const handTimers = () => {
  let now = 0
  let queue: Array<{ at: number; run: () => void; id: number }> = []
  let ids = 0
  return {
    set: (run: () => void, ms: number) => {
      const id = ++ids
      queue.push({ at: now + ms, run, id })
      return id
    },
    clear: (id: unknown) => {
      queue = queue.filter(t => t.id !== id)
    },
    now: () => now,
    advance(ms: number) {
      const end = now + ms
      for (;;) {
        const next = queue.filter(t => t.at <= end).sort((a, b) => a.at - b.at)[0]
        if (!next) break
        queue = queue.filter(t => t !== next)
        now = next.at
        next.run()
      }
      now = end
    },
  }
}

const shell = () => ({ sessionState: vi.fn() })

describe('the editor snapshot sent for the session', () => {
  it('goes after a quiet spell, with a number that grows', () => {
    const s = shell()
    const t = handTimers()
    const sender = makeSnapshotSender(s, t)
    sender.changed({ cursorOffset: 1 }, 1)
    t.advance(QUIET_MS - 1)
    expect(s.sessionState).not.toHaveBeenCalled()
    t.advance(1)
    sender.changed({ cursorOffset: 2 }, 1)
    t.advance(QUIET_MS)
    expect(s.sessionState.mock.calls.map(c => c[0])).toEqual([
      { generation: 1, seq: 1, editorState: { cursorOffset: 1 } },
      { generation: 1, seq: 2, editorState: { cursorOffset: 2 } },
    ])
  })

  it('a steady stream of changes still goes at least once in the longest wait', () => {
    const s = shell()
    const t = handTimers()
    const sender = makeSnapshotSender(s, t)
    for (let ms = 0; ms < LONGEST_MS; ms += 100) {
      sender.changed({ scrollTop: ms }, 1)
      t.advance(100)
    }
    expect(s.sessionState).toHaveBeenCalledTimes(1)
  })

  it('keeps the generation of the moment of the change, not of the send', () => {
    const s = shell()
    const t = handTimers()
    const sender = makeSnapshotSender(s, t)
    sender.changed({ cursorOffset: 5 }, 1)
    // the window takes another document before the snapshot goes: it is dropped, not sent as the new one's
    sender.drop()
    t.advance(LONGEST_MS)
    expect(s.sessionState).not.toHaveBeenCalled()
  })

  it('sends the whole state anew when a save or a taking ends, with the generation it ended with', () => {
    const s = shell()
    const t = handTimers()
    const sender = makeSnapshotSender(s, t)
    sender.changed({ cursorOffset: 3 }, 1)
    sender.drop()
    sender.resend({ cursorOffset: 3, isPreviewMode: false }, 2)
    expect(s.sessionState.mock.calls.map(c => c[0])).toEqual([
      { generation: 2, seq: 1, editorState: { cursorOffset: 3, isPreviewMode: false } },
    ])
    t.advance(LONGEST_MS)
    expect(s.sessionState).toHaveBeenCalledTimes(1)
  })
})
