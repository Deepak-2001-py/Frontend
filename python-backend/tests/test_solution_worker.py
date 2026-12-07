"""Answer-key parsing, Group 3: the jsonifier worker reads answer keys (functions/jsonifier.py parse_solution).

Same setup as test_qp_worker.py (moto S3 + DynamoDB, fake model, real PDFs); the Supabase RPCs are
covered by test_solution_assignments.py.
"""
import json
import os
import sys

import pytest

pytest.importorskip('fitz')

sys.path[:0] = [os.path.dirname(__file__)]

import test_pipeline_jsonifier as tj  # noqa: E402
from test_qp_worker import (AID, BUCKET, FAILED, LAYOUT, OK, QP, FakeLLM, assignment, env, event,  # noqa: E402,F401
                            jsonifier, keys, stored)
from gradeant_common.pipeline import llm, paths, s3io, sqs  # noqa: E402

SECRET_ANSWER = 'Binding energy is the energy needed to split a nucleus.'
KEY_REPLY = {'answers': [
    {'question_number': '1', 'subpart': None, 'answer': SECRET_ANSWER, 'marking_notes': '1 mark definition', 'confidence': 0.9},
    {'question_number': '9', 'subpart': None, 'answer': 'Not on the paper.', 'marking_notes': None, 'confidence': 0.9},
]}
QUESTIONS = [{'question_number': '1', 'subpart': None, 'question': 'Define binding energy.', 'max_marks': 5}]


def upload_key(text='1. Binding energy is the energy needed to split a nucleus.', layout=LAYOUT):
    s3io.s3().put_object(Bucket=BUCKET, Key=layout.solution_pdf, Body=tj.make_pdf(text))
    return layout.solution_pdf


def job(**body):
    return {'Records': [{'messageId': 'm1', 'body': json.dumps({'type': 'parse_solution', 'assignment_id': AID,
                                                                 'qp_id': QP, **body})}]}


def test_key_upload_stores_answers_and_never_touches_qp_status(jsonifier, capsys):
    assignment(qp_status='rubric_reviewed', questions=QUESTIONS)
    fake = FakeLLM(qp_replies=(KEY_REPLY,))
    llm.set_client(fake)
    before = keys() | {upload_key()}
    assert jsonifier.lambda_handler(event(LAYOUT.solution_pdf), None) == OK
    item = stored()
    assert item['solution_status'] == 'solution_parsed' and item['qp_status'] == 'rubric_reviewed'
    assert item['model_answers'][0]['answer'] == SECRET_ANSWER and item['model_answers_version'] == 1
    assert item['solution_answer_count'] == 2 and item['solution_source_etag']
    assert item['solution_match'] == {'matched': 1, 'total': 1, 'missing': [], 'extra': ['Q9']}
    assert 'solution_parse_error' not in item and item['solution_parse_model']
    assert keys() == before  # no S3 writes: the rubric file comes from approveRubric
    out = capsys.readouterr().out
    assert SECRET_ANSWER not in out and 'Define binding energy' not in out  # ids and counts only
    assert fake.qp_calls == 1


def test_questions_are_passed_to_the_model(jsonifier, monkeypatch):
    assignment(qp_status='qp_parsed', questions=QUESTIONS)
    seen = {}
    real = jsonifier.solution_parse.parse_pdf

    def spy(data, client, questions=None):
        seen['questions'] = questions
        return real(data, client, questions=questions)
    monkeypatch.setattr(jsonifier.solution_parse, 'parse_pdf', spy)
    llm.set_client(FakeLLM(qp_replies=(KEY_REPLY,)))
    assert jsonifier.lambda_handler(event(upload_key()), None) == OK
    assert seen['questions'][0]['question'] == 'Define binding energy.'


