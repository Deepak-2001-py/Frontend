"""Lambda gradeant-jsonifier (handler jsonifier.lambda_handler). Not behind API Gateway.

Port of lambda_python_files/excute_jsonifier.py + jsonifier.py, plus the question-paper parse
(python-backend/QP_PARSE_PLAN.md). Fed by SQS with S3 events for:

  <root>/students/assignments/<aid>__<qp>/original_pdf/<student>.pdf
      a student's answer sheet: transcribed, segregated by question, converted to the question
      paper's answer schema and written to Parsed_pdfs/JSON/<student>.json once (→ gradeant-grader).
  <root>/teachers/QP_Rubric/<aid>__<qp>/QP_pdfs/<qp>.pdf
      the teacher's question paper: parsed into questions (pipeline.qp_parse), stored on the
      assignment (gradeant_common.assignments) and turned into the schema files the pipeline reads.

and with {"type": "parse_qp", "assignment_id", "qp_id"} bodies (the API's re-parse button).

Returns {"batchItemFailures": [...]}: only failed messages go back to the queue. Anything else
(solutions, parsed files) is acknowledged and skipped; so is an answer sheet that was already parsed
and a question paper whose exact PDF was already parsed (idempotent).

Question-paper failures: an unreadable paper is recorded at once (qp_parse_failed); a transient error
(model or database down) is retried, and the LAST attempt (QP_PARSE_MAX_ATTEMPTS, default 2; keep it
below the queue's maxReceiveCount) records qp_parse_failed instead of failing, so the assignment never
stays "parsing" after its message is dead-lettered.

Settings: PIPELINE_BUCKET, PIPELINE_ROOT, GEMINI_API_KEY(_ARN), GEMINI_MODEL, DATABASE_PROVIDER,
SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY(_ARN), ASSIGNMENTS_TABLE (dynamodb), QP_PARSE_MAX_ATTEMPTS,
QP_PARSE_MAX_BYTES. No answer or question text is logged: ids, counts and error codes only.
"""
from datetime import datetime, timezone

from gradeant_common import assignments
from gradeant_common.config import env_int
from gradeant_common.http import log
from gradeant_common.pipeline import PipelineInputError, jsonify, llm, paths, qp_parse, qp_schema, s3io, sqs

# Short fixed messages shown to the teacher; never model output or PDF text.
QP_ERRORS = {
    'unreadable': "We couldn't read the questions from this PDF.",
    'too_large': 'The question paper PDF is too large to read.',
    'structure_locked': "The new paper's questions don't match the one students have already answered.",
    'internal': 'Reading the question paper failed. Please try again.',
}
# The grader file while some marks are still missing: no questions, so a student sheet that arrives
# early fails and is retried instead of being graded without marks. Confirming the questions (API)
# writes the real file. Overwriting (not deleting) also clears an older paper's file.
MARKS_PENDING = {'questions': [], 'status': 'marks_pending'}


def now_iso():
    return datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z')


def max_attempts():
    return max(1, env_int('QP_PARSE_MAX_ATTEMPTS', 2))


def write_schema_files(bucket, layout, flat):
    """The answer schema (jsonifier) and, when every mark is known, the grader schema under BOTH bases
    (the grader picks QPRubricWithAnswers when a solution PDF exists, QP_Rubric otherwise)."""
    s3io.write_text(bucket, layout.qp_schema_answer_txt, qp_schema.to_answer_schema(flat))
    complete = qp_schema.marks_complete(flat)
    grader = qp_schema.to_grader_schema(flat) if complete else MARKS_PENDING
    for has_solution in (False, True):
        s3io.write_json(bucket, layout.qp_schema_json(has_solution), grader)
    return complete


def _fail(layout, etag, code):
    outcome = assignments.qp_parse_finish(layout.assignment_id, layout.qp_id, etag, {
        'qp_status': 'qp_parse_failed',
        'qp_parse_error': {'code': code, 'message': QP_ERRORS[code]},
        'qp_parse_failed_at': now_iso(),
    })
    log('warning', 'jsonifier: question paper parse failed', assignment_id=layout.assignment_id,
        qp_id=layout.qp_id, code=code, stored=outcome)
    return f'question paper failed ({code})'


