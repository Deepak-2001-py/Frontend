"""Answer-key parsing, Group 4: the grader reads only the APPROVED rubric file (SOLUTION_PARSE_PLAN.md §1.5).

Same setup as test_pipeline_grading.py (moto S3 + DynamoDB, fake model).
"""
import json
import os
import sys

import pytest

sys.path[:0] = [os.path.dirname(__file__)]

from test_pipeline_grading import (ANSWERS, ASSIGNMENT, BUCKET, LAYOUT, QP_JSON, RUBRIC, SID, FakeLLM,  # noqa: E402,F401
                                   _rows, _seed, _seed_corrected_rows, _workflow_payload, approved, env, grader,
                                   sqs_event, table)
from gradeant_common import dynamo  # noqa: E402
from gradeant_common.pipeline import grading, llm, qp_schema, s3io, solution_schema  # noqa: E402

FULL = '{"marks_awarded": 10, "reasoning": "full"}'


FLAT = [
    {'question_number': '1', 'subpart': None, 'question': 'Define binding energy.', 'max_marks': 5},
    {'question_number': '2', 'subpart': 'a', 'question': 'State the SEMF.', 'max_marks': 3},
    {'question_number': '2', 'subpart': 'b', 'question': 'Compute B for Fe-56.', 'max_marks': 2.5},
]
KEY_ANSWERS = ['E = Δm c²', 'SEMF', '492.3 MeV']


def approved_file(version):
    """What approveRubric writes for QP_JSON's questions with the key's answers."""
    rubric = [{'question_number': q['question_number'], 'subpart': q['subpart'], 'criteria': '',
               'standard_answer': a} for q, a in zip(FLAT, KEY_ANSWERS)]
    return solution_schema.to_rubric_json(FLAT, rubric, version=version, method='standard')


def _sheet_only():
    """The question paper and the student's parsed sheet, no rubric file at all."""
    s3io.write_json(BUCKET, LAYOUT.qp_schema_json(False), QP_JSON)
    key = LAYOUT.parsed_json(SID)
    s3io.write_json(BUCKET, key, ANSWERS)
    return key


# --- grade on upload ---------------------------------------------------------------

@pytest.mark.parametrize('rubric_file', [
    RUBRIC,                                   # the old QP_rubric Lambda's auto rubric (no "source")
    solution_schema.PENDING_RUBRIC,           # the method changed: approval reopened
    None,                                     # nothing yet
])
def test_without_an_approved_rubric_the_sheet_is_stored_ungraded(table, grader, rubric_file):
    key = _sheet_only()
    if rubric_file is not None:
        s3io.write_json(BUCKET, LAYOUT.rubric_json(False), rubric_file)
        s3io.write_json(BUCKET, LAYOUT.rubric_json(True), rubric_file)
    fake = FakeLLM()
    llm.set_client(fake)
    assert grader.lambda_handler(sqs_event(key), None) == {'batchItemFailures': []}
    rows = table.scan()['Items']
    assert len(rows) == 3 and not any(r.get('type') == 'summary' for r in rows)
    assert fake.prompts == []
    assert not any(r.get('rubric') for r in rows) and not any('standard_answer' in r for r in rows)


def test_standard_answers_come_from_the_file_not_the_solution_pdf(table, grader):
    """approveRubric writes under both bases; the solution PDF's presence no longer matters."""
    key = _sheet_only()
    s3io.write_json(BUCKET, LAYOUT.rubric_json(False), approved())   # QP_Rubric base only, no solution PDF
    fake = FakeLLM()
    llm.set_client(fake)
    assert grader.lambda_handler(sqs_event(key), None) == {'batchItemFailures': []}
    rows = _rows(table)
    assert rows[-1]['answer_with'] == 'standard_answer' and rows[0]['standard_answer'] == 'E = Δm c²'
    assert any('#Standard answer:\nE = Δm c²' in p for p in fake.grade_prompts())


def test_ai_method_file_grades_without_standard_answers(table, grader):
    key = _seed(with_solution=True)  # a key exists…
    s3io.write_json(BUCKET, LAYOUT.rubric_json(True), approved(with_answers=False))  # …but the AI method was approved
    fake = FakeLLM()
    llm.set_client(fake)
    assert grader.lambda_handler(sqs_event(key), None) == {'batchItemFailures': []}
    rows = _rows(table)
    assert rows[-1]['answer_with'] == 'without_standard_answer' and not any('standard_answer' in r for r in rows)
    assert any('Mentions mass defect.' in p for p in fake.grade_prompts())


def test_grade_on_upload_false_keeps_the_file_answers_on_the_rows(table, grader, monkeypatch):
    monkeypatch.setenv('GRADE_ON_UPLOAD', 'false')
    key = _seed(with_solution=True)
    llm.set_client(FakeLLM())
    assert grader.lambda_handler(sqs_event(key), None) == {'batchItemFailures': []}
    rows = sorted(table.scan()['Items'], key=lambda r: (str(r['question_number']), str(r.get('subpart'))))
    assert [r['standard_answer'] for r in rows] == ['E = Δm c²', 'SEMF', '492.3 MeV']


