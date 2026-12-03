"""QP parse on upload, Group 2: gradeant_common.assignments on both stores.

DynamoDB (moto) runs the same scenarios as backend/test/qpParseSql.test.js runs against the SQL
functions in backend/sql/004_qp_parse.sql, so both stores behave the same. Supabase is checked at
the HTTP level (RPC names, arguments, 4xx vs 5xx), with httpx2.MockTransport.
"""
import json
import os
import sys

import boto3
import httpx2
import pytest
from moto import mock_aws

ROOT = os.path.join(os.path.dirname(__file__), '..')
sys.path[:0] = [ROOT]

from gradeant_common import assignments, dynamo, pg_rest, secrets  # noqa: E402
from gradeant_common.pipeline import paths, s3io  # noqa: E402

BUCKET = 'gradeant-pipeline-test'
NOW = '2026-12-01T10:00:00Z'
QUESTIONS = [{'question_number': '1', 'subpart': None, 'question': 'Define binding energy.', 'max_marks': 5}]


@pytest.fixture()
def ddb(monkeypatch):
    for k, v in {'AWS_DEFAULT_REGION': 'eu-north-1', 'AWS_ACCESS_KEY_ID': 'x', 'AWS_SECRET_ACCESS_KEY': 'x',
                 'DATABASE_PROVIDER': 'dynamodb', 'AWS_DATA_REGION': 'eu-north-1'}.items():
        monkeypatch.setenv(k, v)
    monkeypatch.delenv('ASSIGNMENTS_TABLE', raising=False)
    with mock_aws():
        dynamo.reset()
        boto3.client('dynamodb', region_name='eu-north-1').create_table(
            TableName='GradeAnt_Assignments', BillingMode='PAY_PER_REQUEST',
            KeySchema=[{'AttributeName': 'assignment_id', 'KeyType': 'HASH'}],
            AttributeDefinitions=[{'AttributeName': 'assignment_id', 'AttributeType': 'S'}])
        table = boto3.resource('dynamodb', region_name='eu-north-1').Table('GradeAnt_Assignments')
        yield table
        dynamo.reset()


def put(table, aid, **item):
    table.put_item(Item=dynamo.to_dynamo({'assignment_id': aid, **item}))


def get(table, aid):
    return dynamo.from_dynamo(table.get_item(Key={'assignment_id': aid})['Item'])


# --- DynamoDB: same scenarios as the SQL test ------------------------------------

def test_ddb_begin_finish_duplicate_and_reparse(ddb):
    put(ddb, 'A-1', qp_id='QP-1', qp_status='qp_uploaded', qp_parse_error={'code': 'x'}, title='HW')
    assert assignments.qp_parse_begin('A-1', 'QP-1', 'e1', NOW) == {'result': 'started', 'questions': None}
    item = get(ddb, 'A-1')
    assert (item['qp_status'], item['qp_source_etag'], item['qp_parse_started_at']) == ('qp_parsing', 'e1', NOW)
    assert 'qp_parse_error' not in item

    assert assignments.qp_parse_finish('A-1', 'QP-1', 'e1', {'qp_status': 'qp_parsed', 'questions': QUESTIONS},
                                       ['qp_parse_error']) == 'applied'
    item = get(ddb, 'A-1')
    assert item['qp_status'] == 'qp_parsed' and item['questions_version'] == 1 and item['title'] == 'HW'
    assert item['questions'][0]['question'] == 'Define binding energy.'

    assert assignments.qp_parse_begin('A-1', 'QP-1', 'e1', NOW) == {'result': 'duplicate', 'questions': None}
    started = assignments.qp_parse_begin('A-1', 'QP-1', 'e2', NOW)
    assert started['result'] == 'started' and started['questions'][0]['max_marks'] == 5
    assert assignments.qp_parse_finish('A-1', 'QP-1', 'e2', {'qp_status': 'qp_parsed', 'questions': QUESTIONS}) == 'applied'
    assert get(ddb, 'A-1')['questions_version'] == 2


