"""QP parse on upload, Group 4: the Python API twins (functions/workflow.py, functions/corrections.py).

Same scenarios as backend/test/qpQuestions.test.js. These functions run only in the all-AWS deployment
(DynamoDB); the hybrid deployment uses the Node API with Supabase.
"""
import datetime
import json
import os
import sys
import time

import boto3
import jwt
import pytest
from moto import mock_aws

HERE = os.path.dirname(__file__)
sys.path[:0] = [os.path.join(HERE, '..', 'functions'), os.path.join(HERE, '..'), HERE]

import test_workflow as tw  # noqa: E402  (tables, users, call)
from gradeant_common import dynamo  # noqa: E402
from gradeant_common.pipeline import paths, qp_schema, s3io  # noqa: E402

FIXTURE = json.load(open(os.path.join(HERE, 'fixtures', 'qp_schema', 'mixed.json'), encoding='utf-8'))
PARSED = FIXTURE['flat']
BUCKET = 'gradeant-pipeline-test'


def ago(minutes):
    return (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(minutes=minutes)).isoformat()


@pytest.fixture()
def api(monkeypatch):
    for k, v in {'UPLOAD_LAYOUT': 'pipeline', 'PIPELINE_BUCKET': BUCKET, 'PIPELINE_ROOT': 'Data_warehouse',
                 'QP_PARSE_DRIVER': 'sqs', 'QP_PARSE_QUEUE_URL': 'https://sqs.us-east-1.amazonaws.com/1/jsonifier',
                 'AWS_DATA_REGION': 'us-east-1'}.items():
        monkeypatch.setenv(k, v)
    monkeypatch.delenv('APP_ENV', raising=False)
    monkeypatch.delenv('DATABASE_PROVIDER', raising=False)
    with mock_aws():
        dynamo.reset()
        s3io.reset()
        ddb = boto3.resource('dynamodb', region_name='us-east-1')
        tw._tables(ddb)
        for u in tw.USERS:
            ddb.Table('Users').put_item(Item=u)
        boto3.client('s3', region_name='us-east-1').create_bucket(Bucket=BUCKET)
        queue = boto3.client('sqs', region_name='us-east-1').create_queue(QueueName='jsonifier')['QueueUrl']
        monkeypatch.setenv('QP_PARSE_QUEUE_URL', queue)
        for mod in ('workflow', 'corrections'):
            sys.modules.pop(mod, None)
        import corrections
        import workflow
        yield {'ddb': ddb, 'wf': workflow, 'corr': corrections, 'queue': queue}
        dynamo.reset()
        s3io.reset()


def put(api, aid, **item):
    base = {'assignment_id': aid, 'qp_id': f'QP-{aid}', 'teacher_id': 'T1', 'title': 'HW', 'class_name': 'PHY-204',
            'content_status': 'published', 'qp_status': 'qp_parsed', 'questions': PARSED, 'questions_source': 'qp_parse',
            'questions_version': 1}
    base.update(item)
    api['ddb'].Table('GradeAnt_Assignments').put_item(Item=dynamo.to_dynamo({k: v for k, v in base.items() if v is not None}))
    return {'assignment_id': aid, 'qp_id': f'QP-{aid}'}


def stored(api, aid):
    return dynamo.from_dynamo(api['ddb'].Table('GradeAnt_Assignments').get_item(Key={'assignment_id': aid})['Item'])


def wf(api, op, user='t@x.edu', **payload):
    return tw.call(api['wf'], user, op, **payload)


def corr(api, op, user='t@x.edu', **payload):
    u = next(x for x in tw.USERS if x['email'] == user)
    token = jwt.encode({'email': u['email'], 'user_id': u['user_id'], 'exp': int(time.time()) + 600}, tw.SECRET, algorithm='HS256')
    res = api['corr'].lambda_handler({'httpMethod': 'POST', 'requestContext': {}, 'headers': {'Authorization': f'Bearer {token}'},
                                      'body': json.dumps({'operation': op, **payload})}, None)
    return res['statusCode'], json.loads(res['body'])


def test_stored_questions_first(api):
    a = put(api, 'A-read')
    code, body = wf(api, 'getParsedQuestions', assignment_id=a['assignment_id'])
    assert code == 200 and body['qp_status'] == 'qp_parsed' and body['source'] == 'qp_parse'
    assert len(body['questions']) == 4 and body['paper_total'] == 12 and body['marks_complete'] is False
    assert body['reparse_available'] is True and body['editable_structure'] is False
    assert body['questions'][1] == {'question_number': '2', 'subpart': 'a', 'question': "State Hooke's law.", 'max_marks': 3,
                                    'ocr_confidence': 1, 'question_reviewed': False}
    code, review = corr(api, 'getQuestionsForCorrection', **a)
    assert code == 200 and len(review['questions']) == 4
    code, view = wf(api, 'getAssignment', assignment_id=a['assignment_id'])
    assert 'questions' not in view and view['question_count'] == 4 and view['total_marks'] == 12
    assert corr(api, 'getQuestionsForCorrection', user='t2@x.edu', **a)[0] == 403


def test_stale_and_failed(api):
    a = put(api, 'A-stale', qp_status='qp_parsing', questions=None, qp_parse_started_at=ago(20))
    body = wf(api, 'getParsedQuestions', assignment_id=a['assignment_id'])[1]
    assert body['qp_status'] == 'qp_parse_failed' and body['qp_parse_error']['code'] == 'timeout'
    assert wf(api, 'setGradingMethod', assignment_id=a['assignment_id'], method='ai')[0] == 409


