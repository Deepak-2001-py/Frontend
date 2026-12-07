"""One-off (SOLUTION_PARSE_PLAN.md Group 8, decision O9): grade students again with the APPROVED rubric,
for sheets graded before their model answers reached the grader (e.g. A-7b5cba8732, A-75245bd640).

"Start grading" in the app only sends students whose answers are in the 'corrected' state; students that
were already graded are not sent again. This tool sends the same "Start grading" message for the students
you name (or every graded student) to the grader's queue; functions/grader.py regrade() grades their rows
in place with the approved rubric file's model answers and writes a new summary.

    python tools/regrade.py --assignment A-7b5cba8732 --all-graded            # dry run: who, with what
    python tools/regrade.py --assignment A-7b5cba8732 --students S1,S2 --send

Safety:
  - dry run by default; --send sends one message per student
  - refuses without an approved rubric file (approve the rubric in the app first)
  - skips students whose marks a teacher edited (their edits would be overwritten); --include-edited to override
  - prints a reminder when grades were already published (students see the new marks after you publish again)

Settings (flags win over env): --bucket / PIPELINE_BUCKET, --root / PIPELINE_ROOT (Data_warehouse),
--queue-url / GRADER_QUEUE_URL (the grader's queue), --region / AWS_REGION (eu-north-1). Reading the
grading rows uses the pipeline's database settings: DATABASE_PROVIDER=supabase with SUPABASE_URL and
SUPABASE_SERVICE_ROLE_KEY (the jsonifier/grader key: it may read assignment_grading). AWS credentials need
s3:ListBucket + s3:GetObject on the bucket and sqs:SendMessage on the grader queue.
"""
import argparse
import json
import os
import re
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))

MIGRATED = frozenset({'ass_123', 'ASG01', 'assignment_3', 'assignments_4'})
_ID = re.compile(r'^[A-Za-z0-9._-]{1,200}$')  # gradeant_common.pipeline.paths.valid_id
PERSONAS = ('balanced', 'strict', 'lenient')


class Refused(Exception):
    """A check failed; nothing was sent."""


def _list(s3, bucket, prefix):
    keys, token = [], None
    while True:
        kwargs = {'Bucket': bucket, 'Prefix': prefix}
        if token:
            kwargs['ContinuationToken'] = token
        page = s3.list_objects_v2(**kwargs)
        keys += [obj['Key'] for obj in page.get('Contents', [])]
        token = page.get('NextContinuationToken')
        if not page.get('IsTruncated') or not token:
            return keys


def approved_rubric(s3, bucket, root, assignment_id, qp_id=None):
    """→ (qp_id, rubric file). The approved file under either base; refuses when there is none."""
    candidates = []
    for base in ('QPRubricWithAnswers', 'QP_Rubric'):
        prefix = f'{root}/teachers/{base}/{assignment_id}__'
        for key in _list(s3, bucket, prefix):
            parts = key[len(prefix):].split('/')                 # '<qp>/rubric_jsons/<qp>_rubric.json'
            if len(parts) == 3 and parts[1] == 'rubric_jsons' and parts[2] == f'{parts[0]}_rubric.json':
                if qp_id is None or parts[0] == qp_id:
                    candidates.append((parts[0], key))
    found = {}
    for qp, key in candidates:
        try:
            body = json.loads(s3.get_object(Bucket=bucket, Key=key)['Body'].read())
        except Exception:  # noqa: BLE001
            continue
        if isinstance(body, dict) and body.get('source') == 'approved':
            found.setdefault(qp, body)
    if not found:
        raise Refused('no approved rubric file: approve the rubric in the app first (that writes rubric_jsons/)')
    if len(found) > 1:
        raise Refused(f'approved rubrics for several question papers ({", ".join(sorted(found))}); pass --qp')
    return next(iter(found.items()))


def rubric_payload(rubric_file):
    """The "Start grading" rubric list from the approved file: criteria per question (no model answers:
    the grader reads them from the file itself)."""
    out = []
    for q in rubric_file.get('questions') or []:
        if q.get('subparts'):
            for sp in q['subparts']:
                out.append({'question_number': q['question_number'], 'subpart': sp.get('subpart'), 'criteria': sp.get('rubric') or ''})
        else:
            out.append({'question_number': q['question_number'], 'subpart': None, 'criteria': q.get('rubric') or ''})
    return out