def test_ddb_newer_upload_wins(ddb):
    put(ddb, 'A-2', qp_id='QP-2', qp_status='qp_uploaded')
    assignments.qp_parse_begin('A-2', 'QP-2', 'old', NOW)
    assignments.qp_parse_begin('A-2', 'QP-2', 'new', NOW)
    assert assignments.qp_parse_finish('A-2', 'QP-2', 'old', {'qp_status': 'qp_parsed', 'questions': QUESTIONS}) == 'stale'
    assert get(ddb, 'A-2')['qp_status'] == 'qp_parsing' and 'questions' not in get(ddb, 'A-2')
    assert assignments.qp_parse_finish('A-2', 'QP-2', 'new', {'qp_status': 'qp_parse_failed',
                                                              'qp_parse_error': {'code': 'unreadable'}}) == 'applied'
    failed = get(ddb, 'A-2')
    assert failed['qp_status'] == 'qp_parse_failed' and 'questions_version' not in failed
    assert assignments.qp_parse_begin('A-2', 'QP-2', 'new', NOW)['result'] == 'started'


def test_ddb_locked_missing_wrong_qp(ddb):
    put(ddb, 'A-3', qp_id='QP-3', qp_status='rubric_reviewed', questions=QUESTIONS)
    assert assignments.qp_parse_begin('A-3', 'QP-3', 'e', NOW)['result'] == 'locked'
    assert get(ddb, 'A-3')['qp_status'] == 'rubric_reviewed'
    assert assignments.qp_parse_finish('A-3', 'QP-3', 'e', {'qp_status': 'qp_parsed'}) == 'stale'
    assert assignments.qp_parse_begin('A-nope', 'QP-3', 'e', NOW)['result'] == 'missing'
    put(ddb, 'A-4', qp_id='QP-4', qp_status='qp_uploaded')
    assert assignments.qp_parse_begin('A-4', 'QP-other', 'e', NOW)['result'] == 'missing'
    assert get(ddb, 'A-4')['qp_status'] == 'qp_uploaded'


def test_ddb_no_status_yet_and_lost_race(ddb, monkeypatch):
    put(ddb, 'A-5', qp_id='QP-5')
    assert assignments.qp_parse_begin('A-5', 'QP-5', 'e', NOW)['result'] == 'started'
    # The teacher moves on between our read and our write: the condition refuses it.
    put(ddb, 'A-6', qp_id='QP-6', qp_status='qp_uploaded')
    real_get = ddb.get_item

    def stale_get(**kwargs):
        out = real_get(**kwargs)
        ddb.update_item(Key={'assignment_id': 'A-6'}, UpdateExpression='SET qp_status = :s',
                        ExpressionAttributeValues={':s': 'rubric_generating'})
        return out
    monkeypatch.setattr(assignments, '_table', lambda: type('T', (), {'get_item': staticmethod(stale_get),
                                                                     'update_item': staticmethod(ddb.update_item)})())
    assert assignments.qp_parse_begin('A-6', 'QP-6', 'e', NOW)['result'] == 'locked'
    assert get(ddb, 'A-6')['qp_status'] == 'rubric_generating'


def test_ddb_float_marks_and_remove_not_clashing_with_set(ddb):
    put(ddb, 'A-7', qp_id='QP-7', qp_status='qp_uploaded')
    assignments.qp_parse_begin('A-7', 'QP-7', 'e', NOW)
    qs = [dict(QUESTIONS[0], max_marks=2.5, ocr_confidence=0.91)]
    assert assignments.qp_parse_finish('A-7', 'QP-7', 'e', {'qp_status': 'qp_parsed', 'questions': qs, 'qp_parse_error': None},
                                       ['qp_parse_error']) == 'applied'
    assert get(ddb, 'A-7')['questions'][0]['max_marks'] == 2.5


# --- Supabase: PostgREST RPC -------------------------------------------------------