def test_key_before_the_paper_is_parsed(jsonifier):
    """No parsed paper yet: the key is stored anyway and matched when the answers are read."""
    assignment(qp_status='qp_uploaded')
    llm.set_client(FakeLLM(qp_replies=(KEY_REPLY,)))
    assert jsonifier.lambda_handler(event(upload_key()), None) == OK
    item = stored()
    assert item['solution_status'] == 'solution_parsed' and 'solution_match' not in item  # None → not stored


def test_duplicate_delivery_and_reupload(jsonifier):
    assignment(questions=QUESTIONS)
    fake = FakeLLM(qp_replies=(KEY_REPLY,))
    llm.set_client(fake)
    key = upload_key()
    assert jsonifier.lambda_handler(event(key), None) == OK
    assert jsonifier.lambda_handler(event(key), None) == OK
    assert fake.qp_calls == 1 and stored()['model_answers_version'] == 1
    upload_key('1. A different answer text.')  # new ETag
    assert jsonifier.lambda_handler(event(key), None) == OK
    assert fake.qp_calls == 2 and stored()['model_answers_version'] == 2


def test_model_down_retries_then_records_failure(jsonifier):
    assignment(questions=QUESTIONS)
    llm.set_client(FakeLLM(qp_replies=(llm.LLMError('503 unavailable'),)))
    key = upload_key('')  # no text layer to fall back on
    assert jsonifier.lambda_handler(event(key, attempt=1), None) == FAILED
    assert stored()['solution_status'] == 'solution_parsing'
    assert jsonifier.lambda_handler(event(key, attempt=2), None) == OK
    item = stored()
    assert item['solution_status'] == 'solution_parse_failed' and item['solution_parse_error']['code'] == 'internal'


@pytest.mark.parametrize('reply,code', [
    ('no json here', 'unreadable'),
    ({'answers': []}, 'no_answers'),
    ({'answers': [{'question_number': str(i), 'subpart': None, 'answer': 'x', 'marking_notes': None, 'confidence': 1}
                  for i in range(1, 152)]}, 'too_long'),
])
def test_unusable_key_fails_at_once(jsonifier, reply, code):
    assignment(questions=QUESTIONS)
    llm.set_client(FakeLLM(qp_replies=(reply,)))
    assert jsonifier.lambda_handler(event(upload_key()), None) == OK
    item = stored()
    assert item['solution_status'] == 'solution_parse_failed'
    assert item['solution_parse_error'] == {'code': code, 'message': jsonifier.SOLUTION_ERRORS[code]}
    assert 'model_answers' not in item


def test_key_for_another_paper_is_no_match(jsonifier):
    assignment(questions=QUESTIONS)
    other = {'answers': [{'question_number': '7', 'subpart': None, 'answer': 'x', 'marking_notes': None, 'confidence': 1}]}
    llm.set_client(FakeLLM(qp_replies=(other,)))
    assert jsonifier.lambda_handler(event(upload_key()), None) == OK
    assert stored()['solution_parse_error']['code'] == 'no_match'


def test_too_large_pdf(jsonifier, monkeypatch):
    monkeypatch.setenv('QP_PARSE_MAX_BYTES', '10')
    assignment()
    fake = FakeLLM(qp_replies=(KEY_REPLY,))
    llm.set_client(fake)
    assert jsonifier.lambda_handler(event(upload_key()), None) == OK
    assert stored()['solution_parse_error']['code'] == 'too_large' and fake.qp_calls == 0


def test_unknown_assignment_and_wrong_paper_are_acknowledged(jsonifier):
    fake = FakeLLM(qp_replies=(KEY_REPLY,))
    llm.set_client(fake)
    assert jsonifier.lambda_handler(event(upload_key()), None) == OK  # no assignment row
    assignment(qp_id='QP-other')
    assert jsonifier.lambda_handler(event(LAYOUT.solution_pdf), None) == OK
    assert fake.qp_calls == 0 and 'solution_status' not in stored()


