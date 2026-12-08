import { useCallback, useRef, useState, type UIEvent } from 'react'
import MathPreview from '../MathPreview'
import { looksLikeMath, unbalancedMath } from '../../lib/mathText'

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
}) {
  const { getText, getLatex, getBlank, save, emptyMessage, savingMessage } = opts
  const [items, setItemsState] = useState<T[]>([])
  const [drafts, setDrafts] = useState<Draft[]>([])

  const setItems = useCallback(
    (list: T[]) => {
      setItemsState(list)
      setDrafts(list.map((i) => newDraft(getText(i), getLatex(i), getBlank?.(i) ?? false)))
    },
    [getText, getLatex, getBlank],
  )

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

  return { items, drafts, setItems, updateDraft, saveOne }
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