@pytest.fixture()
def supa(monkeypatch):
    for k, v in {'DATABASE_PROVIDER': 'supabase', 'SUPABASE_URL': 'https://p.supabase.co',
                 'SUPABASE_SERVICE_ROLE_KEY': 'k'}.items():
        monkeypatch.setenv(k, v)
    monkeypatch.delenv('SUPABASE_SERVICE_ROLE_KEY_ARN', raising=False)
    monkeypatch.setattr(pg_rest.time, 'sleep', lambda s: None)
    secrets.clear_cache()
    calls, answers = [], []

    def handler(request):
        calls.append((request.url.path, json.loads(request.content or b'null')))
        status, body = answers.pop(0)
        return httpx2.Response(status, json=body)
    pg_rest.set_transport(httpx2.MockTransport(handler))
    yield calls, answers
    pg_rest.set_transport(None)


def test_supabase_begin_and_finish_rpc(supa):
    calls, answers = supa
    answers += [(200, {'result': 'started', 'questions': QUESTIONS}), (200, 'applied')]
    assert assignments.qp_parse_begin('A-1', 'QP-1', 'e1', NOW) == {'result': 'started', 'questions': QUESTIONS}
    assert assignments.qp_parse_finish('A-1', 'QP-1', 'e1', {'qp_status': 'qp_parsed'}, ('qp_parse_error',)) == 'applied'
    assert calls == [
        ('/rest/v1/rpc/assignment_qp_parse_begin', {'p_assignment_id': 'A-1', 'p_qp_id': 'QP-1', 'p_etag': 'e1', 'p_now': NOW}),
        ('/rest/v1/rpc/assignment_qp_parse_finish', {'p_assignment_id': 'A-1', 'p_qp_id': 'QP-1', 'p_etag': 'e1',
                                                     'p_set': {'qp_status': 'qp_parsed'}, 'p_remove': ['qp_parse_error']}),
    ]


def test_supabase_5xx_retried_4xx_raised(supa):
    calls, answers = supa
    answers += [(503, {}), (200, {'result': 'missing'})]
    assert assignments.qp_parse_begin('A', 'Q', 'e', NOW) == {'result': 'missing', 'questions': None}
    answers += [(403, {'message': 'permission denied'})]
    with pytest.raises(pg_rest.PgRestError) as err:
        assignments.qp_parse_finish('A', 'Q', 'e', {})
    assert err.value.status == 403 and len(calls) == 3


def test_supabase_never_touches_dynamodb(supa, monkeypatch):
    calls, answers = supa
    answers += [(200, {'result': 'locked'})]
    monkeypatch.setattr(assignments, '_table', lambda: pytest.fail('DynamoDB used on supabase'))
    assert assignments.qp_parse_begin('A', 'Q', 'e', NOW)['result'] == 'locked'


# --- has_parsed_answers --------------------------------------------------------------

def test_has_parsed_answers(monkeypatch):
    for k, v in {'AWS_DEFAULT_REGION': 'eu-north-1', 'AWS_ACCESS_KEY_ID': 'x', 'AWS_SECRET_ACCESS_KEY': 'x'}.items():
        monkeypatch.setenv(k, v)
    with mock_aws():
        s3io.reset()
        boto3.client('s3', region_name='eu-north-1').create_bucket(
            Bucket=BUCKET, CreateBucketConfiguration={'LocationConstraint': 'eu-north-1'})
        layout = paths.Layout('Data_warehouse', 'A1', 'QP1')
        assert assignments.has_parsed_answers(layout, BUCKET) is False
        s3io.write_text(BUCKET, layout.parsed_text('s1'), 'not JSON yet')  # an earlier stage does not count
        assert assignments.has_parsed_answers(layout, BUCKET) is False
        s3io.write_text(BUCKET, layout.parsed_json('s1'), '{}')
        assert assignments.has_parsed_answers(layout, BUCKET) is True
        assert assignments.has_parsed_answers(paths.Layout('Data_warehouse', 'A1', 'QP2'), BUCKET) is False
        s3io.reset()