def test_legacy_or_odd_key_names_are_skipped_not_retried(jsonifier, capsys):
    assignment()
    fake = FakeLLM(qp_replies=(KEY_REPLY,))
    llm.set_client(fake)
    for name in ('QP-1_answer.pdf', 'A-1_QP-2_answer.pdf', 'my key.pdf'):
        key = f'Data_warehouse/teachers/QPRubricWithAnswers/{AID}__{QP}/solution_pdfs/{name}'
        assert jsonifier.lambda_handler(event(key), None) == OK
    assert fake.qp_calls == 0 and 'skipped (not a solution key)' in capsys.readouterr().out


def test_reread_job_from_the_api(jsonifier):
    assignment(questions=QUESTIONS)
    upload_key()
    llm.set_client(FakeLLM(qp_replies=(KEY_REPLY,)))
    assert jsonifier.lambda_handler(job(), None) == OK
    assert stored()['solution_status'] == 'solution_parsed'
    assert jsonifier.lambda_handler(job(assignment_id='../x'), None) == FAILED
    # The key was deleted meanwhile: acknowledged, nothing stored.
    s3io.s3().delete_object(Bucket=BUCKET, Key=LAYOUT.solution_pdf)
    assert jsonifier.lambda_handler(job(), None) == OK


def test_sqs_job_types():
    def rec(body):
        return {'body': json.dumps(body)}
    assert sqs.pipeline_job(rec({'type': 'parse_solution', 'assignment_id': 'A', 'qp_id': 'Q'}))['type'] == 'parse_solution'
    assert sqs.qp_parse_job(rec({'type': 'parse_solution', 'assignment_id': 'A', 'qp_id': 'Q'})) is None
    assert sqs.qp_parse_job(rec({'type': 'parse_qp', 'assignment_id': 'A', 'qp_id': 'Q'}))['type'] == 'parse_qp'
    assert sqs.pipeline_job(rec({'type': 'grade', 'assignment_id': 'A', 'qp_id': 'Q'})) is None
    assert sqs.pipeline_job(rec({'type': 'parse_solution', 'Records': []})) is None
    assert sqs.pipeline_job({'body': 'not json'}) is None


def test_answer_sheet_and_paper_paths_unchanged(jsonifier):
    """A key upload never reaches the answer-sheet or paper code, and vice versa."""
    assert paths.parse_solution_key(LAYOUT.solution_pdf) == LAYOUT
    assignment()
    llm.set_client(FakeLLM())  # paper reply
    assert jsonifier.lambda_handler(event(LAYOUT.qp_pdf if s3io.s3().put_object(
        Bucket=BUCKET, Key=LAYOUT.qp_pdf, Body=tj.make_pdf('Q1. Define binding energy. [5]')) else ''), None) == OK
    item = stored()
    assert item['qp_status'] == 'qp_parsed' and 'solution_status' not in item


def test_console_test_events_in_the_docs(jsonifier, capsys):
    """deploy/LAMBDA_TEST_EVENTS.md J7 / J8 do what the doc says (the guide's F7 relies on them)."""
    doc = open(os.path.join(os.path.dirname(__file__), '..', 'deploy', 'LAMBDA_TEST_EVENTS.md'), encoding='utf-8').read()

    def doc_event(name):  # the doc names the live bucket; the test bucket differs
        block = doc.split(f'### {name} ')[1].split('```json')[1].split('```')[0]
        return json.loads(block.replace('assignmentgrader', BUCKET))

    llm.set_client(FakeLLM(qp_replies=(KEY_REPLY,)))
    nope = paths.Layout('Data_warehouse', 'nope', 'nope')
    s3io.s3().put_object(Bucket=BUCKET, Key=nope.solution_pdf, Body=tj.make_pdf('1. x'))
    assert jsonifier.lambda_handler(doc_event('J7'), None) == OK
    assert 'jsonifier: skipped (answer key missing)' in capsys.readouterr().out
    assert jsonifier.lambda_handler(doc_event('J8'), None) == OK
    assert 'jsonifier: skipped (not a solution key)' in capsys.readouterr().out
