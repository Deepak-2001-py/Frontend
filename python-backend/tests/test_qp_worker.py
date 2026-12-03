"""QP parse on upload, Group 3: the jsonifier worker parses question papers (functions/jsonifier.py).

S3 and DynamoDB are moto (DATABASE_PROVIDER=dynamodb; the Supabase calls are covered by
test_qp_assignments.py); the model is a fake; PDFs are real (PyMuPDF).
"""
import importlib
import json
import os
import sys

import boto3
import pytest
from moto import mock_aws

pytest.importorskip('fitz')

ROOT = os.path.join(os.path.dirname(__file__), '..')
sys.path[:0] = [os.path.join(ROOT, 'functions'), ROOT, os.path.dirname(__file__)]

import test_pipeline_jsonifier as tj  # noqa: E402  (make_pdf, FakeParseLLM)
from gradeant_common import dynamo, secrets  # noqa: E402
from gradeant_common.pipeline import llm, paths, qp_schema, s3io  # noqa: E402

BUCKET = 'gradeant-pipeline-test'
AID, QP = 'A-1', 'QP-1'
LAYOUT = paths.Layout('Data_warehouse', AID, QP)
SECRET_TEXT = 'Define binding energy.'
REPLY = {'questions': [{'question_number': '1', 'subpart': None, 'question': SECRET_TEXT, 'max_marks': 5, 'confidence': 0.9}]}


class FakeLLM(tj.FakeParseLLM):
    """Answer-sheet calls as in test_pipeline_jsonifier, plus the question-paper call."""

    def __init__(self, qp_replies=(REPLY,), **kw):
        super().__init__(**kw)
        self.qp_replies = list(qp_replies)
        self.qp_calls = 0

    def generate_json(self, prompt, schema, *, pdf_bytes=None, system=None, temperature, max_output_tokens):
        self.qp_calls += 1
        reply = self.qp_replies.pop(0) if len(self.qp_replies) > 1 else self.qp_replies[0]
        if isinstance(reply, Exception):
            raise reply
        return reply if isinstance(reply, str) else json.dumps(reply)


@pytest.fixture(autouse=True)
def env(monkeypatch):
    for k, v in {'AWS_DEFAULT_REGION': 'eu-north-1', 'AWS_ACCESS_KEY_ID': 'x', 'AWS_SECRET_ACCESS_KEY': 'x',
                 'PIPELINE_BUCKET': BUCKET, 'DATABASE_PROVIDER': 'dynamodb', 'AWS_DATA_REGION': 'eu-north-1'}.items():
        monkeypatch.setenv(k, v)
    for k in ('GEMINI_API_KEY', 'GEMINI_API_KEY_ARN', 'PIPELINE_ROOT', 'PIPELINE_BUCKET_REGION', 'ASSIGNMENTS_TABLE',
              'QP_PARSE_MAX_ATTEMPTS', 'QP_PARSE_MAX_BYTES', 'GRADING_TABLE'):
        monkeypatch.delenv(k, raising=False)
    secrets.clear_cache()
    llm.set_client(None)
    with mock_aws():
        boto3.client('s3', region_name='eu-north-1').create_bucket(
            Bucket=BUCKET, CreateBucketConfiguration={'LocationConstraint': 'eu-north-1'})
        boto3.client('dynamodb', region_name='eu-north-1').create_table(
            TableName='GradeAnt_Assignments', BillingMode='PAY_PER_REQUEST',
            KeySchema=[{'AttributeName': 'assignment_id', 'KeyType': 'HASH'}],
            AttributeDefinitions=[{'AttributeName': 'assignment_id', 'AttributeType': 'S'}])
        s3io.reset()
        dynamo.reset()
        yield
        s3io.reset()
        dynamo.reset()
    llm.set_client(None)


@pytest.fixture()
def jsonifier():
    return importlib.reload(importlib.import_module('jsonifier'))


def table():
    return boto3.resource('dynamodb', region_name='eu-north-1').Table('GradeAnt_Assignments')


def assignment(**item):
    table().put_item(Item=dynamo.to_dynamo({'assignment_id': AID, 'qp_id': QP, 'qp_status': 'qp_uploaded', **item}))


def stored():
    return dynamo.from_dynamo(table().get_item(Key={'assignment_id': AID})['Item'])


def upload_qp(text='Q1. Define binding energy. [5 marks]'):
    s3io.s3().put_object(Bucket=BUCKET, Key=LAYOUT.qp_pdf, Body=tj.make_pdf(text))
    return LAYOUT.qp_pdf


def event(key, attempt=1, message_id='m1'):
    out = tj.sqs_event(key, message_id=message_id, bucket=BUCKET)
    out['Records'][0]['attributes'] = {'ApproximateReceiveCount': str(attempt)}
    return out


def keys():
    return set(s3io.list_keys(BUCKET, ''))


OK = {'batchItemFailures': []}
FAILED = {'batchItemFailures': [{'itemIdentifier': 'm1'}]}