def test_serializer_output_is_what_the_grader_reads(table, grader):
    """End to end on the real formats: to_rubric_json (what approveRubric writes) → grade_upload."""
    flat = [
        {'question_number': '1', 'subpart': None, 'question': 'Define binding energy.', 'max_marks': 5},
        {'question_number': '2', 'subpart': 'a', 'question': 'State the SEMF.', 'max_marks': 3},
        {'question_number': '2', 'subpart': 'b', 'question': 'Compute B for Fe-56.', 'max_marks': 2.5},
    ]
    s3io.write_json(BUCKET, LAYOUT.qp_schema_json(False), qp_schema.to_grader_schema(flat))
    rubric = [{'question_number': q['question_number'], 'subpart': q['subpart'], 'criteria': f'C{i}',
               'standard_answer': f'S{i}'} for i, q in enumerate(flat)]
    s3io.write_json(BUCKET, LAYOUT.rubric_json(False), solution_schema.to_rubric_json(flat, rubric, version=1, method='standard'))
    key = LAYOUT.parsed_json(SID)
    s3io.write_json(BUCKET, key, ANSWERS)
    llm.set_client(FakeLLM())
    assert grader.lambda_handler(sqs_event(key), None) == {'batchItemFailures': []}
    rows = _rows(table)[:-1]
    assert [(str(r['question_number']), r.get('subpart'), r['rubric'], r['standard_answer']) for r in rows] == [
        ('1', None, 'C0', 'S0'), ('2', 'a', 'C1', 'S1'), ('2', 'b', 'C2', 'S2')]


# --- Start grading (regrade) ---------------------------------------------------------

def test_key_approved_after_the_sheet_reaches_the_regrade(table, grader, monkeypatch):
    """G3: the sheet was stored before any key or rubric; the teacher then approves the model answers;
    "Start grading" sends criteria only, and the standard answers come from the approved file."""
    rows = grading.detail_rows(grading.extract_qa_pairs(QP_JSON, ANSWERS), 'A1', 'QP1', SID, graded=False)
    for r in rows:
        r['status'] = 'corrected'
        table.put_item(Item=dynamo.to_dynamo(r))
    assert not any(r.get('standard_answer') for r in rows)
    s3io.write_json(BUCKET, LAYOUT.rubric_json(False), approved_file(2))
    s3io.write_json(BUCKET, LAYOUT.rubric_json(True), approved_file(2))
    fake = FakeLLM(grade=lambda p: FULL)
    llm.set_client(fake)
    _, payload = _workflow_payload(monkeypatch, ASSIGNMENT, SID)
    payload['rubric_version'] = 2
    assert all('standard_answer' not in r for r in payload['rubric'])
    grader.lambda_handler(payload, None)
    stored = _rows(table)
    assert stored[-1]['answer_with'] == 'standard_answer'
    prompts = fake.grade_prompts()
    for answer in KEY_ANSWERS:
        assert any(f'#Standard answer:\n{answer}' in p for p in prompts), answer
    assert any('CRIT-ONE' in p for p in prompts)  # criteria still come from the payload


def test_regrade_without_a_file_uses_the_rows_answers(table, grader, monkeypatch):
    """Migrated assignments (no stored questions: no file is written) grade as before."""
    rows = grading.detail_rows(grading.extract_qa_pairs(QP_JSON, ANSWERS, RUBRIC, include_std_answer=True),
                               'A1', 'QP1', SID, graded=False)
    for r in rows:  # stored by the old upload-time path, with the key's answers on the rows
        r['status'] = 'corrected'
        table.put_item(Item=dynamo.to_dynamo(r))
    fake = FakeLLM(grade=lambda p: FULL)
    llm.set_client(fake)
    _, payload = _workflow_payload(monkeypatch, ASSIGNMENT, SID)
    grader.lambda_handler(payload, None)
    assert _rows(table)[-1]['answer_with'] == 'standard_answer'
    assert any('#Standard answer:\nSEMF' in p for p in fake.grade_prompts())


def test_payload_newer_than_the_file_is_retried(table, grader, monkeypatch):
    _seed_corrected_rows(table)
    s3io.write_json(BUCKET, LAYOUT.rubric_json(False), approved_file(1))
    fake = FakeLLM(grade=lambda p: FULL)
    llm.set_client(fake)
    _, payload = _workflow_payload(monkeypatch, ASSIGNMENT, SID)
    payload['rubric_version'] = 2
    with pytest.raises(RuntimeError, match='older than the payload'):
        grader.lambda_handler(payload, None)
    assert fake.prompts == [] and all(r['status'] == 'corrected' for r in table.scan()['Items'])
    # As an SQS job it goes back to the queue.
    event = {'Records': [{'messageId': 'j', 'body': json.dumps(payload)}]}
    assert grader.lambda_handler(event, None) == {'batchItemFailures': [{'itemIdentifier': 'j'}]}
    # Once the file catches up, it grades.
    s3io.write_json(BUCKET, LAYOUT.rubric_json(False), approved_file(2))
    assert grader.lambda_handler(event, None) == {'batchItemFailures': []}


# --- helpers -------------------------------------------------------------------------

def test_rubric_index_and_has_answers():
    file = solution_schema.to_rubric_json(
        [{'question_number': '1', 'subpart': None}, {'question_number': '2', 'subpart': 'a'}],
        [{'question_number': '1', 'criteria': 'c1', 'standard_answer': 's1'},
         {'question_number': '2', 'subpart': 'a', 'criteria': 'c2', 'standard_answer': ''}], version=1, method='standard')
    index = grading.rubric_index(file)
    assert index[('1', None)]['standard_answer'] == 's1' and index[('2', 'a')]['rubric'] == 'c2'
    assert grading.rubric_has_answers(file) is True
    assert grading.rubric_has_answers(approved(with_answers=False)) is False
    assert grading.rubric_has_answers(None) is False and grading.rubric_index(None) == {}
    assert grading.rubric_index(RUBRIC) == {}  # old files have no question numbers: nothing to look up
