"""Answer-key parse state, Group 2: gradeant_common.assignments.solution_parse_begin/_finish on DynamoDB
(moto) and Supabase (PostgREST RPC). Same scenarios as backend/test/solutionParseSql.test.js."""
import os
import sys

import pytest

sys.path[:0] = [os.path.join(os.path.dirname(__file__), '..'), os.path.dirname(__file__)]

from gradeant_common import assignments, pg_rest  # noqa: E402
from test_qp_assignments import NOW, QUESTIONS, ddb, get, put, supa  # noqa: E402,F401 — fixtures

ANSWERS = [{'question_number': '1', 'subpart': None, 'answer': 'The energy to split a nucleus.',
            'marking_notes': '', 'confidence': 0.9, 'truncated': False}]
PARSED = {'solution_status': 'solution_parsed', 'model_answers': ANSWERS, 'solution_parsed_at': NOW}


# --- DynamoDB ----------------------------------------------------------------------

def test_ddb_begin_finish_duplicate_and_reparse(ddb):
    put(ddb, 'S-1', qp_id='QP-1', qp_status='rubric_reviewed', questions=QUESTIONS,
        solution_parse_error={'code': 'x'}, title='HW')
    started = assignments.solution_parse_begin('S-1', 'QP-1', 'e1', NOW)
    assert started['result'] == 'started' and started['questions'][0]['question'] == 'Define binding energy.'
    item = get(ddb, 'S-1')
    assert (item['solution_status'], item['solution_source_etag'], item['solution_parse_started_at']) == \
        ('solution_parsing', 'e1', NOW)
    assert 'solution_parse_error' not in item and item['qp_status'] == 'rubric_reviewed'

    assert assignments.solution_parse_finish('S-1', 'QP-1', 'e1', PARSED, ['solution_parse_failed_at']) == 'applied'
    item = get(ddb, 'S-1')
    assert item['solution_status'] == 'solution_parsed' and item['model_answers_version'] == 1
    assert item['model_answers'][0]['confidence'] == 0.9
    assert item['model_answers'][0].get('subpart') is None  # DynamoDB drops nested None; readers use .get
    assert item['qp_status'] == 'rubric_reviewed' and item['title'] == 'HW'

    assert assignments.solution_parse_begin('S-1', 'QP-1', 'e1', NOW) == {'result': 'duplicate', 'questions': None}
    assert assignments.solution_parse_begin('S-1', 'QP-1', 'e2', NOW)['result'] == 'started'
    assert assignments.solution_parse_finish('S-1', 'QP-1', 'e2', PARSED) == 'applied'
    assert get(ddb, 'S-1')['model_answers_version'] == 2


def test_ddb_newer_upload_wins_and_failure(ddb):
    put(ddb, 'S-2', qp_id='QP-2', qp_status='qp_parsed')
    assert assignments.solution_parse_begin('S-2', 'QP-2', 'old', NOW) == {'result': 'started', 'questions': None}
    assignments.solution_parse_begin('S-2', 'QP-2', 'new', NOW)
    assert assignments.solution_parse_finish('S-2', 'QP-2', 'old', PARSED) == 'stale'
    assert get(ddb, 'S-2')['solution_status'] == 'solution_parsing' and 'model_answers' not in get(ddb, 'S-2')
    failure = {'solution_status': 'solution_parse_failed', 'solution_parse_error': {'code': 'unreadable', 'message': 'x'},
               'solution_parsed_at': None}
    assert assignments.solution_parse_finish('S-2', 'QP-2', 'new', failure) == 'applied'
    failed = get(ddb, 'S-2')
    assert failed['solution_status'] == 'solution_parse_failed' and 'model_answers_version' not in failed
    assert assignments.solution_parse_finish('S-2', 'QP-2', 'new', PARSED) == 'stale'
    assert assignments.solution_parse_begin('S-2', 'QP-2', 'new', NOW)['result'] == 'started'


def test_ddb_missing_and_wrong_qp(ddb):
    assert assignments.solution_parse_begin('S-nope', 'QP', 'e', NOW)['result'] == 'missing'
    put(ddb, 'S-4', qp_id='QP-4', qp_status='qp_uploaded')
    assert assignments.solution_parse_begin('S-4', 'QP-other', 'e', NOW)['result'] == 'missing'
    assert 'solution_status' not in get(ddb, 'S-4')
    assert assignments.solution_parse_finish('S-4', 'QP-other', 'e', PARSED) == 'stale'


def test_ddb_any_qp_status_can_take_a_key(ddb):
    """Unlike the paper, a key is never locked by the rubric / grading states."""
    for i, status in enumerate(['rubric_generating', 'rubric_reviewed', None]):
        put(ddb, f'S-{10 + i}', qp_id='QP', **({'qp_status': status} if status else {}))
        assert assignments.solution_parse_begin(f'S-{10 + i}', 'QP', 'e', NOW)['result'] == 'started'


def test_ddb_lost_race_to_a_paper_change_is_missing(ddb, monkeypatch):
    put(ddb, 'S-6', qp_id='QP-6')
    real_get = ddb.get_item

    def stale_get(**kwargs):
        out = real_get(**kwargs)
        ddb.update_item(Key={'assignment_id': 'S-6'}, UpdateExpression='SET qp_id = :q',
                        ExpressionAttributeValues={':q': 'QP-new'})
        return out
    monkeypatch.setattr(assignments, '_table', lambda: type('T', (), {'get_item': staticmethod(stale_get),
                                                                     'update_item': staticmethod(ddb.update_item)})())
    assert assignments.solution_parse_begin('S-6', 'QP-6', 'e', NOW)['result'] == 'missing'
    assert 'solution_status' not in get(ddb, 'S-6')


# --- Supabase ----------------------------------------------------------------------

def test_supabase_begin_and_finish_rpc(supa):
    calls, answers = supa
    answers += [(200, {'result': 'started', 'questions': QUESTIONS}), (200, 'applied')]
    assert assignments.solution_parse_begin('S-1', 'QP-1', 'e1', NOW) == {'result': 'started', 'questions': QUESTIONS}
    assert assignments.solution_parse_finish('S-1', 'QP-1', 'e1', PARSED, ('solution_parse_error',)) == 'applied'
    assert calls == [
        ('/rest/v1/rpc/assignment_solution_parse_begin',
         {'p_assignment_id': 'S-1', 'p_qp_id': 'QP-1', 'p_etag': 'e1', 'p_now': NOW}),
        ('/rest/v1/rpc/assignment_solution_parse_finish',
         {'p_assignment_id': 'S-1', 'p_qp_id': 'QP-1', 'p_etag': 'e1', 'p_set': PARSED,
          'p_remove': ['solution_parse_error']}),
    ]


def test_supabase_5xx_retried_4xx_raised_never_dynamodb(supa, monkeypatch):
    calls, answers = supa
    monkeypatch.setattr(assignments, '_table', lambda: pytest.fail('DynamoDB used on supabase'))
    answers += [(503, {}), (200, {'result': 'duplicate'})]
    assert assignments.solution_parse_begin('S', 'Q', 'e', NOW) == {'result': 'duplicate', 'questions': None}
    answers += [(403, {'message': 'permission denied'})]
    with pytest.raises(pg_rest.PgRestError) as err:
        assignments.solution_parse_finish('S', 'Q', 'e', {})
    assert err.value.status == 403 and len(calls) == 3