def test_qp_upload_parses_and_writes_every_schema_file(jsonifier, capsys):
    assignment()
    fake = FakeLLM()
    llm.set_client(fake)
    assert jsonifier.lambda_handler(event(upload_qp()), None) == OK
    item = stored()
    assert item['qp_status'] == 'qp_parsed' and item['questions_source'] == 'qp_parse'
    assert item['questions'][0]['question'] == SECRET_TEXT and item['questions'][0]['max_marks'] == 5
    assert (item['question_count'], item['total_marks'], item['questions_version']) == (1, 5, 1)
    assert item['qp_schema_complete'] is True and item['qp_source_etag'] and 'qp_parse_error' not in item
    grader = qp_schema.to_grader_schema(qp_schema.validate_parsed(REPLY))
    for has_solution in (False, True):  # both bases: the grader picks one by whether a solution exists
        assert s3io.read_json(BUCKET, LAYOUT.qp_schema_json(has_solution)) == grader
    assert json.loads(s3io.read_text(BUCKET, LAYOUT.qp_schema_answer_txt)) == {
        'questions': [{'question_number': '1', 'reply': ''}]}
    assert SECRET_TEXT not in capsys.readouterr().out  # ids and counts only in the logs


def test_missing_marks_write_a_placeholder_grader_file(jsonifier):
    assignment()
    llm.set_client(FakeLLM(qp_replies=({'questions': [dict(REPLY['questions'][0], max_marks=None)]},)))
    assert jsonifier.lambda_handler(event(upload_qp()), None) == OK
    item = stored()
    assert item['qp_status'] == 'qp_parsed' and item['qp_schema_complete'] is False
    assert 'max_marks' not in item['questions'][0] or item['questions'][0]['max_marks'] is None
    assert s3io.read_json(BUCKET, LAYOUT.qp_schema_json(False)) == {'questions': [], 'status': 'marks_pending'}
    assert s3io.exists(BUCKET, LAYOUT.qp_schema_answer_txt)  # student sheets can still be parsed


def test_duplicate_delivery_does_not_call_the_model_again(jsonifier):
    assignment()
    fake = FakeLLM()
    llm.set_client(fake)
    key = upload_qp()
    assert jsonifier.lambda_handler(event(key), None) == OK
    assert jsonifier.lambda_handler(event(key), None) == OK
    assert fake.qp_calls == 1 and stored()['questions_version'] == 1


def test_reupload_parses_the_new_paper(jsonifier):
    assignment()
    second = {'questions': [dict(REPLY['questions'][0]), {'question_number': '2', 'subpart': None,
                                                         'question': 'State Hooke\'s law.', 'max_marks': 3, 'confidence': 1}]}
    fake = FakeLLM(qp_replies=(REPLY, second))
    llm.set_client(fake)
    assert jsonifier.lambda_handler(event(upload_qp()), None) == OK
    assert jsonifier.lambda_handler(event(upload_qp('Q1 ... Q2. State Hooke\'s law. [3]')), None) == OK
    item = stored()
    assert fake.qp_calls == 2 and item['question_count'] == 2 and item['total_marks'] == 8 and item['questions_version'] == 2


def test_locked_assignment_is_never_overwritten(jsonifier):
    assignment(qp_status='rubric_reviewed', questions=[{'question_number': '1', 'question': 'kept'}])
    fake = FakeLLM()
    llm.set_client(fake)
    before = keys() | {upload_qp()}
    assert jsonifier.lambda_handler(event(LAYOUT.qp_pdf), None) == OK
    assert fake.qp_calls == 0 and keys() == before and stored()['questions'][0]['question'] == 'kept'


def test_unknown_assignment_is_acknowledged(jsonifier):
    fake = FakeLLM()
    llm.set_client(fake)
    assert jsonifier.lambda_handler(event(upload_qp()), None) == OK
    assert fake.qp_calls == 0


def test_model_down_retries_then_records_failure(jsonifier):
    assignment()
    llm.set_client(FakeLLM(qp_replies=(llm.LLMError('503 unavailable'),)))
    blank = paths.Layout('Data_warehouse', AID, QP)
    s3io.s3().put_object(Bucket=BUCKET, Key=blank.qp_pdf, Body=tj.make_pdf(''))  # no text layer to fall back on
    assert jsonifier.lambda_handler(event(blank.qp_pdf, attempt=1), None) == FAILED
    assert stored()['qp_status'] == 'qp_parsing'  # back to the queue, still parsing
    assert jsonifier.lambda_handler(event(blank.qp_pdf, attempt=2), None) == OK  # last attempt: recorded, acknowledged
    item = stored()
    assert item['qp_status'] == 'qp_parse_failed' and item['qp_parse_error']['code'] == 'internal'
    assert not s3io.exists(BUCKET, LAYOUT.qp_schema_json(False))


