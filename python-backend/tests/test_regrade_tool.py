"""tools/regrade.py (SOLUTION_PARSE_PLAN.md Group 8, O9): checks, dry run, and that the grader accepts its message."""
import io
import json
import os
import sys

import pytest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path[:0] = [os.path.join(HERE, '..', 'tools'), os.path.join(HERE, '..'), HERE]

import regrade  # noqa: E402
from gradeant_common.pipeline import paths, solution_schema, sqs as pipeline_sqs  # noqa: E402

BUCKET, ROOT, AID, QP = 'bucket', 'Data_warehouse', 'A-7b5cba8732', 'QP-1a2b3c'
FLAT = [{'question_number': '1', 'subpart': None}, {'question_number': '2', 'subpart': 'a'}]
RUBRIC = [{'question_number': '1', 'criteria': 'c1', 'standard_answer': 's1'},
          {'question_number': '2', 'subpart': 'a', 'criteria': 'c2a', 'standard_answer': 's2a'}]


def approved_key(base='QP_Rubric', qp=QP):
    return paths.Layout(ROOT, AID, qp).rubric_json(base == 'QPRubricWithAnswers')


class FakeS3:
    def __init__(self, files):
        self.files = files

    def list_objects_v2(self, Bucket, Prefix, ContinuationToken=None):
        return {'Contents': [{'Key': k} for k in sorted(self.files) if k.startswith(Prefix)], 'IsTruncated': False}

    def get_object(self, Bucket, Key):
        return {'Body': io.BytesIO(self.files[Key].encode())}


class FakeDB:
    def __init__(self, rows):
        self.rows = rows

    def summary_rows(self, aid, qp):
        return [r for r in self.rows if r.get('type') == 'summary']

    def student_rows(self, sid, aid, qp):
        return [r for r in self.rows if r['student_id'] == sid]


class FakeSQS:
    def __init__(self):
        self.sent = []

    def send_message(self, QueueUrl, MessageBody):
        self.sent.append((QueueUrl, json.loads(MessageBody)))
        return {'MessageId': f'm{len(self.sent)}'}


def files(version=2):
    body = json.dumps(solution_schema.to_rubric_json(FLAT, RUBRIC, version=version, method='standard'))
    return {approved_key(): body, approved_key('QPRubricWithAnswers'): body}


ROWS = [
    {'student_id': 'S1', 'type': 'summary', 'persona': 'strict'},
    {'student_id': 'S1', 'question_number': '1', 'status': 'graded'},
    {'student_id': 'S2', 'type': 'summary'},
    {'student_id': 'S2', 'question_number': '1', 'status': 'graded', 'updated_at': '2026-12-01'},  # teacher edit
]


def run(*extra, s3=None, db=None, sqs=None):
    return regrade.main(['--assignment', AID, '--bucket', BUCKET, '--root', ROOT, *extra],
                        s3=s3 or FakeS3(files()), sqs=sqs or FakeSQS(), db=db or FakeDB(ROWS))


def test_dry_run_sends_nothing_and_skips_teacher_edits(capsys):
    sqs = FakeSQS()
    assert run('--all-graded', sqs=sqs) == 0
    out = capsys.readouterr().out
    assert sqs.sent == [] and 'dry run' in out
    assert 'S1: persona=strict' in out and 'S2: skipped (a teacher edited' in out


def test_send_builds_the_start_grading_message():
    sqs = FakeSQS()
    assert run('--all-graded', '--send', '--queue-url', 'https://grader', sqs=sqs) == 0
    [(url, msg)] = sqs.sent
    assert url == 'https://grader'
    assert msg == {'assignment_id': AID, 'qp_id': QP, 'student_id': 'S1', 'method': 'standard', 'persona': 'strict',
                   'partial_credit': True, 'rubric_version': 2,
                   'rubric': [{'question_number': '1', 'subpart': None, 'criteria': 'c1'},
                              {'question_number': '2', 'subpart': 'a', 'criteria': 'c2a'}]}
    assert pipeline_sqs.regrade_job({'body': json.dumps(msg)}) == msg  # the grader's queue reads it as a regrade


def test_include_edited_and_explicit_students_and_flags():
    sqs = FakeSQS()
    assert run('--students', 'S2', '--include-edited', '--persona', 'lenient', '--no-partial-credit',
               '--send', '--queue-url', 'q', sqs=sqs) == 0
    [(_, msg)] = sqs.sent
    assert (msg['student_id'], msg['persona'], msg['partial_credit']) == ('S2', 'lenient', False)


@pytest.mark.parametrize('extra,s3', [
    ([], None),                                             # neither --students nor --all-graded (argparse)
])
def test_needs_a_student_choice(extra, s3):
    with pytest.raises(SystemExit):
        run(*extra)


@pytest.mark.parametrize('files_,extra', [
    ({}, ['--all-graded']),                                                                   # never approved
    ({approved_key(): json.dumps({'questions': []})}, ['--all-graded']),                      # old auto rubric
    ({approved_key(): json.dumps(solution_schema.PENDING_RUBRIC)}, ['--all-graded']),         # method changed
    (files(), ['--students', '../x']),                                                        # unsafe id
    (files(), ['--all-graded', '--qp', '../x']),
])
def test_refusals_send_nothing(files_, extra):
    sqs = FakeSQS()
    assert run(*extra, '--send', '--queue-url', 'q', s3=FakeS3(files_), sqs=sqs) == 2
    assert sqs.sent == []


