// Answers read from handwriting come back as Markdown with LaTeX inside ("* **b)** $\rho = 1$ $$\frac{a}{b}$$").
// These helpers split such text so the preview can show light Markdown (bullets, bold, headings) around
// the math, and hand the math, with its $ / $$ / \( \) / \[ \] markers intact, to MathJax.
// Everything is built as text nodes and <strong> elements by the caller: nothing here is HTML, so an
// answer can never inject markup.

export interface Segment {
  math: boolean
  text: string
}

/** Rendered pieces: plain text, bold text, a bullet marker, or a math span (with its delimiters). */
export type Part = { kind: 'text' | 'strong' | 'math'; text: string } | { kind: 'bullet' }

// $$…$$, \[…\], \(…\), then $…$ (single dollars on one line, not \$, not part of $$).
const MATH_RE = /\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)|(?<![\\$])\$(?!\$)(?:\\\$|[^$\n])+?(?<!\\)\$(?!\$)/g

/** The text split into math spans (delimiters kept) and everything else, in order. */
export function splitMath(text: string): Segment[] {
  const out: Segment[] = []
  let last = 0
  for (const m of text.matchAll(MATH_RE)) {
    const at = m.index ?? 0
    if (at > last) out.push({ math: false, text: text.slice(last, at) })
    out.push({ math: true, text: m[0] })
    last = at + m[0].length
  }
  if (last < text.length) out.push({ math: false, text: text.slice(last) })
  return out
}

/** True when the text holds TeX: a delimited formula, or a \command like \frac or \alpha. */
export function looksLikeMath(text: string): boolean {
  return splitMath(text).some((s) => s.math) || /\\[a-zA-Z]{2,}/.test(text)
}

/**
 * True when a math marker is left over after every complete formula is taken out: a formula cut in
 * half (often where an answer was split from the next one), so MathJax shows that part as raw TeX.
 */
export function unbalancedMath(text: string): boolean {
  const segments = splitMath(text)
  const rest = segments
    .filter((s) => !s.math)
    .map((s) => s.text)
    .join('')
  if (/(?<!\\)\$|\\\[|\\\]|\\\(|\\\)/.test(rest)) return true
  // A complete $…$ / $$…$$ whose { } don't pair up ("\boxed{200$$") is cut too.
  return segments.some((s) => s.math && balanceBraces(s.text) !== s.text)
}

const BULLET = /^(\s*)[*\-•]\s+/
const HEADING = /^\s*#{1,6}\s+/

/** One plain-text run → text / strong parts (**bold**, __bold__). */
function inline(text: string, out: Part[]) {
  const re = /\*\*([^*\n]+?)\*\*|__([^_\n]+?)__/g
  let last = 0
  for (const m of text.matchAll(re)) {
    const at = m.index ?? 0
    if (at > last) out.push({ kind: 'text', text: text.slice(last, at) })
    out.push({ kind: 'strong', text: m[1] ?? m[2] })
    last = at + m[0].length
  }
  if (last < text.length) out.push({ kind: 'text', text: text.slice(last) })
}

/** Closes unclosed { and drops unmatched } in one formula, so MathJax can draw it (preview only). */
export function balanceBraces(math: string): string {
  let depth = 0
  let out = ''
  for (let i = 0; i < math.length; i++) {
    const ch = math[i]
    if (ch === '\\' && i + 1 < math.length) {
      out += ch + math[++i]
      continue
    }
    if (ch === '{') depth++
    if (ch === '}') {
      if (depth === 0) continue
      depth--
    }
    out += ch
  }
  if (depth === 0) return out
  // Put the missing braces before the closing delimiter.
  const close = /(\$\$|\$|\\\]|\\\))$/.exec(out)
  const at = close ? out.length - close[0].length : out.length
  return out.slice(0, at) + '}'.repeat(depth) + out.slice(at)
}

/**
 * A display formula cut in half leaves an odd number of $$: "...\frac{a}{b}}$$" (the start went to
 * another answer) or "$$\frac{a}{" (the end did). Pair the orphan so the visible part still renders.
 */
export function pairOrphanDisplay(text: string): string {
  const marks = [...text.matchAll(/(?<!\\)\$\$/g)]
  if (marks.length % 2 === 0) return text
  const before = text.slice(0, marks[0].index ?? 0)
  // TeX before the first $$ (and no $ of its own) → it is the end of a formula: open one at the start.
  if (/\\[a-zA-Z]+|[\^_]\{|[{}]/.test(before) && !/(?<!\\)\$/.test(before)) return `$$${text}`
  return `${text}$$`
}

/** Markdown-lite + math → parts, keeping every newline (the preview uses white-space: pre-wrap). */
export function toRichParts(text: string): Part[] {
  const out: Part[] = []
  let lineStart = true
  for (const seg of splitMath(pairOrphanDisplay(text))) {
    if (seg.math) {
      out.push({ kind: 'math', text: balanceBraces(seg.text) })
      lineStart = false
      continue
    }
    const lines = seg.text.split('\n')
    lines.forEach((line, i) => {
      if (i > 0) {
        out.push({ kind: 'text', text: '\n' })
        lineStart = true
      }
      let rest = line
      if (lineStart) {
        const bullet = BULLET.exec(rest)
        if (bullet) {
          if (bullet[1]) out.push({ kind: 'text', text: bullet[1] })
          out.push({ kind: 'bullet' })
          rest = rest.slice(bullet[0].length)
        } else if (HEADING.test(rest)) {
          // A heading line: bold, without the #s (math after it on the same line stays math).
          const title = rest.replace(HEADING, '')
          if (title) out.push({ kind: 'strong', text: title })
          rest = ''
        }
      }
      if (rest) inline(rest, out)
      if (line) lineStart = false
    })
  }
  return out.filter((p) => p.kind === 'bullet' || p.text !== '')
}