def test_mark_uploaded(api):
    fresh = put(api, 'A-mark', qp_status='qp_uploaded', questions=None)
    assert wf(api, 'markQpUploaded', assignment_id=fresh['assignment_id'])[1]['qp_status'] == 'qp_parsing'
    done = put(api, 'A-mark2')
    assert wf(api, 'markQpUploaded', assignment_id=done['assignment_id'])[1]['qp_status'] == 'qp_parsed'
    assert stored(api, done['assignment_id'])['qp_status'] == 'qp_parsed'


def test_reparse(api):
    a = put(api, 'A-again', qp_status='qp_parse_failed', questions=None, qp_parse_error={'code': 'unreadable'})
    assert wf(api, 'reparseQuestionPaper', assignment_id=a['assignment_id'])[0] == 409  # no PDF uploaded yet
    layout = paths.Layout('Data_warehouse', a['assignment_id'], a['qp_id'])
    boto3.client('s3', region_name='us-east-1').put_object(Bucket=BUCKET, Key=layout.qp_pdf, Body=b'%PDF')
    code, body = wf(api, 'reparseQuestionPaper', assignment_id=a['assignment_id'])
    assert (code, body['qp_status']) == (200, 'qp_parsing')
    msgs = boto3.client('sqs', region_name='us-east-1').receive_message(QueueUrl=api['queue']).get('Messages', [])
    assert [json.loads(m['Body']) for m in msgs] == [{'type': 'parse_qp', 'assignment_id': a['assignment_id'], 'qp_id': a['qp_id']}]
    assert 'qp_parse_error' not in stored(api, a['assignment_id'])
    locked = put(api, 'A-locked', qp_status='rubric_reviewed')
    assert wf(api, 'reparseQuestionPaper', assignment_id=locked['assignment_id'])[0] == 409


def test_reparse_not_configured(api, monkeypatch):
    monkeypatch.setenv('QP_PARSE_DRIVER', 'log')
    a = put(api, 'A-off')
    assert wf(api, 'reparseQuestionPaper', assignment_id=a['assignment_id'])[0] == 503


def test_marks_edit_then_confirm_writes_grader_files(api):
    a = put(api, 'A-confirm')
    code, body = wf(api, 'confirmQuestions', assignment_id=a['assignment_id'])
    assert code == 409 and 'add marks for Q3' in json.dumps(body)
    code, body = corr(api, 'submitQuestionCorrections', **a, corrections=[{'question_number': '3', 'corrected_max_marks': 6}])
    assert code == 200 and body['stored_updated'] == 1 and body['schema_written'] is True
    item = stored(api, a['assignment_id'])
    assert item['questions'][3]['max_marks'] == 6 and item['questions_version'] == 2 and item['total_marks'] == 18
    assert item['qp_schema_complete'] is True
    layout = paths.Layout('Data_warehouse', a['assignment_id'], a['qp_id'])
    for has_solution in (False, True):
        assert s3io.read_json(BUCKET, layout.qp_schema_json(has_solution)) == qp_schema.to_grader_schema(item['questions'])
    assert s3io.read_text(BUCKET, layout.qp_schema_answer_txt) == qp_schema.to_answer_schema(item['questions'])
    assert wf(api, 'confirmQuestions', assignment_id=a['assignment_id'])[0] == 200
    assert stored(api, a['assignment_id'])['questions_confirmed_at']


def test_edits_fan_out_and_guards(api):
    a = put(api, 'A-fan')
    t = api['ddb'].Table('assignment_grading')
    t.put_item(Item={'evaluation_id': 'r1', 'assignment_id': a['assignment_id'], 'qp_id': a['qp_id'], 'student_id': 'S1',
                     'type': 'detail', 'question_number': '3', 'question': 'old', 'teacher_id': 'T1'})
    t.put_item(Item={'evaluation_id': 's1', 'type': 'summary', 'assignment_id': a['assignment_id'], 'qp_id': a['qp_id'],
                     'student_id': 'S1', 'teacher_id': 'T1'})
    code, body = corr(api, 'submitQuestionCorrections', **a,
                      corrections=[{'question_number': '3', 'corrected_question': 'Derive PV = nRT.', 'corrected_max_marks': 6}])
    assert code == 200 and body['total_records_updated'] == 1
    row = t.get_item(Key={'evaluation_id': 'r1'})['Item']
    assert (row['question'], row['max_marks']) == ('Derive PV = nRT.', 6)
    assert corr(api, 'submitQuestionCorrections', **a, corrections=[{'question_number': '9', 'corrected_max_marks': 1}])[0] == 400
    api['ddb'].Table('GradeAnt_Assignments').update_item(
        Key={'assignment_id': a['assignment_id']}, UpdateExpression='SET qp_status = :s, qp_parse_requested_at = :t',
        ExpressionAttributeValues={':s': 'qp_parsing', ':t': ago(0)})
    assert corr(api, 'submitQuestionCorrections', **a, corrections=[{'question_number': '1', 'corrected_max_marks': 2}])[0] == 409
    assert wf(api, 'confirmQuestions', assignment_id=a['assignment_id'])[0] == 409
