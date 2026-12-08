"""Pilot mode on the Python twin (backend/PILOT_PLAN.md O8): only the Node API implements it, so this twin
refuses pilot actions with Node's "off" reply, never mixes pilot students into normal assignments, and
applies the same grading rule to a pilot assignment while features.pilot is on."""
import json
import os
import sys

import pytest

sys.path.insert(0, os.path.dirname(__file__))
from test_upload_pipeline import PDF, call, env  # noqa: E402,F401  (env is the shared fixture)

OFF = 'Pilot mode is turned off on this server.'


def test_sheet_uploads_refuse_pilot_work(env):
    ddb, upload = env
    ddb.Table('GradeAnt_Assignments').put_item(Item={'assignment_id': 'A-P', 'qp_id': 'QP-P', 'teacher_id': 'T1',
                                                     'class_name': 'Pilot', 'title': 'Pilot', 'content_status': 'pilot',
                                                     'pilot': True})
    status, body = call(upload, {'uploadType': 'student', 'assignmentId': 'A-P', 'qpId': 'QP-P', 'files': [PDF],
                                 'studentId': 'pilot-0123456789ab'}, 'T1')
    assert (status, body.get('message') or body.get('error')) == (403, OFF)
    status, body = call(upload, {'uploadType': 'student', 'assignmentId': 'A-1', 'qpId': 'QP-1', 'files': [PDF],
                                 'studentId': 'pilot-0123456789ab'}, 'T1')
    assert status == 400 and 'pilot assignments' in json.dumps(body)


def test_pilot_operations_are_refused():
    import importlib
    os.environ.setdefault('AWS_DEFAULT_REGION', 'eu-north-1')
    from gradeant_common.http import ApiError
    workflow = importlib.import_module('workflow')
    corrections = importlib.import_module('corrections')
    teacher = {'user_id': 'T1', 'role': 'teacher', 'email': 't@x.edu', 'user': {}}
    for fn, body in [(workflow.OPERATIONS['addPilotStudent'], {'assignment_id': 'A-1'}),
                     (workflow.create_assignment, {'title': 'X', 'class_name': 'Y', 'pilot': True}),
                     (corrections.OPERATIONS['submitPilotAnswerCorrections'], {'corrections': []})]:
        with pytest.raises(ApiError) as err:
            fn(body, teacher)
        assert (err.value.status, err.value.message) == (403, OFF)


def test_grading_gate_matches_node(monkeypatch):
    import importlib
    from gradeant_common import config
    from gradeant_common.http import ApiError
    workflow = importlib.import_module('workflow')
    counts = {'ready': 0, 'waiting': 1, 'graded': 0, 'not_submitted': 0, 'enrolled': 0}
    pilot_item = {'pilot': True}
    monkeypatch.setattr(config, 'is_enabled', lambda name: name == 'pilot')
    workflow._grading_gate(pilot_item, counts)  # no due date, a read sheet is enough
    with pytest.raises(ApiError, match='No answer sheets have been read yet'):
        workflow._grading_gate(pilot_item, {**counts, 'waiting': 0})
    with pytest.raises(ApiError, match='Set a due date first'):
        workflow._grading_gate({}, counts)  # a normal assignment: unchanged
    monkeypatch.setattr(config, 'is_enabled', lambda name: False)
    with pytest.raises(ApiError, match='Set a due date first'):
        workflow._grading_gate(pilot_item, counts)  # switch off: the normal rules come back
    assert workflow._enrolled_students(pilot_item, {'S1': {'user_id': 'S1', 'userRole': 'student', 'classes': ['Pilot']}}) == []