def test_migrated_and_ambiguous_are_refused():
    sqs = FakeSQS()
    assert regrade.main(['--assignment', 'ASG01', '--bucket', BUCKET, '--all-graded', '--send', '--queue-url', 'q'],
                        s3=FakeS3({}), sqs=sqs, db=FakeDB([])) == 2
    two = {**files(), approved_key(qp='QP-other'): files()[approved_key()]}
    assert run('--all-graded', '--send', '--queue-url', 'q', s3=FakeS3(two), sqs=sqs) == 2
    assert sqs.sent == []


def test_send_needs_queue_url():
    with pytest.raises(SystemExit):
        run('--all-graded', '--send')


# --- end to end: the real grader grades the tool's message with the file's model answers ------------------

def test_grader_regrades_the_tools_message(monkeypatch):
    pytest.importorskip('moto')
    import test_pipeline_grading as tg
    from test_solution_grader import approved_file
    from gradeant_common import dynamo
    from gradeant_common.pipeline import grading, llm, s3io

    import importlib

    import boto3
    from moto import mock_aws
    for k, v in {'AWS_DEFAULT_REGION': 'eu-north-1', 'AWS_ACCESS_KEY_ID': 'x', 'AWS_SECRET_ACCESS_KEY': 'x',
                 'PIPELINE_BUCKET': tg.BUCKET}.items():
        monkeypatch.setenv(k, v)
    for k in ('PIPELINE_ROOT', 'DATABASE_PROVIDER', 'GRADING_TABLE', 'AWS_DATA_REGION'):
        monkeypatch.delenv(k, raising=False)
    with mock_aws():
        boto3.client('s3', region_name='eu-north-1').create_bucket(
            Bucket=tg.BUCKET, CreateBucketConfiguration={'LocationConstraint': 'eu-north-1'})
        boto3.client('dynamodb', region_name='eu-north-1').create_table(
            TableName='assignment_grading', BillingMode='PAY_PER_REQUEST',
            KeySchema=[{'AttributeName': 'evaluation_id', 'KeyType': 'HASH'}],
            AttributeDefinitions=[{'AttributeName': n, 'AttributeType': 'S'} for n in ('evaluation_id', 'student_id', 'type')],
            GlobalSecondaryIndexes=[
                {'IndexName': i, 'KeySchema': [{'AttributeName': k, 'KeyType': 'HASH'}], 'Projection': {'ProjectionType': 'ALL'}}
                for i, k in (('student_id-index', 'student_id'), ('type-index', 'type'))])
        dynamo.reset()
        s3io.reset()
        try:
            tbl = boto3.resource('dynamodb', region_name='eu-north-1').Table('assignment_grading')
            # A student graded on upload WITHOUT model answers (the stuck case).
            rows = grading.detail_rows(grading.grade_pairs(grading.extract_qa_pairs(tg.QP_JSON, tg.ANSWERS),
                                                           tg.FakeLLM()), tg.AID, tg.QP, tg.SID, graded=True)
            for r in rows:
                tbl.put_item(Item=dynamo.to_dynamo(r))
            tbl.put_item(Item=dynamo.to_dynamo(grading.summary_row(rows, tg.AID, tg.QP, tg.SID,
                                                                   answer_with='without_standard_answer')))
            # The teacher then approved the model answers.
            body = approved_file(1)
            s3io.write_json(tg.BUCKET, tg.LAYOUT.rubric_json(False), body)

            class DB:
                def summary_rows(self, aid, qp):
                    return [r for r in map(dynamo.from_dynamo, tbl.scan()['Items']) if r.get('type') == 'summary']

                def student_rows(self, sid, aid, qp):
                    return [r for r in map(dynamo.from_dynamo, tbl.scan()['Items']) if r['student_id'] == sid]

            sqs = FakeSQS()
            assert regrade.main(['--assignment', tg.AID, '--bucket', tg.BUCKET, '--all-graded', '--send', '--queue-url', 'q'],
                                s3=s3io.s3(), sqs=sqs, db=DB()) == 0
            [(_, msg)] = sqs.sent
            grader = importlib.reload(importlib.import_module('grader'))
            fake = tg.FakeLLM(grade=lambda p: '{"marks_awarded": 1, "reasoning": "r"}')
            llm.set_client(fake)
            event = {'Records': [{'messageId': 'j', 'body': json.dumps(msg)}]}
            assert grader.lambda_handler(event, None) == {'batchItemFailures': []}
            summary = next(r for r in map(dynamo.from_dynamo, tbl.scan()['Items']) if r.get('type') == 'summary')
            assert summary['answer_with'] == 'standard_answer'
            assert any('#Standard answer:\nE = Δm c²' in p for p in fake.grade_prompts())
        finally:
            llm.set_client(None)
            dynamo.reset()
            s3io.reset()
