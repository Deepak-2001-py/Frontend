import { useState, type FormEvent } from 'react'
import { FEATURES } from '../config'
import { ApiError } from '../lib/api'
import { apiCache } from '../lib/apiCache'
import { joinClass } from '../lib/workflow'
import { Card, Notice } from './ui'

/**
 * Students: join a class with the code from their teacher (backend/CLASS_CODE_PLAN.md §1.4).
 * `prominent` when the student has no class yet. Renders nothing while features.classCodes is off.
 */
export default function JoinClassCard({ prominent = false, onJoined }: { prominent?: boolean; onJoined?: () => void }) {
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ tone: 'success' | 'danger' | 'warning' | 'info'; text: string } | null>(null)
  const [hidden, setHidden] = useState(false)
  if (!FEATURES.classCodes || hidden) return null

  async function submit(e: FormEvent) {
    e.preventDefault()
    if (!code.trim()) return
    setBusy(true)
    setResult(null)
    try {
      const joined = await joinClass(code)
      const work = `${joined.assignments} assignment${joined.assignments === 1 ? '' : 's'}`
      setResult(
        joined.already_member
          ? { tone: 'info', text: `You're already in ${joined.class_name} · ${work}.` }
          : { tone: 'success', text: `You joined ${joined.class_name} · ${work}.` },
      )
      setCode('')
      apiCache.clearPrefix('workflow:')
      onJoined?.()
    } catch (err) {
      const status = err instanceof ApiError ? err.status : 0
      if (status === 403) setHidden(true) // turned off on this server meanwhile
      else if (status === 404) setResult({ tone: 'danger', text: "That code didn't match a class. Check it with your teacher." })
      else if (status === 429) setResult({ tone: 'warning', text: 'Too many tries. Wait 15 minutes and check the code with your teacher.' })
      else setResult({ tone: 'danger', text: (err as Error).message || "Couldn't join the class. Please try again." })
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card title={prominent ? 'Join your class' : 'Join another class'}>
      <p className="ga-muted">
        {prominent
          ? "You're not in a class yet. Ask your teacher for your class code and enter it here to see your assignments."
          : 'Got a code for another class? Enter it here.'}
      </p>
      <form className="ga-row" style={{ flexWrap: 'wrap', alignItems: 'flex-end' }} onSubmit={submit}>
        <div className="ga-field" style={{ marginBottom: 0 }}>
          <label htmlFor="join-code">Class code</label>
          <input
            id="join-code"
            className="ga-input"
            placeholder="ABCD-EFGH"
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            maxLength={12}
            value={code}
            onChange={(e) => setCode(e.target.value.toUpperCase())}
            style={{ letterSpacing: 2, fontWeight: 600, width: 180 }}
          />
        </div>
        <button type="submit" className="ga-btn ga-btn-primary" disabled={busy || !code.trim()}>
          {busy ? 'Joining…' : 'Join'}
        </button>
      </form>
      {result && (
        <div style={{ marginTop: 12 }}>
          <Notice tone={result.tone}>{result.text}</Notice>
        </div>
      )}
    </Card>
  )
}
