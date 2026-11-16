// Formulas (MathJax), diagrams (mermaid), highlighted code (shiki) and pictures are drawn after
// React has rendered the document. The export waits for the drawn state, read from the DOM;
// the limit only ends a wait that would never end.

export interface WaitOptions {
  // pictures whose address is still being resolved: they are not in the DOM yet
  pending?: () => number
  limitMs?: number
  stepMs?: number
  sleep?: (ms: number) => Promise<void>
}

const realSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

// what is still not drawn, by kind ([] when everything is drawn)
export function notDrawn(root: HTMLElement, pending: () => number = () => 0): string[] {
  const left: string[] = []
  const count = (kind: string, n: number) => {
    if (n > 0) left.push(`${kind} ${n}`)
  }
  // a block formula is a .formula holding the drawn .formula; a formula in text is a .f-code
  const formulas = Array.from(root.querySelectorAll('.formula, .f-code')).filter(e => !e.querySelector('.formula'))
  count('formula', formulas.filter(e => e.childElementCount === 0).length)
  // an error message is a final state too
  count(
    'diagram',
    Array.from(root.querySelectorAll('.mermaid')).filter(e => !e.querySelector('svg') && !e.classList.contains('error'))
      .length,
  )
  // a code block waiting for its highlighting is the only pre > code; output and input are
  // pre > samp and pre > kbd, and the drawn highlighting holds its own pre.shiki > code
  count(
    'code',
    Array.from(root.querySelectorAll('pre > code')).filter(
      c => !(c.parentElement as HTMLElement).classList.contains('shiki') && !c.closest('code.shiki'),
    ).length,
  )
  count('picture resolving', pending())
  // a broken picture is complete as well: waiting for it would not bring it
  count('image', Array.from(root.querySelectorAll('img')).filter(i => !(i as HTMLImageElement).complete).length)
  return left
}

// resolves to what was still not drawn when the wait ended
export async function waitDrawn(root: HTMLElement, options: WaitOptions = {}): Promise<string[]> {
  const { pending, limitMs = 10000, stepMs = 50, sleep = realSleep } = options
  let left = notDrawn(root, pending)
  for (let waited = 0; left.length > 0 && waited < limitMs; ) {
    const step = Math.min(stepMs, limitMs - waited)
    await sleep(step)
    waited += step
    left = notDrawn(root, pending)
  }
  return left
}
