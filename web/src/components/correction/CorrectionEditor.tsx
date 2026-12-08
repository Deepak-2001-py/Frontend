import { useCallback, useEffect, useRef, useState, type UIEvent } from 'react'
import MathPreview from '../MathPreview'
import { clearDrafts, pruneOldDrafts, readDrafts, writeDrafts, type StoredDraft } from '../../lib/draftStore'
import { looksLikeMath, unbalancedMath } from '../../lib/mathText'
import { isSessionEnding, onSessionEnding, setUnsavedWork } from '../../lib/sessionEvents'

/** Per-card editing state. */
export interface Draft {
  text: string
  latex: boolean
  saving: boolean
  message: string
  messageKind: '' | 'saved' | 'error'
  /** Saved as "I left this blank" (an empty answer that counts as reviewed). */
  blank: boolean
}

const newDraft = (text: string, latex: boolean, blank = false): Draft => ({ text, latex, saving: false, message: '', messageKind: '', blank })

/**
 * Draft/save state for a list of OCR'd texts being corrected. `save` persists
 * one item and resolves to the status message to show; it should throw on failure.
 */
export function useCorrectionDrafts<T>(opts: {
  getText: (item: T) => string
  getLatex: (item: T) => boolean
  /** Answers only: the item was saved as "left blank". */
  getBlank?: (item: T) => boolean
  save: (item: T, draft: Draft, opts: { blank: boolean }) => Promise<string>
  emptyMessage: string
  savingMessage: string
  /**
   * Where unsaved edits are kept on this computer (lib/draftStore.ts draftKey: user + page + paper),
   * or null to keep nothing. With `itemId` (a stable id per card), edits survive a sign-out or a
   * closed tab and can be put back (`restorable`, `restoreDrafts`, `discardDrafts`).
   */
  draftKey?: string | null
  itemId?: (item: T) => string
}) {
  const { getText, getLatex, getBlank, save, emptyMessage, savingMessage, draftKey = null, itemId } = opts
  const [items, setItemsState] = useState<T[]>([])
  const [drafts, setDrafts] = useState<Draft[]>([])
  /** Kept edits found for this paper, waiting for "Put them back" / "Discard". */
  const [restorable, setRestorable] = useState<{ items: StoredDraft[]; savedAt: number } | null>(null)

  // Each load gets a number; kept edits are looked up once per load and key (the page may know
  // which paper it loaded a render after the items arrive). Nothing is written or cleared for a
  // load until that lookup has run, so a fresh load never wipes edits it hasn't offered back yet.
  const [loadCount, setLoadCount] = useState(0)
  const loadedItems = useRef<T[]>([])
  const checkedFor = useRef('')
  const loadKey = `${draftKey}#${loadCount}`

  const setItems = useCallback(
    (list: T[]) => {
      loadedItems.current = list
      setItemsState(list)
      setDrafts(list.map((i) => newDraft(getText(i), getLatex(i), getBlank?.(i) ?? false)))
      setRestorable(null)
      setLoadCount((n) => n + 1)
    },
    [getText, getLatex, getBlank],
  )

  // Kept edits for cards that exist and still differ from what the server has.
  useEffect(() => {
    const list = loadedItems.current
    if (draftKey && itemId && list.length) {
      const stored = readDrafts(draftKey)
      const ids = new Map(list.map((i) => [itemId(i), getText(i)]))
      const usable = stored?.items.filter((d) => ids.has(d.id) && ids.get(d.id) !== d.text) ?? []
      setRestorable(stored && usable.length ? { items: usable, savedAt: stored.savedAt } : null)
    }
    checkedFor.current = `${draftKey}#${loadCount}`
  }, [draftKey, loadCount, itemId, getText])

  /** The edited, unsaved cards right now. */
  const editedNow = useCallback(
    (list: T[], ds: Draft[]): StoredDraft[] =>
      itemId
        ? list.flatMap((item, i) => {
            const d = ds[i]
            return d && !d.saving && d.text !== getText(item) ? [{ id: itemId(item), text: d.text, latex: d.latex }] : []
          })
        : [],
    [getText, itemId],
  )

  // Latest values for the synchronous flush when the sign-in ends.
  const latest = useRef({ items, drafts, restorable, loadCount })
  useEffect(() => {
    latest.current = { items, drafts, restorable, loadCount }
  }, [items, drafts, restorable, loadCount])

  useEffect(() => {
    pruneOldDrafts()
  }, [])

  // Keep edits 2 seconds after typing stops (and say whether there are any, for the idle warning).
  // Not while kept edits are waiting for an answer: that would overwrite them.
  useEffect(() => {
    if (!draftKey) return
    const edited = editedNow(items, drafts)
    setUnsavedWork(draftKey, edited.length > 0)
    if (restorable || checkedFor.current !== loadKey) return
    const timer = window.setTimeout(() => writeDrafts(draftKey, edited), 2000)
    return () => window.clearTimeout(timer)
  }, [draftKey, items, drafts, restorable, editedNow, loadKey])

  // Sign-out (idle, expired, another tab): keep the edits right now.
  useEffect(() => {
    if (!draftKey) return
    const off = onSessionEnding(() => {
      const { items: list, drafts: ds, restorable: waiting } = latest.current
      if (!waiting && checkedFor.current === `${draftKey}#${latest.current.loadCount}`) writeDrafts(draftKey, editedNow(list, ds))
    })
    return () => {
      off()
      setUnsavedWork(draftKey, false)
    }
  }, [draftKey, editedNow])

  // Closing or reloading the tab with unsaved edits asks first (never when the sign-in is ending).
  const hasEdits = editedNow(items, drafts).length > 0
  useEffect(() => {
    if (!hasEdits) return
    const ask = (e: BeforeUnloadEvent) => {
      if (isSessionEnding()) return
      const now = latest.current
      if (draftKey && !now.restorable && checkedFor.current === `${draftKey}#${now.loadCount}`) writeDrafts(draftKey, editedNow(now.items, now.drafts))
      e.preventDefault()
      e.returnValue = ''
    }
    window.addEventListener('beforeunload', ask)
    return () => window.removeEventListener('beforeunload', ask)
  }, [hasEdits, draftKey, editedNow])

  const restoreDrafts = useCallback(() => {
    if (!restorable || !itemId) return
    const byId = new Map(restorable.items.map((d) => [d.id, d]))
    setDrafts((ds) =>
      ds.map((d, i) => {
        const kept = items[i] ? byId.get(itemId(items[i])) : undefined
        return kept ? { ...d, text: kept.text, latex: kept.latex, blank: false, message: 'Put back. Not saved yet.', messageKind: '' } : d
      }),
    )
    setRestorable(null)
  }, [restorable, items, itemId])

  const discardDrafts = useCallback(() => {
    if (draftKey) clearDrafts(draftKey)
    setRestorable(null)
  }, [draftKey])

  const updateDraft = useCallback(
    (i: number, patch: Partial<Draft>) => setDrafts((ds) => ds.map((d, j) => (j === i ? { ...d, ...patch } : d))),
    [],
  )

  /**
   * Saves one card; `apply` updates the stored item after a successful save. An empty text is saved
   * only with { blank: true } (the student confirmed they left the question unanswered).
   */
  async function saveOne(i: number, apply: (item: T, draft: Draft) => T, { blank = false } = {}): Promise<boolean> {
    const draft = drafts[i]
    const empty = !draft.text.trim()
    if (empty && !blank) {
      updateDraft(i, { message: emptyMessage, messageKind: 'error' })
      return false
    }
    const saved: Draft = { ...draft, text: empty ? '' : draft.text, blank: empty && blank }
    updateDraft(i, { saving: true, message: savingMessage, messageKind: '' })
    try {
      const message = await save(items[i], saved, { blank: saved.blank })
      setItemsState((list) => list.map((it, j) => (j === i ? apply(it, saved) : it)))
      updateDraft(i, { saving: false, message, messageKind: 'saved', blank: saved.blank, text: saved.text })
      return true
    } catch (err) {
      updateDraft(i, { saving: false, message: `Failed to save: ${(err as Error).message}`, messageKind: 'error' })
      return false
    }
  }

  return { items, drafts, setItems, updateDraft, saveOne, restorable, restoreDrafts, discardDrafts }
}

