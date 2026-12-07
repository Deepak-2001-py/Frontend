"""SQS → S3-event plumbing for the pipeline workers.

Each SQS message body is an S3 event notification. Failed messages are reported through
batchItemFailures (the event source mapping needs ReportBatchItemFailures), so only those
return to the queue; the originals answered 207 and every message was deleted.
"""
import json
from urllib.parse import unquote_plus


def messages(event):
    """(messageId, record) for every SQS record."""
    for record in (event or {}).get('Records') or []:
        yield record.get('messageId') or '', record


def s3_objects(record):
    """[(bucket, key)] in one message. S3's s3:TestEvent → []. A malformed body raises ValueError."""
    try:
        body = json.loads(record['body'])
    except (KeyError, TypeError, ValueError) as exc:
        raise ValueError(f'SQS message body is not JSON: {exc}') from exc
    if not isinstance(body, dict):
        raise ValueError('SQS message body is not an object')
    if body.get('Event') == 's3:TestEvent':
        return []
    try:
        return [(r['s3']['bucket']['name'], unquote_plus(r['s3']['object']['key'])) for r in body['Records']]
    except (KeyError, TypeError) as exc:
        raise ValueError(f'Not an S3 event: {exc}') from exc


REGRADE_KEYS = {'assignment_id', 'qp_id', 'student_id'}


def regrade_job(record):
    """The "Start grading" payload when the message is one (grading: sqs), else None.

    Same body as the asynchronous invoke (pinned by tests/test_grader_contract.py). An S3 event
    has a top-level "Records" list instead, so the two shapes can't be confused.
    """
    try:
        body = json.loads(record['body'])
    except (KeyError, TypeError, ValueError):
        return None  # s3_objects() reports the malformed body
    if isinstance(body, dict) and 'Records' not in body and REGRADE_KEYS <= body.keys():
        return body
    return None


def receive_count(record):
    """How many times SQS has delivered this message (1 on the first try)."""
    try:
        return max(1, int(((record or {}).get('attributes') or {}).get('ApproximateReceiveCount', 1)))
    except (TypeError, ValueError):
        return 1


QP_PARSE_TYPE = 'parse_qp'
SOLUTION_PARSE_TYPE = 'parse_solution'
PIPELINE_JOB_TYPES = (QP_PARSE_TYPE, SOLUTION_PARSE_TYPE)


def pipeline_job(record):
    """{"type": "parse_qp" | "parse_solution", "assignment_id", "qp_id"} (the API's re-read buttons), else None."""
    try:
        body = json.loads(record['body'])
    except (KeyError, TypeError, ValueError):
        return None
    if isinstance(body, dict) and body.get('type') in PIPELINE_JOB_TYPES and 'Records' not in body:
        return body
    return None


def qp_parse_job(record):
    """A parse_qp job only (kept for callers and tests that predate parse_solution)."""
    job = pipeline_job(record)
    return job if job and job['type'] == QP_PARSE_TYPE else None


def batch_response(failed_message_ids):
    return {'batchItemFailures': [{'itemIdentifier': m} for m in failed_message_ids]}
