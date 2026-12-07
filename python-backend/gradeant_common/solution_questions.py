"""Answer keys on the API side (SOLUTION_PARSE_PLAN.md §1.5, Group 5).

Twin of backend/src/services/workflow/{context.js solutionState, solutionSchema.js writeRubricFiles /
writePendingRubric / solutionKey} and backend/src/aws/sqs.js sendSolutionParse, used by
functions/workflow.py. Like qp_questions.py, these Python API functions run only in the all-AWS
deployment (DynamoDB); the hybrid deployment uses the Node API on Render.
"""
import datetime
import json

from .config import env, env_int
from .pipeline import solution_schema
from .qp_questions import _parse_time, pipeline_layout

TIMEOUT_ERROR = {'code': 'timeout', 'message': 'Reading the answer key took too long. Please try again.'}


def solution_state(item):
    """{'solution_status', 'solution_parse_error'}: a read still running after QP_PARSE_STALE_MINUTES reads as failed."""
    status = item.get('solution_status')
    error = item.get('solution_parse_error')
    if status == 'solution_parsing':
        times = [t for t in (_parse_time(item.get('solution_parse_started_at')),
                             _parse_time(item.get('solution_parse_requested_at'))) if t]
        if times:
            age = datetime.datetime.now(datetime.timezone.utc) - max(times)
            if age.total_seconds() > env_int('QP_PARSE_STALE_MINUTES', 15) * 60:
                status, error = 'solution_parse_failed', TIMEOUT_ERROR
    return {'solution_status': status, 'solution_parse_error': error if status == 'solution_parse_failed' else None}


def _layout(item):
    where = pipeline_layout()
    if not where:
        return None
    from .pipeline import paths
    bucket, root = where
    return bucket, paths.Layout(root, item['assignment_id'], item['qp_id'])


def _write_both(item, body):
    found = _layout(item)
    if not found:
        return False
    from .pipeline import s3io
    bucket, layout = found
    for has_solution in (False, True):  # QP_Rubric, then QPRubricWithAnswers (same order as Node)
        s3io.write_json(bucket, layout.rubric_json(has_solution), body)
    return True


def write_rubric_files(item, questions, rubric, *, version, method):
    """The approved rubric for the grader; migrated papers (no stored questions) get none. → written?"""
    if not questions:
        return False
    return _write_both(item, solution_schema.to_rubric_json(questions, rubric, version=version, method=method))


def write_pending_rubric(item):
    """After a method change: the grader ignores a "pending" file, so the old approval is never used."""
    return _write_both(item, solution_schema.PENDING_RUBRIC)


def solution_pdf_exists(item):
    found = _layout(item)
    if not found:
        return True
    from .pipeline import s3io
    bucket, layout = found
    return s3io.exists(bucket, layout.solution_pdf)


def send_solution_parse(assignment_id, qp_id):
    """{"type": "parse_solution", ...} to the jsonifier queue (functions/jsonifier.py run_solution_job)."""
    import boto3
    from . import config
    body = json.dumps({'type': 'parse_solution', 'assignment_id': assignment_id, 'qp_id': qp_id})
    boto3.client('sqs', region_name=config.data_region()).send_message(QueueUrl=env('QP_PARSE_QUEUE_URL'), MessageBody=body)
