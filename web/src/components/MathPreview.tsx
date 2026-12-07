import { useEffect, useRef } from 'react'
import { typeset } from '../hooks/useMathJax'
import { toRichParts } from '../lib/mathText'

/** Writes `text` into `el` as text nodes, <strong>, bullets and math spans; returns the math spans. */
function render(el: HTMLElement, text: string, latex: boolean): HTMLElement[] {
  el.replaceChildren()
  const spans: HTMLElement[] = []
  let afterDisplay = false
  for (const part of toRichParts(text)) {
    // A display formula is already its own block: drop the one line break typed right after it.
    if (afterDisplay && part.kind === 'text' && part.text.startsWith('\n')) {
      afterDisplay = false
      const rest = part.text.slice(1)
      if (rest) el.append(document.createTextNode(rest))
      continue
    }
    afterDisplay = part.kind === 'math' && latex && /^(\$\$|\\\[)/.test(part.text)
    if (part.kind === 'bullet') {
      const b = document.createElement('span')
      b.className = 'mp-bullet'
      b.textContent = '•'
      el.append(b)
    } else if (part.kind === 'strong') {
      const s = document.createElement('strong')
      s.textContent = part.text
      el.append(s)
    } else if (part.kind === 'math' && latex) {
      const m = document.createElement('span')
      m.className = 'mp-math'
      m.textContent = part.text
      el.append(m)
      spans.push(m)
    } else {
      // Plain text, or a formula shown as typed while the answer is in plain-text mode.
      el.append(document.createTextNode(part.text))
    }
  }
  return spans
}

/**
 * Live preview of an answer: light Markdown (bullets, bold, headings) with LaTeX formulas typeset
 * by MathJax. Only the formula spans are handed to MathJax, so a stray $ elsewhere can't swallow
 * the text around it. MathJax rewrites the DOM it typesets, so this node's children are written
 * imperatively; React never renders into it.
 */
export default function MathPreview({ text, latex, className }: { text: string; latex: boolean; className?: string }) {
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const el = ref.current
    if (!el) return
    const spans = render(el, text, latex)
    if (latex) el.dataset.latex = 'true'
    else delete el.dataset.latex
    if (spans.length === 0) return
    // Debounce so typing doesn't re-typeset on every keystroke.
    const t = window.setTimeout(() => void typeset(spans), 250)
    return () => window.clearTimeout(t)
  }, [text, latex])

  return <div ref={ref} className={className} />
}