def parse_question_paper(bucket, layout, attempt=1):
    """Returns a short outcome string; raises on a transient error that should be retried."""
    try:
        obj = s3io.s3().get_object(Bucket=bucket, Key=layout.qp_pdf)
    except Exception as exc:  # noqa: BLE001
        if getattr(exc, 'response', {}).get('Error', {}).get('Code') in ('NoSuchKey', '404'):
            return 'skipped (question paper PDF is gone)'
        raise
    etag = (obj.get('ETag') or '').strip('"')
    size = obj.get('ContentLength') or 0
    began = assignments.qp_parse_begin(layout.assignment_id, layout.qp_id, etag, now_iso())
    if began['result'] != 'started':
        return f'skipped (question paper {began["result"]})'
    if size > env_int('QP_PARSE_MAX_BYTES', 20 * 1024 * 1024):  # Gemini's inline-PDF limit
        return _fail(layout, etag, 'too_large')

    try:
        flat = qp_parse.parse_pdf(obj['Body'].read(), llm.get_client('parse'))
    except PipelineInputError:
        return _fail(layout, etag, 'unreadable')
    except Exception:
        if attempt >= max_attempts():
            return _fail(layout, etag, 'internal')
        raise

    stored = began.get('questions')
    if stored and qp_schema.structure_key(stored) != qp_schema.structure_key(flat) \
            and assignments.has_parsed_answers(layout, bucket):
        # extract_qa_pairs matches answers by position: a different structure would mis-grade them.
        return _fail(layout, etag, 'structure_locked')

    try:
        complete = write_schema_files(bucket, layout, flat)  # files first: whoever sees qp_parsed sees them
        stamp = now_iso()
        outcome = assignments.qp_parse_finish(layout.assignment_id, layout.qp_id, etag, {
            'qp_status': 'qp_parsed',
            'questions': flat,
            'questions_source': 'qp_parse',
            'question_count': len(flat),
            'total_marks': qp_schema.total_marks(flat),
            'qp_parsed_at': stamp,
            'qp_parse_model': llm.model_name(),
            'qp_schema_written_at': stamp,
            'qp_schema_complete': complete,
        }, ['qp_parse_error', 'qp_parse_failed_at'])
    except Exception:
        if attempt >= max_attempts():
            return _fail(layout, etag, 'internal')
        raise
    log('info', 'jsonifier: question paper parsed', assignment_id=layout.assignment_id, qp_id=layout.qp_id,
        questions=len(flat), marks_complete=complete, stored=outcome)
    return 'question paper parsed' if outcome == 'applied' else 'skipped (question paper replaced meanwhile)'


def parse_upload(bucket, key, attempt=1):
    """Returns a short outcome string; raises on anything that should be retried."""
    s3io.check_bucket(bucket)
    if '/QP_pdfs/' in key and key.lower().endswith('.pdf'):
        return parse_question_paper(bucket, paths.parse_qp_key(key), attempt)
    if '/original_pdf/' not in key or not key.lower().endswith('.pdf'):
        return 'skipped (not a student answer sheet)'
    layout, kind, student_id = paths.parse_student_key(key)
    if kind != 'original_pdf':
        return 'skipped (not a student answer sheet)'
    if s3io.exists(bucket, layout.parsed_json(student_id)):
        return 'skipped (already parsed)'
    out = jsonify.process(bucket, layout, student_id, s3io.read_bytes(bucket, key), llm.get_client('parse'))
    log('info', 'jsonifier: answer sheet parsed', assignment_id=layout.assignment_id, qp_id=layout.qp_id,
        student_id=student_id, output=out)
    return 'parsed'


def run_qp_job(job, attempt=1):
    """The re-parse button: same work as a fresh upload of the stored PDF (ids validated, never trusted)."""
    aid, qp_id = job.get('assignment_id'), job.get('qp_id')
    if not paths.valid_id(aid) or not paths.valid_id(qp_id):
        raise PipelineInputError('parse_qp job needs plain assignment_id and qp_id')
    return parse_question_paper(paths.pipeline_bucket(), paths.Layout(paths.pipeline_root(), aid, qp_id), attempt)


def lambda_handler(event, context):
    request_id = getattr(context, 'aws_request_id', 'local')
    if not isinstance(event, dict) or 'Records' not in event:
        raise ValueError('unsupported event shape')
    failures = []
    for message_id, record in sqs.messages(event):
        attempt = sqs.receive_count(record)
        try:
            job = sqs.qp_parse_job(record)
            if job is not None:
                outcome = run_qp_job(job, attempt)
                log('info', 'jsonifier: ' + outcome, messageId=message_id, requestId=request_id)
                continue
            for bucket, key in sqs.s3_objects(record):
                outcome = parse_upload(bucket, key, attempt)
                if outcome.startswith(('skipped', 'question paper')):
                    log('info', 'jsonifier: ' + outcome, key=key, messageId=message_id, requestId=request_id)
        except Exception as exc:  # noqa: BLE001 — every failure goes back to the queue, then the DLQ
            log('error', 'jsonifier: message failed', messageId=message_id, requestId=request_id,
                error=type(exc).__name__, detail=str(exc)[:500], attempt=attempt)
            failures.append(message_id)
    return sqs.batch_response(failures)
