import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { mostVisibleIndex, onScrollSettled, revealChip } from '../../lib/mostVisible'

export type ItemState = 'saved' | 'edited' | 'todo'

interface Props {
  labels: string[]
  states: ItemState[]
  /** One card per question; each fills the scroll window. */
  renderItem: (index: number) => ReactNode
}

const STATE_TEXT: Record<ItemState, string> = { saved: 'saved', edited: 'edited, not saved', todo: 'to review' }

/**
 * One question at a time, side by side: a bar of question chips (with saved / edited / to-review
 * dots) and ‹ › above a sideways scroll window whose cards snap into place. Swiping / scrolling the
 * window sideways, a chip, the arrows, or Alt + ↓ / ↑ move between questions; the bar follows
 * whichever card is in view.
 */
export default function QuestionScroller({ labels, states, renderItem }: Props) {
  const windowRef = useRef<HTMLDivElement>(null)
  const barRef = useRef<HTMLDivElement>(null)
  const cards = useRef<(HTMLElement | null)[]>([])
  const chips = useRef<(HTMLButtonElement | null)[]>([])
  const [current, setCurrent] = useState(0)
  /** The question picked with a chip, ‹ › or the keyboard, while its card scrolls into view. */
  const target = useRef<number | null>(null)
  const count = labels.length

  // Follow the card that fills most of the window. While a picked card scrolls into view, the cards it
  // passes on the way don't move the highlight.
  useEffect(() => {
    const root = windowRef.current
    if (!root || !('IntersectionObserver' in window)) return
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting && entry.intersectionRatio >= 0.55) {
            const i = Number((entry.target as HTMLElement).dataset.index)
            if (Number.isNaN(i) || (target.current !== null && i !== target.current)) continue
            setCurrent(i)
          }
        }
      },
      { root, threshold: [0.55] },
    )
    cards.current.forEach((c) => c && observer.observe(c))
    // When scrolling stops, the highlight is whatever card is actually showing.
    const off = onScrollSettled(root, () => {
      target.current = null
      const i = mostVisibleIndex(root, cards.current)
      if (i >= 0) setCurrent(i)
    })
    // Swiping or scrolling by hand takes over from a picked question.
    const release = () => {
      target.current = null
    }
    root.addEventListener('pointerdown', release)
    root.addEventListener('wheel', release, { passive: true })
    root.addEventListener('touchstart', release, { passive: true })
    return () => {
      observer.disconnect()
      off()
      root.removeEventListener('pointerdown', release)
      root.removeEventListener('wheel', release)
      root.removeEventListener('touchstart', release)
    }
  }, [count])

  // Keep the active chip visible in the bar. Only the bar scrolls: scrollIntoView would also cancel
  // the window's smooth scroll to the picked card (Chrome), leaving the highlight on a card not shown.
  useEffect(() => {
    revealChip(barRef.current, chips.current[current])
  }, [current])

  function goTo(i: number) {
    const index = Math.max(0, Math.min(count - 1, i))
    const root = windowRef.current
    const card = cards.current[index]
    if (!root || !card) return
    target.current = index
    setCurrent(index)
    const left = card.getBoundingClientRect().left - root.getBoundingClientRect().left + root.scrollLeft
    root.scrollTo({ left: left - parseFloat(getComputedStyle(root).paddingLeft || '0'), behavior: 'smooth' })
  }

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (!e.altKey) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      goTo(current + 1)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      goTo(current - 1)
    }
  }

  const done = states.filter((s) => s === 'saved').length
  return (
    <div className="qs" onKeyDown={onKeyDown}>
      <div className="qs-bar">
        <button type="button" className="qs-step" aria-label="Previous question" disabled={current === 0} onClick={() => goTo(current - 1)}>
          ‹
        </button>
        <div className="qs-chips" role="tablist" aria-label="Questions" ref={barRef}>
          {labels.map((label, i) => (
            <button
              key={`${label}-${i}`}
              ref={(el) => {
                chips.current[i] = el
              }}
              type="button"
              role="tab"
              aria-selected={i === current}
              aria-label={`${label}, ${STATE_TEXT[states[i]]}`}
              className={`qs-chip qs-${states[i]}${i === current ? ' active' : ''}`}
              onClick={() => goTo(i)}
            >
              <span className="qs-dot" aria-hidden="true" />
              {label}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="qs-step"
          aria-label="Next question"
          disabled={current >= count - 1}
          onClick={() => goTo(current + 1)}
        >
          ›
        </button>
        <span className="qs-pos" aria-live="polite">
          {current + 1} / {count} · {done} saved
        </span>
      </div>

      <div className="qs-window" ref={windowRef}>
        {labels.map((label, i) => (
          <section
            key={`${label}-${i}`}
            ref={(el) => {
              cards.current[i] = el
            }}
            className="qs-card"
            data-index={i}
            aria-label={label}
          >
            {renderItem(i)}
          </section>
        ))}
      </div>
      <p className="qs-help">Swipe or scroll sideways, pick a question above, or press Alt + ↓ / ↑ (next / previous).</p>
    </div>
  )
}
