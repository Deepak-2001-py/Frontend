import { useState } from 'react'
import { FEATURES } from '../config'
import { useAsync } from '../hooks/useAsync'
import { apiCache } from '../lib/apiCache'
import { listClassCodes, regenerateClassCode, type ClassCode } from '../lib/workflow'
import { Card, Notice, Pill, Spinner } from './ui'

/**
 * Teachers: each of their classes with its join code (backend/CLASS_CODE_PLAN.md §1.3). Students enter
 * the code on their dashboard to join the class. Renders nothing while app.yaml features.classCodes is off.
 */
export default function ClassCodesPanel({ compact = false }: { compact?: boolean }) {
  if (!FEATURES.classCodes) return null
  return <Panel compact={compact} />
}

function Panel({ compact }: { compact: boolean }) {
  const codes = useAsync((force) => listClassCodes(force), [])
  const [open, setOpen] = useState(!compact)
  const [copied, setCopied] = useState<string | null>(null)
  const [confirming, setConfirming] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const list = codes.data ?? []

  if (codes.data && list.length === 0) return null // no classes yet: the first assignment creates one

  async function copy(c: ClassCode) {
    try {
      await navigator.clipboard.writeText(c.code)
      setCopied(c.class_name)
      window.setTimeout(() => setCopied((x) => (x === c.class_name ? null : x)), 2000)
    } catch {
      setError(`Copy didn't work here. The code for ${c.class_name} is ${c.code}.`)
    }
  }

  async function regenerate(c: ClassCode) {
    setBusy(c.class_name)
    setError(null)
    try {
      await regenerateClassCode(c.class_name)
      apiCache.clearPrefix('workflow:')
      codes.reload(true)
    } catch (err) {
      setError(`Couldn't make a new code: ${(err as Error).message}`)
    } finally {
      setBusy(null)
      setConfirming(null)
    }
  }

  const many = list.length > 3
  return (
    <Card
      title="Class codes"
      actions={
        many || compact ? (
          <button type="button" className="ga-btn ga-btn-ghost ga-btn-sm" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
            {open ? 'Hide' : `Show ${list.length} class${list.length === 1 ? '' : 'es'}`}
          </button>
        ) : undefined
      }
    >
      <p className="ga-muted">Share a class's code with its students. They enter it on their dashboard to join the class and see its assignments.</p>
      {codes.loading && !codes.data && <Spinner label="Loading class codes…" />}
      {codes.error && <Notice tone="danger">Class codes couldn't be loaded: {codes.error.message}</Notice>}
      {error && <Notice tone="danger">{error}</Notice>}
      {open && list.length > 0 && (
        <div className="ga-list">
          {list.map((c) => (
            <div key={c.class_name} className="ga-item" data-class-code={c.class_name}>
              <div>
                <div className="ga-item-title" style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                  <span>{c.class_name}</span>
                  {c.shared && <Pill tone="info">Shared with another teacher</Pill>}
                </div>
                <div className="ga-item-meta">
                  {c.students} student{c.students === 1 ? '' : 's'} · {c.assignments} assignment{c.assignments === 1 ? '' : 's'}
                </div>
              </div>
              <div className="ga-row" style={{ flexWrap: 'wrap' }}>
                <code
                  aria-label={`Class code for ${c.class_name}`}
                  style={{ fontSize: 16, fontWeight: 700, letterSpacing: 2, padding: '6px 10px', borderRadius: 8, background: 'var(--surface-2, #f1f3f7)' }}
                >
                  {c.code}
                </code>
                <button type="button" className="ga-btn ga-btn-secondary ga-btn-sm" onClick={() => copy(c)}>
                  {copied === c.class_name ? 'Copied' : 'Copy'}
                </button>
                {confirming === c.class_name ? (
                  <>
                    <span className="ga-muted" style={{ maxWidth: 300 }}>
                      The old code stops working at once. Students who already joined stay in the class.
                      {c.shared && ' The other teacher gets the new code too.'}
                    </span>
                    <button type="button" className="ga-btn ga-btn-primary ga-btn-sm" disabled={busy === c.class_name} onClick={() => regenerate(c)}>
                      {busy === c.class_name ? 'Changing…' : 'Make new code'}
                    </button>
                    <button type="button" className="ga-btn ga-btn-ghost ga-btn-sm" onClick={() => setConfirming(null)}>
                      Cancel
                    </button>
                  </>
                ) : (
                  <button type="button" className="ga-btn ga-btn-ghost ga-btn-sm" onClick={() => setConfirming(c.class_name)}>
                    New code
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </Card>
  )
}
