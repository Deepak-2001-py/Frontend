// Which of a slideshow's cards fills most of its scroll window, and keeping the slideshow's highlighted
// number in step with it: used by QuestionScroller (answer review) and QuestionViewer (graded results).

/** Index of the card that shows the most of itself inside `root`, or -1 when there are none. */
export function mostVisibleIndex(root: HTMLElement, cards: (HTMLElement | null)[]): number {
  const box = root.getBoundingClientRect()
  let best = -1
  let bestShown = 0
  cards.forEach((card, i) => {
    if (!card) return
    const r = card.getBoundingClientRect()
    if (r.width <= 0) return
    const shown = Math.max(0, Math.min(r.right, box.right) - Math.max(r.left, box.left)) / r.width
    if (shown > bestShown) {
      bestShown = shown
      best = i
    }
  })
  return best
}

/**
 * Calls `settle` once scrolling of `root` has stopped: on `scrollend` where the browser has it, and
 * after `fallbackMs` without a scroll event otherwise. Returns the function that removes the listeners.
 */
export function onScrollSettled(root: HTMLElement, settle: () => void, fallbackMs = 160): () => void {
  let timer = 0
  const onScroll = () => {
    window.clearTimeout(timer)
    timer = window.setTimeout(settle, fallbackMs)
  }
  const onEnd = () => {
    window.clearTimeout(timer)
    settle()
  }
  root.addEventListener('scroll', onScroll, { passive: true })
  root.addEventListener('scrollend', onEnd)
  return () => {
    window.clearTimeout(timer)
    root.removeEventListener('scroll', onScroll)
    root.removeEventListener('scrollend', onEnd)
  }
}

/** Scrolls a horizontal chip bar (only that bar) so `chip` is fully in view. */
export function revealChip(bar: HTMLElement | null, chip: HTMLElement | null): void {
  if (!bar || !chip || bar.scrollWidth <= bar.clientWidth) return
  const b = bar.getBoundingClientRect()
  const c = chip.getBoundingClientRect()
  if (c.left < b.left) bar.scrollTo({ left: bar.scrollLeft - (b.left - c.left) - 8 })
  else if (c.right > b.right) bar.scrollTo({ left: bar.scrollLeft + (c.right - b.right) + 8 })
}
