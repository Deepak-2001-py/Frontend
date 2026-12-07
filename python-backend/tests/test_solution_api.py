"""Answer-key parsing, Group 5: the Python API twins (functions/workflow.py, gradeant_common/solution_questions.py).

Same scenarios as backend/test/solutionKey.test.js. These functions run only in the all-AWS deployment
(DynamoDB); the hybrid deployment uses the Node API with Supabase.
"""
import json
import os
import sys

import boto3
import pytest

HERE = os.path.dirname(__file__)
sys.path[:0] = [os.path.join(HERE, '..', 'functions'), os.path.join(HERE, '..'), HERE]

from test_qp_api import BUCKET, ago, api, stored, wf  # noqa: E402,F401 — fixture
from test_qp_api import put as put_qp  # noqa: E402
from gradeant_common.pipeline import paths, s3io, solution_schema  # noqa: E402

FIXTURE = json.load(open(os.path.join(HERE, 'fixtures', 'solution', 'match.json'), encoding='utf-8'))
QUESTIONS = FIXTURE['questions'][:3]
ANSWERS = FIXTURE['stored']


def put(api, aid, **item):
    base = {'qp_status': 'rubric_generated', 'method': 'standard', 'questions': QUESTIONS,
            'solution_status': 'solution_parsed', 'model_answers': ANSWERS, 'solution_parsed_at': ago(5),
            'solution_source_etag': 'etag', 'solution_parse_model': 'm', 'solution_match': {'matched': 3}}
    base.update(item)
    return put_qp(api, aid, **base)


def rubric_file(a, has_solution=False):
    layout = paths.Layout('Data_warehouse', a['assignment_id'], a['qp_id'])
    return s3io.read_json(BUCKET, layout.rubric_json(has_solution))


def test_rubric_with_matched_answers_and_honest_report(api):
    a = put(api, 'K-read')
    code, body = wf(api, 'getRubric', assignment_id=a['assignment_id'])
    assert code == 200
    assert [(r['question_number'], r['subpart'], r['standard_answer'], r['match']) for r in body['rubric']] == [
        ('1', None, ANSWERS[0]['answer'], 'exact'),
        ('2', 'a', 'F = kx for both parts.', 'whole_question'),
        ('2', 'b', 'F = kx for both parts.', 'whole_question')]
    assert body['rubric'][0]['criteria'] == '1 mark definition'
    assert body['solution']['status'] == 'solution_parsed' and body['solution']['reparse_available'] is True
    assert body['solution']['report'] == {'matched': 3, 'total': 3, 'missing': [], 'extra': ['Q3a', 'Q3b', 'Q5b', 'Q7']}
    view = wf(api, 'getAssignment', assignment_id=a['assignment_id'])[1]
    assert view['solution_status'] == 'solution_parsed'
    assert not {'model_answers', 'solution_source_etag', 'solution_parse_model', 'solution_match'} & set(view)


def test_ai_method_no_key_reading_stale_failed(api):
    ai = put(api, 'K-ai', method='ai')
    assert not any('standard_answer' in r for r in wf(api, 'getRubric', assignment_id=ai['assignment_id'])[1]['rubric'])
    none = put(api, 'K-none', solution_status=None, model_answers=None, solution_parsed_at=None)
    body = wf(api, 'getRubric', assignment_id=none['assignment_id'])[1]
    assert body['solution']['status'] is None and body['solution']['report'] is None
    stale = put(api, 'K-stale', solution_status='solution_parsing', model_answers=None, solution_parse_started_at=ago(60))
    body = wf(api, 'getRubric', assignment_id=stale['assignment_id'])[1]
    assert body['solution']['status'] == 'solution_parse_failed' and body['solution']['error']['code'] == 'timeout'


def test_approve_writes_both_files_and_counts_up(api):
    a = put(api, 'K-approve')
    rubric = wf(api, 'getRubric', assignment_id=a['assignment_id'])[1]['rubric']
    rubric[2]['standard_answer'] = 'Edited by the teacher.'
    assert wf(api, 'approveRubric', assignment_id=a['assignment_id'], rubric=rubric)[0] == 200
    file = rubric_file(a)
    assert rubric_file(a, True) == file
    assert (file['source'], file['method'], file['rubric_version']) == ('approved', 'standard', 1)
    assert file['questions'][1]['subparts'][1]['standard_answer'] == 'Edited by the teacher.'
    item = stored(api, a['assignment_id'])
    assert item['rubric_version'] == 1 and item['rubric_file_written'] is True and 'match' not in item['rubric'][0]
    wf(api, 'approveRubric', assignment_id=a['assignment_id'], rubric=rubric)
    assert stored(api, a['assignment_id'])['rubric_version'] == 2 and rubric_file(a)['rubric_version'] == 2


def test_approve_ai_migrated_and_too_long(api):
    ai = put(api, 'K-approve-ai', method='ai')
    wf(api, 'approveRubric', assignment_id=ai['assignment_id'],
       rubric=[{'question_number': '1', 'max_marks': 2, 'criteria': 'c', 'standard_answer': 'ignored'}])
    assert rubric_file(ai)['method'] == 'ai' and 'standard_answer' not in rubric_file(ai)['questions'][0]
    migrated = put(api, 'K-migrated', questions=None)
    assert wf(api, 'approveRubric', assignment_id=migrated['assignment_id'], rubric=[{'question_number': 1, 'max_marks': 2}])[0] == 200
    assert stored(api, migrated['assignment_id'])['rubric_file_written'] is False
    long = 'x' * 3999
    huge = [{'question_number': str(i + 1), 'max_marks': 1, 'criteria': long, 'standard_answer': long} for i in range(60)]
    assert wf(api, 'approveRubric', assignment_id=put(api, 'K-huge')['assignment_id'], rubric=huge)[0] == 400


