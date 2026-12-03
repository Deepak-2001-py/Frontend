"""Parsed question papers on the API side (python-backend/QP_PARSE_PLAN.md, Group 4).

Twin of backend/src/services/workflow/{context.js qpState/storedQuestions, qpSchema.js, assignments.js}
and backend/src/aws/sqs.js sendQpParse, used by functions/workflow.py and functions/corrections.py.
The stored list (assignments item.questions, written by the jsonifier) is the source of truth; the
schema files are rewritten from it on every teacher edit and on confirm (D2).

These Python API functions run only in the all-AWS deployment (DynamoDB). The hybrid deployment uses
the Node API on Render with Supabase; nothing here is deployed there.
"""
import datetime
import json

from .config import env, env_int
from .pipeline import qp_schema

PARSEABLE = ('qp_uploaded', 'qp_parsing', 'qp_parsed', 'qp_parse_failed')
TIMEOUT_ERROR = {'code': 'timeout', 'message': 'Reading the question paper took too long. Please try again.'}


def stored_questions(item):
    """The parsed paper stored on the assignment, in the API's shape, or None (migrated papers)."""
    qs = (item or {}).get('questions')
    if not isinstance(qs, list) or not qs:
        return None
    return [{
        'question_number': q.get('question_number'),
        'subpart': q.get('subpart'),
        'question': q.get('question'),
        'max_marks': q.get('max_marks'),
        'ocr_confidence': q.get('ocr_confidence'),
        'question_reviewed': bool(q.get('question_reviewed_at')),
    } for q in qs]


def _parse_time(value):
    try:
        t = datetime.datetime.fromisoformat(str(value).replace('Z', '+00:00'))
    except (TypeError, ValueError):
        return None
    return t if t.tzinfo else t.replace(tzinfo=datetime.timezone.utc)


def qp_state(item, has_questions=False):
    """{'qp_status', 'qp_parse_error'}: a parse still running after QP_PARSE_STALE_MINUTES reads as failed."""
    status = item.get('qp_status', 'qp_uploaded')
    error = item.get('qp_parse_error')
    if status == 'qp_parsing':
        times = [t for t in (_parse_time(item.get('qp_parse_started_at')), _parse_time(item.get('qp_parse_requested_at'))) if t]
        if times:
            age = datetime.datetime.now(datetime.timezone.utc) - max(times)
            if age.total_seconds() > env_int('QP_PARSE_STALE_MINUTES', 15) * 60:
                status, error = 'qp_parse_failed', TIMEOUT_ERROR
    if has_questions and status in ('upload_requested', 'qp_uploaded'):
        status = 'qp_parsed'
    return {'qp_status': status, 'qp_parse_error': error if status == 'qp_parse_failed' else None}


def missing_for_confirm(stored):
    def label(q):
        return f"Q{q.get('question_number')}{q.get('subpart') or ''}"
    no_text = [label(q) for q in stored if not str(q.get('question') or '').strip()]
    no_marks = [label(q) for q in stored
                if not (isinstance(q.get('max_marks'), (int, float)) and not isinstance(q.get('max_marks'), bool) and q['max_marks'] > 0)]
    parts = []
    if no_text:
        parts.append(f"add the text of {', '.join(no_text)}")
    if no_marks:
        parts.append(f"add marks for {', '.join(no_marks)}")
    return f"Before confirming, {' and '.join(parts)}." if parts else None


def pipeline_layout():
    """(bucket, root) when the uploads use the pipeline layout, else None (nothing to write)."""
    bucket = env('PIPELINE_BUCKET')
    if not bucket or env('UPLOAD_LAYOUT', 'template') != 'pipeline':
        return None
    return bucket, env('PIPELINE_ROOT', 'Data_warehouse')


def write_schema_files(item, flat):
    """→ {'written': bool, 'complete': bool}. Same files and content as the jsonifier writes."""
    complete = qp_schema.marks_complete(flat)
    where = pipeline_layout()
    if not where:
        return {'written': False, 'complete': complete}
    from .pipeline import paths, s3io  # boto3 S3 only when actually writing
    bucket, root = where
    layout = paths.Layout(root, item['assignment_id'], item['qp_id'])
    s3io.write_text(bucket, layout.qp_schema_answer_txt, qp_schema.to_answer_schema(flat))
    grader = qp_schema.to_grader_schema(flat) if complete else {'questions': [], 'status': 'marks_pending'}
    for has_solution in (False, True):
        s3io.write_json(bucket, layout.qp_schema_json(has_solution), grader)
    return {'written': True, 'complete': complete}


def qp_pdf_exists(item):
    where = pipeline_layout()
    if not where:
        return True
    from .pipeline import paths, s3io
    bucket, root = where
    return s3io.exists(bucket, paths.Layout(root, item['assignment_id'], item['qp_id']).qp_pdf)


def reparse_available():
    return env('QP_PARSE_DRIVER', 'log') == 'sqs' and bool(env('QP_PARSE_QUEUE_URL'))


def send_qp_parse(assignment_id, qp_id):
    """{"type": "parse_qp", ...} to the jsonifier queue (functions/jsonifier.py run_qp_job)."""
    import boto3
    from . import config
    body = json.dumps({'type': 'parse_qp', 'assignment_id': assignment_id, 'qp_id': qp_id})
    boto3.client('sqs', region_name=config.data_region()).send_message(QueueUrl=env('QP_PARSE_QUEUE_URL'), MessageBody=body)
