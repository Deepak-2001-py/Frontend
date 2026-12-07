import { useState } from 'react'
import { FEATURES } from '../../config'
import { adminApiRequest } from '../../lib/api'
import { capitalize, useAdminAlert } from './AdminLayout'
import { ConfirmButton, useAdminData } from './adminShared'

/**
 * Invite links (app.yaml features.inviteLinks). While email isn't set up, an invite sends nothing:
 * the admin copies its setup link and sends it themselves (chat, WhatsApp, …). Each link works once
 * and expires after 7 days. With the switch off, invites are emailed and links are never shown.
 */
export interface InviteLink {
  userId: string
  email: string
  name: string
  role: string
  link: string
  expiresAt: number
}

interface PendingInvite {
  userId: string
  email: string
  name: string
  role: string
  className: string
  expiresAt: number
  expired: boolean
  link?: string
}

const expiresText = (at: number) =>
  new Date(at * 1000).toLocaleDateString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

export function CopyLinkButton({ link, label = 'Copy link' }: { link: string; label?: string }) {
  const showAlert = useAdminAlert()
  const [copied, setCopied] = useState(false)
  async function copy() {
    try {
      await navigator.clipboard.writeText(link)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 2000)
    } catch {
      // Clipboard blocked (e.g. not https): select the link text instead so it can be copied by hand.
      showAlert("Copy didn't work in this browser. Select the link text and copy it by hand.", 'warning')
    }
  }
  return (
    <button type="button" className="btn btn-secondary" onClick={() => void copy()}>
      <span className="material-icons" style={{ fontSize: 16 }}>{copied ? 'check' : 'content_copy'}</span>
      {copied ? 'Copied' : label}
    </button>
  )
}

/** Shown in the Add-people wizard after "Create invite links". */
export function InviteLinksResult({ links, onDone }: { links: InviteLink[]; onDone: () => void }) {
  return (
    <div>
      <div className="admin-info-callout" style={{ marginBottom: 'var(--space-4)' }}>
        <span className="material-icons" style={{ fontSize: 16 }}>link</span>
        <span>
          No email was sent. Copy each link and send it to that person yourself. Each link works once and expires on the
          date shown. You can copy it again later under <strong>Pending invites</strong>.
        </span>
      </div>
      <div className="admin-invite-links">
        {links.map((l) => (
          <div className="admin-invite-link-row" key={l.userId}>
            <div className="admin-invite-link-who">
              <div className="admin-cell-name">
                {l.name} <span className="admin-cell-sub">· {capitalize(l.role)}</span>
              </div>
              <div className="admin-cell-sub">{l.email}</div>
              <input className="form-control admin-invite-link-text" readOnly value={l.link} onFocus={(e) => e.currentTarget.select()} aria-label={`Invite link for ${l.email}`} />
              <div className="admin-cell-sub">Expires {expiresText(l.expiresAt)}</div>
            </div>
            <CopyLinkButton link={l.link} />
          </div>
        ))}
      </div>
      <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 'var(--space-4)' }}>
        <button type="button" className="btn btn-primary" onClick={onDone}>
          Done
        </button>
      </div>
    </div>
  )
}

/** Invites nobody has used yet: copy the link again (link mode) or cancel. */
export function PendingInvites({ refreshKey, onChange }: { refreshKey: number; onChange?: () => void }) {
  const showAlert = useAdminAlert()
  const { data, error, reload } = useAdminData<{ invites?: PendingInvite[]; delivery?: string }>('listInvites', { refreshKey })
  const rows = data?.invites ?? []
  if (!error && (!data || rows.length === 0)) return null

  async function cancel(p: PendingInvite) {
    try {
      await adminApiRequest('cancelInvite', { userId: p.userId })
      showAlert(`Invite for ${p.email || p.name} cancelled. Its link no longer works.`, 'success')
      void reload(true)
      onChange?.()
    } catch (err) {
      showAlert(`Couldn't cancel the invite: ${(err as Error).message}`, 'danger')
    }
  }

  return (
    <div className="admin-panel admin-pending-invites">
      <div className="admin-pending-invites-head">
        <h3>Pending invites · {rows.length}</h3>
        <span className="admin-cell-sub">
          {FEATURES.inviteLinks
            ? 'Not used yet. Copy a link to send it again, or cancel it.'
            : 'Emailed, not used yet. Cancel an invite to stop its link working.'}
        </span>
      </div>
      {error ? (
        <p>Couldn't load pending invites: {error}</p>
      ) : (
        <div className="table-responsive">
          <table className="data-table">
            <thead>
              <tr>
                <th>Person</th>
                <th>Role</th>
                <th>Expires</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map((p) => (
                <tr key={p.userId}>
                  <td>
                    <div className="admin-cell-name">{p.name}</div>
                    <div className="admin-cell-sub">{p.email}</div>
                  </td>
                  <td>{capitalize(p.role)}</td>
                  <td>{p.expired ? <span className="status-pill info">Expired</span> : expiresText(p.expiresAt)}</td>
                  <td className="admin-inline-actions">
                    {p.link && <CopyLinkButton link={p.link} />}
                    <ConfirmButton label={p.expired ? 'Remove' : 'Cancel'} confirmLabel="Cancel invite" onConfirm={() => cancel(p)} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