def test_method_change_writes_pending(api):
    a = put(api, 'K-switch', method='ai')  # (switching TO ai drafts a rubric in-line here, which needs a model)
    rubric = wf(api, 'getRubric', assignment_id=a['assignment_id'])[1]['rubric']
    wf(api, 'approveRubric', assignment_id=a['assignment_id'], rubric=rubric)
    assert rubric_file(a)['source'] == 'approved'
    assert wf(api, 'setGradingMethod', assignment_id=a['assignment_id'], method='standard')[0] == 200
    assert rubric_file(a) == solution_schema.PENDING_RUBRIC == rubric_file(a, True)
    item = stored(api, a['assignment_id'])
    assert 'rubric_file_written' not in item and item['rubric_version'] == 1


def test_newer_key_is_offered_not_applied(api):
    a = put(api, 'K-newer', qp_status='rubric_reviewed', rubric_reviewed_at=ago(10), solution_parsed_at=ago(1),
            rubric=[{'question_number': '1', 'title': 't', 'max_marks': 2, 'criteria': 'mine', 'standard_answer': 'old'}])
    body = wf(api, 'getRubric', assignment_id=a['assignment_id'])[1]
    assert body['rubric'][0]['standard_answer'] == 'old' and body['solution']['newer_than_approval'] is True
    assert body['suggested'][0]['standard_answer'] == ANSWERS[0]['answer'] and body['suggested'][0]['criteria'] == 'mine'


def test_start_grading_payload(api, monkeypatch):
    calls = []

    class FakeLambda:
        def invoke(self, **kw):
            calls.append(json.loads(kw['Payload']))
    monkeypatch.setenv('GRADING_FUNCTION_NAME', 'gradeant-grader')
    real = api['wf'].boto3.client
    monkeypatch.setattr(api['wf'].boto3, 'client', lambda service, **kw: FakeLambda() if service == 'lambda' else real(service, **kw))
    rubric = [{'question_number': '1', 'title': 't', 'max_marks': 2, 'criteria': 'c', 'standard_answer': 'secret answer'}]
    api['wf']._trigger_grading({'assignment_id': 'A', 'qp_id': 'Q', 'rubric': rubric, 'rubric_version': 3,
                                'rubric_file_written': True}, 'S1')
    assert calls[0]['rubric_version'] == 3 and calls[0]['rubric'] == [{k: v for k, v in rubric[0].items() if k != 'standard_answer'}]
    api['wf']._trigger_grading({'assignment_id': 'A', 'qp_id': 'Q', 'rubric': rubric, 'rubric_version': 3,
                                'rubric_file_written': False}, 'S1')
    assert 'rubric_version' not in calls[1]


def test_mark_uploaded(api):
    fresh = put(api, 'K-mark', solution_status=None, model_answers=None)
    assert wf(api, 'markSolutionUploaded', assignment_id=fresh['assignment_id'])[1]['solution_status'] == 'solution_parsing'
    failed = put(api, 'K-mark-failed', solution_status='solution_parse_failed', solution_parse_error={'code': 'x'})
    assert wf(api, 'markSolutionUploaded', assignment_id=failed['assignment_id'])[1]['solution_status'] == 'solution_parsing'
    assert 'solution_parse_error' not in stored(api, failed['assignment_id'])
    done = put(api, 'K-mark-done')
    assert wf(api, 'markSolutionUploaded', assignment_id=done['assignment_id'])[1]['solution_status'] == 'solution_parsed'
    assert stored(api, done['assignment_id'])['solution_status'] == 'solution_parsed'
    assert wf(api, 'markSolutionUploaded', user='t2@x.edu', assignment_id=done['assignment_id'])[0] == 403


def test_reparse(api, monkeypatch):
    a = put(api, 'K-again', solution_status='solution_parse_failed', solution_parse_error={'code': 'unreadable'})
    assert wf(api, 'reparseSolution', assignment_id=a['assignment_id'])[0] == 409  # no PDF yet
    layout = paths.Layout('Data_warehouse', a['assignment_id'], a['qp_id'])
    s3io.s3().put_object(Bucket=BUCKET, Key=layout.solution_pdf, Body=b'%PDF')
    code, body = wf(api, 'reparseSolution', assignment_id=a['assignment_id'])
    assert (code, body['solution_status']) == (200, 'solution_parsing')
    msgs = boto3.client('sqs', region_name='us-east-1').receive_message(QueueUrl=api['queue']).get('Messages', [])
    assert [json.loads(m['Body']) for m in msgs] == [{'type': 'parse_solution', 'assignment_id': a['assignment_id'], 'qp_id': a['qp_id']}]
    assert 'solution_parse_error' not in stored(api, a['assignment_id'])
    monkeypatch.setenv('QP_PARSE_DRIVER', 'log')
    assert wf(api, 'reparseSolution', assignment_id=a['assignment_id'])[0] == 503


@pytest.mark.parametrize('module', ['qp_questions', 'solution_questions'])
def test_helpers_import_without_s3(module):
    """API functions import these without the pipeline layer's S3 code (imported lazily when writing)."""
    __import__(f'gradeant_common.{module}')
