"""One-off (QP_PARSE_PLAN.md Group 6): ask the jsonifier to read an already-uploaded question paper
again, for assignments created before QP parse on upload was deployed (e.g. A-578776feb0).

It sends the same {"type": "parse_qp", "assignment_id", "qp_id"} message as the API's "Try again"
button (backend/src/aws/sqs.js sendQpParse). The worker (functions/jsonifier.py run_qp_job) stays the
authority: it only parses while the assignment is still in question review and its qp_id matches,
so a locked or graded assignment is left alone even if this tool is pointed at it.

    python tools/reparse_qp.py --assignment A-578776feb0                 # dry run: checks, sends nothing
    python tools/reparse_qp.py --assignment A-578776feb0 --send          # sends one message

Run it only AFTER Group 7 (new jsonifier zip + layer deployed, Supabase 004/005 applied): the old
jsonifier doesn't know parse_qp messages.

Settings (flags win over env): --bucket / PIPELINE_BUCKET, --root / PIPELINE_ROOT (Data_warehouse),
--queue-url / QP_PARSE_QUEUE_URL (the jsonifier queue), --region / AWS_REGION (eu-north-1).
Needs AWS credentials with s3:ListBucket + s3:GetObject (HEAD) on the bucket and sqs:SendMessage
on the jsonifier queue. --qp is optional: it is found from the uploaded PDF's folder.

Migrated assignments (ass_123, ASG01, assignment_3, assignments_4) are refused: their questions come
from the students' grading rows and must not be replaced by a parse.
"""
import argparse
import json
import os
import re
import sys

MIGRATED = frozenset({'ass_123', 'ASG01', 'assignment_3', 'assignments_4'})
_ID = re.compile(r'^[A-Za-z0-9._-]{1,200}$')  # gradeant_common.pipeline.paths.valid_id
QP_PARSE_TYPE = 'parse_qp'                     # gradeant_common.pipeline.sqs.QP_PARSE_TYPE


class Refused(Exception):
    """A check failed; nothing was sent."""


def qp_folder_prefix(root, assignment_id):
    return f'{root}/teachers/QP_Rubric/{assignment_id}__'


def qp_pdf_key(root, assignment_id, qp_id):
    return f'{root}/teachers/QP_Rubric/{assignment_id}__{qp_id}/QP_pdfs/{qp_id}.pdf'


def find_qp_ids(s3, bucket, root, assignment_id):
    """Question-paper ids that have an uploaded PDF for this assignment (normally exactly one)."""
    prefix = qp_folder_prefix(root, assignment_id)
    found, token = set(), None
    while True:
        kwargs = {'Bucket': bucket, 'Prefix': prefix}
        if token:
            kwargs['ContinuationToken'] = token
        page = s3.list_objects_v2(**kwargs)
        for obj in page.get('Contents', []):
            rest = obj['Key'][len(prefix):]                      # '<qp>/QP_pdfs/<qp>.pdf'
            parts = rest.split('/')
            if len(parts) == 3 and parts[1] == 'QP_pdfs' and parts[2] == f'{parts[0]}.pdf':
                found.add(parts[0])
        token = page.get('NextContinuationToken')
        if not page.get('IsTruncated') or not token:
            return sorted(found)


def plan(s3, bucket, root, assignment_id, qp_id=None):
    """Checks everything; returns the message body to send. Raises Refused."""
    if not _ID.match(assignment_id or ''):
        raise Refused(f'not a plain assignment id: {assignment_id!r}')
    if assignment_id in MIGRATED:
        raise Refused(f'{assignment_id} is a migrated assignment: its questions come from grading rows')
    if qp_id is None:
        ids = find_qp_ids(s3, bucket, root, assignment_id)
        if not ids:
            raise Refused(f'no question paper PDF uploaded under {qp_folder_prefix(root, assignment_id)}')
        if len(ids) > 1:
            raise Refused(f'several question papers found ({", ".join(ids)}); pass --qp')
        qp_id = ids[0]
    if not _ID.match(qp_id):
        raise Refused(f'not a plain question-paper id: {qp_id!r}')
    key = qp_pdf_key(root, assignment_id, qp_id)
    try:
        head = s3.head_object(Bucket=bucket, Key=key)
    except Exception as exc:  # noqa: BLE001
        code = getattr(exc, 'response', {}).get('Error', {}).get('Code')
        if code in ('404', 'NoSuchKey', 'NotFound'):
            raise Refused(f'question paper PDF not found: s3://{bucket}/{key}') from None
        raise
    return {'type': QP_PARSE_TYPE, 'assignment_id': assignment_id, 'qp_id': qp_id}, key, head.get('ContentLength')


def main(argv=None, s3=None, sqs=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--assignment', required=True)
    ap.add_argument('--qp', help='question-paper id (default: found from the uploaded PDF)')
    ap.add_argument('--bucket', default=os.environ.get('PIPELINE_BUCKET'))
    ap.add_argument('--root', default=os.environ.get('PIPELINE_ROOT', 'Data_warehouse'))
    ap.add_argument('--queue-url', default=os.environ.get('QP_PARSE_QUEUE_URL'))
    ap.add_argument('--region', default=os.environ.get('AWS_REGION', 'eu-north-1'))
    ap.add_argument('--send', action='store_true', help='send the message (default: dry run)')
    args = ap.parse_args(argv)

    if not args.bucket:
        ap.error('--bucket (or PIPELINE_BUCKET) is required')
    if args.send and not args.queue_url:
        ap.error('--queue-url (or QP_PARSE_QUEUE_URL) is required with --send')

    if s3 is None or (args.send and sqs is None):
        import boto3
        s3 = s3 or boto3.client('s3', region_name=args.region)
        if args.send:
            sqs = sqs or boto3.client('sqs', region_name=args.region)

    try:
        body, key, size = plan(s3, args.bucket, args.root, args.assignment, args.qp)
    except Refused as exc:
        print(f'refused: {exc}', file=sys.stderr)
        return 2

    print(f'question paper: s3://{args.bucket}/{key} ({size} bytes)')
    print(f'message: {json.dumps(body)}')
    if not args.send:
        print('dry run: nothing sent (add --send)')
        return 0
    out = sqs.send_message(QueueUrl=args.queue_url, MessageBody=json.dumps(body))
    print(f'sent: MessageId={out.get("MessageId")}')
    print('next: the jsonifier logs "question paper parsed questions=N"; the Review step shows the questions.')
    return 0


if __name__ == '__main__':
    sys.exit(main())