/** "We kept the corrections you hadn't saved yet": shown when kept edits exist for this paper. */
export function DraftRestoreBanner({
  count,
  savedAt,
  onRestore,
  onDiscard,
}: {
  count: number
  savedAt: number
  onRestore: () => void
  onDiscard: () => void
}) {
  const when = new Date(savedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
  return (
    <div className="ce-restore" role="status">
      <p>
        We kept {count === 1 ? 'a correction' : `${count} corrections`} you hadn't saved yet (from {when}).
      </p>
      <div className="ce-restore-actions">
        <button type="button" className="btn btn-primary" onClick={onRestore}>
          Put {count === 1 ? 'it' : 'them'} back
        </button>
        <button type="button" className="btn btn-secondary" onClick={onDiscard}>
          Discard
        </button>
      </div>
    </div>
  )
}

interface CardProps {
  label: string
  done: boolean
  doneLabel: string
  maxMarks: unknown
  /** Read-only question shown above the editor (answer correction only). */
  question?: string
  editorLabel: string
  saveLabel: string
  draft: Draft
  onChange: (patch: Partial<Draft>) => void
  onSave: () => void
  /** Write box on top, preview under it, same size, each scrolling on its own (in step). */
  stacked?: boolean
  /** The text has been edited since it was last saved / loaded. */
  edited?: boolean
  /** Answers only: confirm an empty answer as "I left this blank". */
  onConfirmBlank?: () => void
  /** Answers only: open the student's uploaded sheet, to check a blank against the paper. */
  onViewSheet?: () => void
}

/** Keeps two scroll areas at the same relative position (top, middle, end). */
function useScrollSync() {
  const write = useRef<HTMLTextAreaElement>(null)
  const preview = useRef<HTMLDivElement>(null)
  const lead = useRef<'write' | 'preview' | null>(null)
  const release = useRef<number | undefined>(undefined)

  function follow(from: HTMLElement, to: HTMLElement | null, who: 'write' | 'preview') {
    if (!to || (lead.current && lead.current !== who)) return
    lead.current = who
    const range = from.scrollHeight - from.clientHeight
    to.scrollTop = range > 0 ? (from.scrollTop / range) * (to.scrollHeight - to.clientHeight) : 0
    window.clearTimeout(release.current)
    release.current = window.setTimeout(() => (lead.current = null), 80)
  }
  return {
    write,
    preview,
    onWriteScroll: (e: UIEvent<HTMLTextAreaElement>) => follow(e.currentTarget, preview.current, 'write'),
    onPreviewScroll: (e: UIEvent<HTMLDivElement>) => follow(e.currentTarget, write.current, 'preview'),
  }
}

function QuestionText({ question, stacked }: { question: string; stacked: boolean }) {
  const body = looksLikeMath(question) ? (
    <MathPreview className="question-text" text={question} latex />
  ) : (
    <p className="question-text">{question}</p>
  )
  if (!stacked) return body
  return (
    <div className="answer-question-box" tabIndex={0} aria-label="Question">
      <span className="answer-pane-label">Question</span>
      {body}
    </div>
  )
}

/** Plain/LaTeX editor with live preview — one OCR'd answer or question. */
export function EditorCard({
  label,
  done,
  doneLabel,
  maxMarks,
  question,
  editorLabel,
  saveLabel,
  draft,
  onChange,
  onSave,
  stacked = false,
  edited = false,
  onConfirmBlank,
  onViewSheet,
}: CardProps) {
  const { write: writeRef, preview: previewRef, onWriteScroll, onPreviewScroll } = useScrollSync()
  const statusText = edited ? 'Edited · not saved' : done && draft.blank ? '✓ Left blank' : done ? `✓ ${doneLabel}` : 'Needs your review'
  const statusClass = edited ? 'status-edited' : done ? 'status-corrected' : 'status-pending'

  const toggle = (
    <div className="answer-mode-toggle" role="group" aria-label="How to show this answer">
      <button
        type="button"
        aria-pressed={!draft.latex}
        className={`answer-mode-btn${draft.latex ? '' : ' active'}`}
        onClick={() => onChange({ latex: false })}
      >
        Plain text
      </button>
      <button
        type="button"
        aria-pressed={draft.latex}
        className={`answer-mode-btn${draft.latex ? ' active' : ''}`}
        onClick={() => onChange({ latex: true })}
      >
        LaTeX
      </button>
    </div>
  )

  const empty = !draft.text.trim()
  const hints = (
    <>
      {onConfirmBlank && empty && (
        <div className={`answer-blank-box${draft.blank && !edited ? ' confirmed' : ''}`} role="note">
          {draft.blank && !edited ? (
            <span>✓ You marked this question as left blank. Type an answer above if you did write one, then save.</span>
          ) : (
            <>
              <span>
                No answer was read for this question. <strong>Check your sheet first</strong>: if you wrote an answer, type it
                above. Only if you left it unanswered, confirm it. Your teacher will also check the sheet.
              </span>
              <span className="answer-blank-actions">
                {onViewSheet && (
                  <button type="button" className="btn btn-secondary" onClick={onViewSheet}>
                    <i className="fas fa-file-pdf" /> View my sheet
                  </button>
                )}
                <button type="button" className="btn btn-secondary" disabled={draft.saving} onClick={onConfirmBlank}>
                  I left this blank
                </button>
              </span>
            </>
          )}
        </div>
      )}
      {!draft.latex && looksLikeMath(draft.text) && (
        <p className="answer-math-hint">
          This text has formulas in it.{' '}
          <button type="button" className="link-btn" onClick={() => onChange({ latex: true })}>
            Show it as LaTeX
          </button>
        </p>
      )}
      {draft.latex && unbalancedMath(draft.text) && (
        <p className="answer-math-hint warn">
          A formula looks cut off: a <code>$</code>, <code>$$</code> or <code>{'{'}</code> has no partner. The preview closes it
          for you, but please fix the text before saving.
        </p>
      )}
    </>
  )

  const actions = (
    <div className="answer-editor-actions">
      <span className={`answer-save-status${draft.messageKind ? ` ${draft.messageKind}` : ''}`} role="status">
        {draft.message}
      </span>
      <button type="button" className="btn btn-secondary save-one-btn" disabled={draft.saving} onClick={onSave}>
        <i className="fas fa-floppy-disk" /> {saveLabel}
      </button>
    </div>
  )

  if (stacked) {
    return (
      <div className="question-item answer-editor-card answer-card-stacked">
        <div className="answer-card-head">
          <div className="answer-card-title">
            <h3>{label}</h3>
            <span className="answer-card-marks">{String(maxMarks || 0)} marks</span>
          </div>
          <div className="answer-card-tools">
            <span className={`answer-status-tag ${statusClass}`}>{statusText}</span>
            {toggle}
          </div>
        </div>

        <div className={`answer-split${question === undefined ? ' no-question' : ''}`}>
          {question !== undefined && <QuestionText question={question} stacked />}

          <div className="answer-stack" role="group" aria-label="Answer">
            <div className="answer-pane">
              <span className="answer-pane-label">{editorLabel}</span>
              <textarea
                ref={writeRef}
                className="answer-textarea answer-pane-body"
                spellCheck={false}
                aria-label={`${editorLabel} for ${label}`}
                value={draft.text}
                onScroll={onWriteScroll}
                onChange={(e) => onChange({ text: e.target.value })}
              />
            </div>
            <div className="answer-pane">
              <span className="answer-pane-label">Preview</span>
              <div
                ref={previewRef}
                className="answer-preview-pane answer-pane-body"
                tabIndex={0}
                aria-label={`Preview of ${label}`}
                onScroll={onPreviewScroll}
              >
                <MathPreview text={draft.text} latex={draft.latex} />
              </div>
            </div>
          </div>
        </div>

        {hints}
        {actions}
      </div>
    )
  }

  return (
    <div className="question-item answer-editor-card">
      <div className="question-header">
        <h3>{label}</h3>
        <span className={`answer-status-tag ${statusClass}`}>{statusText}</span>
      </div>
      <div className="question-meta">
        <span className="marks">
          Max marks: <span className="marks-display">{String(maxMarks || 0)}</span>
        </span>
      </div>
      {question !== undefined && <QuestionText question={question} stacked={false} />}

      {toggle}

      <div className="answer-editor-grid">
        <div className="answer-editor-col">
          <h5>{editorLabel}</h5>
          <textarea
            className="answer-textarea"
            spellCheck={false}
            value={draft.text}
            onChange={(e) => onChange({ text: e.target.value })}
          />
        </div>
        <div className="answer-preview-col">
          <h5>Preview</h5>
          <MathPreview className="answer-preview-pane" text={draft.text} latex={draft.latex} />
        </div>
      </div>

      {hints}
      {actions}
    </div>
  )
}