def test_unreadable_paper_fails_at_once(jsonifier):
    assignment()
    llm.set_client(FakeLLM(qp_replies=('no json here',)))
    assert jsonifier.lambda_handler(event(upload_qp()), None) == OK
    item = stored()
    assert item['qp_status'] == 'qp_parse_failed' and item['qp_parse_error'] == {
        'code': 'unreadable', 'message': "We couldn't read the questions from this PDF."}


def test_too_large_pdf(jsonifier, monkeypatch):
    monkeypatch.setenv('QP_PARSE_MAX_BYTES', '10')
    assignment()
    fake = FakeLLM()
    llm.set_client(fake)
    assert jsonifier.lambda_handler(event(upload_qp()), None) == OK
    assert stored()['qp_parse_error']['code'] == 'too_large' and fake.qp_calls == 0


def test_structure_change_after_student_sheets_is_refused(jsonifier):
    old = [{'question_number': '1', 'subpart': None, 'question': 'Old.', 'max_marks': 5}]
    assignment(qp_status='qp_parsed', questions=old)
    s3io.write_text(BUCKET, LAYOUT.parsed_json('stu-1'), '{}')  # a student sheet was already parsed
    two = {'questions': [dict(REPLY['questions'][0]), dict(REPLY['questions'][0], question_number='2')]}
    llm.set_client(FakeLLM(qp_replies=(two,)))
    assert jsonifier.lambda_handler(event(upload_qp()), None) == OK
    item = stored()
    assert item['qp_parse_error']['code'] == 'structure_locked'
    assert [q['question'] for q in item['questions']] == ['Old.']  # stored questions kept
    assert not s3io.exists(BUCKET, LAYOUT.qp_schema_json(False))
    # Same structure (only text / marks differ) is fine.
    assignment(qp_status='qp_parsed', questions=old)
    llm.set_client(FakeLLM())
    assert jsonifier.lambda_handler(event(upload_qp('Q1. Define binding energy. [5]')), None) == OK
    assert stored()['qp_status'] == 'qp_parsed' and stored()['questions'][0]['question'] == SECRET_TEXT


def test_reparse_job_from_the_api(jsonifier):
    assignment()
    upload_qp()
    llm.set_client(FakeLLM())
    body = {'Records': [{'messageId': 'm1', 'body': json.dumps({'type': 'parse_qp', 'assignment_id': AID, 'qp_id': QP})}]}
    assert jsonifier.lambda_handler(body, None) == OK
    assert stored()['qp_status'] == 'qp_parsed'
    bad = {'Records': [{'messageId': 'm1', 'body': json.dumps({'type': 'parse_qp', 'assignment_id': '../x', 'qp_id': QP})}]}
    assert jsonifier.lambda_handler(bad, None) == FAILED


def test_bad_qp_key_fails_loudly(jsonifier):
    llm.set_client(FakeLLM())
    assert jsonifier.lambda_handler(event('Data_warehouse/teachers/QP_Rubric/A-1__QP-1/QP_pdfs/other.pdf'), None) == FAILED


def test_end_to_end_qp_then_student_sheet_then_grader(jsonifier, monkeypatch):
    """The parser's files are what the rest of the pipeline reads: no hand-seeded schema."""
    monkeypatch.setenv('GRADE_ON_UPLOAD', 'false')
    boto3.client('dynamodb', region_name='eu-north-1').create_table(
        TableName='assignment_grading', BillingMode='PAY_PER_REQUEST',
        KeySchema=[{'AttributeName': 'evaluation_id', 'KeyType': 'HASH'}],
        AttributeDefinitions=[{'AttributeName': n, 'AttributeType': 'S'} for n in ('evaluation_id', 'student_id', 'type')],
        GlobalSecondaryIndexes=[{'IndexName': i, 'KeySchema': [{'AttributeName': k, 'KeyType': 'HASH'}],
                                 'Projection': {'ProjectionType': 'ALL'}}
                                for i, k in (('student_id-index', 'student_id'), ('type-index', 'type'))])
    assignment()
    llm.set_client(FakeLLM())
    assert jsonifier.lambda_handler(event(upload_qp()), None) == OK

    sheet = LAYOUT.original_pdf('stu-7')
    s3io.s3().put_object(Bucket=BUCKET, Key=sheet, Body=tj.make_pdf('1) Binding energy = energy to split a nucleus'))
    assert jsonifier.lambda_handler(event(sheet), None) == OK
    assert s3io.exists(BUCKET, LAYOUT.parsed_json('stu-7'))

    import test_pipeline_grading as tg
    grader = importlib.reload(importlib.import_module('grader'))
    assert grader.lambda_handler(tg.sqs_event(LAYOUT.parsed_json('stu-7'), bucket=BUCKET), None) == OK
    rows = boto3.resource('dynamodb', region_name='eu-north-1').Table('assignment_grading').scan()['Items']
    assert len(rows) == 1
    assert rows[0]['question'] == SECRET_TEXT and rows[0]['max_marks'] == 5 and str(rows[0]['question_number']) == '1'
