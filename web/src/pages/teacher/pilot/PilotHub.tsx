// The Pilot page (features.pilot; backend/PILOT_PLAN.md): the pilot teacher's home. Start a pilot, or
// continue one: question paper → review → AI or standard solution → create → sheets → answers → grade.
import { Link } from 'react-router-dom'
import WorkflowPage from '../../../components/WorkflowPage'
import { Card, EmptyState, LoadError, PageHeader, Spinner, StatusPill } from '../../../components/ui'
import { useAsync } from '../../../hooks/useAsync'
import { listAssignments, type Assignment } from '../../../lib/workflow'

const STEPS = ['Question paper', 'Review questions', 'AI or standard solution', 'Create', 'Answer sheets', 'Review answers', 'Grade']

/** Where "Continue" picks up: answer sheets once the rubric is approved, else the set-up steps. */
const continueTo = (a: Assignment) =>
  `/teacher/pilot/${encodeURIComponent(a.assignment_id)}${a.qp_status === 'rubric_reviewed' ? '?step=sheets' : ''}`

export default function PilotHub() {
  const list = useAsync((force) => listAssignments(force), [])
  const pilots = (list.data ?? []).filter((a) => a.pilot === true)

  return (
    <WorkflowPage title="Pilot">
      <PageHeader
        eyebrow="Pilot"
        title="Try GradeAnt end to end"
        subtitle="Upload a question paper and your students’ handwritten answers, check what was read, and let GradeFlow grade them."
        actions={
          <Link to="/teacher/pilot/new" className="ga-btn ga-btn-primary">
            + Start a pilot
          </Link>
        }
      />
      <Card title="How it works">
        <ol className="ga-pilot-steps" style={{ display: 'flex', flexWrap: 'wrap', gap: 8, listStyle: 'none', padding: 0, margin: 0 }}>
          {STEPS.map((s, i) => (
            <li key={s} className="ga-pill" style={{ padding: '6px 12px', borderRadius: 999, background: 'var(--surface-sunken, #f1f3f7)' }}>
              <strong>{i + 1}</strong> {s}
            </li>
          ))}
        </ol>
        <p className="ga-muted" style={{ marginTop: 12 }}>
          Pilot assignments are private to you: no students, no due date, nothing is published.
        </p>
      </Card>
      <Card title={`Your pilots${pilots.length ? ` · ${pilots.length}` : ''}`}>
        {list.error ? (
          <LoadError error={list.error} onRetry={() => list.reload()} />
        ) : list.loading && !list.data ? (
          <Spinner label="Loading…" />
        ) : pilots.length === 0 ? (
          <EmptyState
            title="No pilots yet"
            action={
              <Link to="/teacher/pilot/new" className="ga-btn ga-btn-primary">
                Start a pilot
              </Link>
            }
          >
            Start with a question paper PDF. You’ll add the answer sheets after creating the assignment.
          </EmptyState>
        ) : (
          <ul className="ga-list">
            {pilots.map((a) => (
              <li key={a.assignment_id} className="ga-row" style={{ justifyContent: 'space-between', gap: 12, padding: '10px 0' }}>
                <div>
                  <div className="ga-item-title">{a.title}</div>
                  <div className="ga-item-meta">
                    {[a.class_name, a.question_count ? `${a.question_count} questions` : null, a.submitted ? `${a.submitted} sheet${a.submitted === 1 ? '' : 's'} read` : null]
                      .filter(Boolean)
                      .join(' · ')}
                  </div>
                </div>
                <div className="ga-row" style={{ gap: 8 }}>
                  <StatusPill status={a.qp_status} />
                  <Link to={continueTo(a)} className="ga-btn ga-btn-secondary ga-btn-sm">
                    Continue
                  </Link>
                  {a.grades_status && a.grades_status !== 'not_started' && (
                    <Link to={`/teacher/assignments/${encodeURIComponent(a.assignment_id)}/grading`} className="ga-btn ga-btn-primary ga-btn-sm">
                      Results
                    </Link>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </WorkflowPage>
  )
}
