"""tools/reparse_qp.py (QP_PARSE_PLAN.md Group 6): checks, dry run, and the exact message the worker reads."""
import json
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..', 'tools'))
sys.path.insert(0, os.path.join(HERE, '..'))

import reparse_qp  # noqa: E402
from gradeant_common.pipeline import paths, sqs as pipeline_sqs  # noqa: E402

BUCKET, ROOT, AID, QP = 'bucket', 'Data_warehouse', 'A-578776feb0', 'QP-7befd6d8e7'


class NotFound(Exception):
    response = {'Error': {'Code': '404'}}


class FakeS3:
    def __init__(self, keys):
        self.keys = set(keys)

    def list_objects_v2(self, Bucket, Prefix, ContinuationToken=None):
        return {'Contents': [{'Key': k} for k in sorted(self.keys) if k.startswith(Prefix)], 'IsTruncated': False}

    def head_object(self, Bucket, Key):
        if Key not in self.keys:
            raise NotFound()
        return {'ContentLength': 1234}


class FakeSQS:
    def __init__(self):
        self.sent = []

    def send_message(self, QueueUrl, MessageBody):
        self.sent.append((QueueUrl, MessageBody))
        return {'MessageId': 'm-1'}


def pdf(aid=AID, qp=QP):
    return reparse_qp.qp_pdf_key(ROOT, aid, qp)


class ReparseQpTool(unittest.TestCase):
    def run_tool(self, s3, *extra, sqs=None):
        return reparse_qp.main(['--assignment', AID, '--bucket', BUCKET, '--root', ROOT, *extra], s3=s3, sqs=sqs or FakeSQS())

    def test_key_matches_pipeline_layout(self):
        self.assertEqual(pdf(), paths.Layout(ROOT, AID, QP).qp_pdf)
        self.assertEqual(paths.parse_qp_key(pdf()), paths.Layout(ROOT, AID, QP))

    def test_finds_qp_and_dry_run_sends_nothing(self):
        sqs = FakeSQS()
        s3 = FakeS3({pdf(), f'{ROOT}/teachers/QP_Rubric/{AID}__{QP}/QP_schemas/x.json'})
        self.assertEqual(self.run_tool(s3, sqs=sqs), 0)
        self.assertEqual(sqs.sent, [])

    def test_send_writes_the_message_the_worker_reads(self):
        sqs = FakeSQS()
        self.assertEqual(self.run_tool(FakeS3({pdf()}), '--send', '--queue-url', 'https://q', sqs=sqs), 0)
        [(url, body)] = sqs.sent
        self.assertEqual(url, 'https://q')
        self.assertEqual(json.loads(body), {'type': 'parse_qp', 'assignment_id': AID, 'qp_id': QP})
        self.assertEqual(pipeline_sqs.qp_parse_job({'body': body}), json.loads(body))

    def test_refusals_send_nothing(self):
        cases = [
            (FakeS3(set()), []),                                          # no PDF uploaded
            (FakeS3({pdf(), pdf(qp='QP-other')}), []),                    # ambiguous
            (FakeS3({pdf()}), ['--qp', 'QP-missing']),                    # given qp has no PDF
            (FakeS3({pdf()}), ['--qp', '../x']),                          # unsafe id
        ]
        for s3, extra in cases:
            sqs = FakeSQS()
            with self.subTest(extra=extra, keys=sorted(s3.keys)):
                self.assertEqual(self.run_tool(s3, *extra, '--send', '--queue-url', 'https://q', sqs=sqs), 2)
                self.assertEqual(sqs.sent, [])

    def test_migrated_assignments_are_refused(self):
        for aid in sorted(reparse_qp.MIGRATED):
            sqs = FakeSQS()
            s3 = FakeS3({pdf(aid=aid, qp='QP1')})
            code = reparse_qp.main(['--assignment', aid, '--bucket', BUCKET, '--send', '--queue-url', 'q'], s3=s3, sqs=sqs)
            self.assertEqual(code, 2)
            self.assertEqual(sqs.sent, [])

    def test_send_needs_queue_url(self):
        with self.assertRaises(SystemExit):
            self.run_tool(FakeS3({pdf()}), '--send')


if __name__ == '__main__':
    unittest.main()