def plan(db, s3, bucket, root, assignment_id, *, qp_id=None, students=None, all_graded=False,
         persona=None, partial_credit=True, include_edited=False):
    """→ (messages, notes). Raises Refused. `db` has summary_rows(aid, qp) and student_rows(sid, aid, qp)."""
    if not _ID.match(assignment_id or ''):
        raise Refused(f'not a plain assignment id: {assignment_id!r}')
    if assignment_id in MIGRATED:
        raise Refused(f'{assignment_id} is a migrated assignment: use "Start grading" in the app')
    if qp_id is not None and not _ID.match(qp_id):
        raise Refused(f'not a plain question-paper id: {qp_id!r}')
    if persona is not None and persona not in PERSONAS:
        raise Refused(f'persona must be one of {", ".join(PERSONAS)}')
    if bool(students) == bool(all_graded):
        raise Refused('pass either --students or --all-graded')
    qp_id, rubric_file = approved_rubric(s3, bucket, root, assignment_id, qp_id)
    summaries = {r['student_id']: r for r in db.summary_rows(assignment_id, qp_id)}
    wanted = sorted(summaries) if all_graded else students
    for sid in wanted:
        if not _ID.match(sid or ''):
            raise Refused(f'not a plain student id: {sid!r}')

    messages, notes = [], []
    for sid in wanted:
        rows = [r for r in db.student_rows(sid, assignment_id, qp_id) if r.get('type') != 'summary']
        if not rows:
            notes.append(f'{sid}: skipped (no answer rows)')
            continue
        if not include_edited and any(r.get('updated_at') for r in rows):
            notes.append(f'{sid}: skipped (a teacher edited these marks; --include-edited to grade anyway)')
            continue
        summary = summaries.get(sid) or {}
        who = persona or summary.get('persona') or 'balanced'
        messages.append({
            'assignment_id': assignment_id,
            'qp_id': qp_id,
            'student_id': sid,
            'method': rubric_file.get('method'),
            'persona': who,
            'partial_credit': partial_credit,
            'rubric': rubric_payload(rubric_file),
            'rubric_version': rubric_file.get('rubric_version'),
        })
    return messages, notes


class SupabaseRows:
    """Grading rows through the pipeline's own database settings (gradeant_common.grading)."""

    def __init__(self):
        from gradeant_common import grading
        self.grading = grading

    def summary_rows(self, assignment_id, qp_id):
        return self.grading.summary_rows(assignment_id, qp_id)

    def student_rows(self, student_id, assignment_id, qp_id):
        return self.grading.student_rows(student_id, assignment_id=assignment_id, qp_id=qp_id)


def main(argv=None, s3=None, sqs=None, db=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--assignment', required=True)
    ap.add_argument('--qp', help='question-paper id (default: found from the approved rubric file)')
    who = ap.add_mutually_exclusive_group(required=True)
    who.add_argument('--students', help='comma-separated student ids')
    who.add_argument('--all-graded', action='store_true', help='every student with a graded summary')
    ap.add_argument('--persona', choices=PERSONAS, help="default: the student's last persona, else balanced")
    ap.add_argument('--no-partial-credit', action='store_true')
    ap.add_argument('--include-edited', action='store_true', help='also students whose marks a teacher edited')
    ap.add_argument('--bucket', default=os.environ.get('PIPELINE_BUCKET'))
    ap.add_argument('--root', default=os.environ.get('PIPELINE_ROOT', 'Data_warehouse'))
    ap.add_argument('--queue-url', default=os.environ.get('GRADER_QUEUE_URL'))
    ap.add_argument('--region', default=os.environ.get('AWS_REGION', 'eu-north-1'))
    ap.add_argument('--send', action='store_true', help='send the messages (default: dry run)')
    args = ap.parse_args(argv)

    if not args.bucket:
        ap.error('--bucket (or PIPELINE_BUCKET) is required')
    if args.send and not args.queue_url:
        ap.error('--queue-url (or GRADER_QUEUE_URL) is required with --send')
    if s3 is None or (args.send and sqs is None):
        import boto3
        s3 = s3 or boto3.client('s3', region_name=args.region)
        if args.send:
            sqs = sqs or boto3.client('sqs', region_name=args.region)
    db = db or SupabaseRows()

    students = [s.strip() for s in args.students.split(',') if s.strip()] if args.students else None
    try:
        messages, notes = plan(db, s3, args.bucket, args.root, args.assignment, qp_id=args.qp, students=students,
                               all_graded=args.all_graded, persona=args.persona,
                               partial_credit=not args.no_partial_credit, include_edited=args.include_edited)
    except Refused as exc:
        print(f'refused: {exc}', file=sys.stderr)
        return 2

    for note in notes:
        print(note)
    if not messages:
        print('nothing to send')
        return 0
    first = messages[0]
    print(f"rubric: approved v{first['rubric_version']} ({first['method']}), {len(first['rubric'])} questions")
    for m in messages:
        print(f"{m['student_id']}: persona={m['persona']} partial_credit={m['partial_credit']}")
    if not args.send:
        print(f'dry run: nothing sent ({len(messages)} message(s); add --send)')
        return 0
    for m in messages:
        out = sqs.send_message(QueueUrl=args.queue_url, MessageBody=json.dumps(m))
        print(f"sent {m['student_id']}: MessageId={out.get('MessageId')}")
    print('next: the grader logs "grader: regraded" per student. If grades were already published, '
          'publish again in the app so students see the new marks.')
    return 0


if __name__ == '__main__':
    sys.exit(main())
