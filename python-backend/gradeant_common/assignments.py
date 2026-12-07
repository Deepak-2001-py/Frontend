"""The jsonifier worker's writes to the assignments table: question-paper parse state (QP_PARSE_PLAN.md §1.4)
and answer-key parse state (SOLUTION_PARSE_PLAN.md §1.2).

    qp_parse_begin(aid, qp, etag, now)        → {'result': started|duplicate|locked|missing, 'questions': [...]|None}
    qp_parse_finish(aid, qp, etag, set, rm)   → 'applied' | 'stale'
    solution_parse_begin / _finish            → the same for the key (solution_* fields, model_answers;
                                                never 'locked', never touches qp_status)
    has_parsed_answers(layout, bucket)        → True once any student sheet of this paper was parsed

config.database() picks the store, like grading.py:
  supabase  the SECURITY DEFINER functions in backend/sql/004_qp_parse.sql and 006_solution_parse.sql
            via PostgREST RPC (the service-role key may call them and nothing else on gradeant.assignments: 005, 007)
  dynamodb  get_item + update_item with the same conditions as the SQL (all-AWS deployment)

Both stores behave the same: a parse only starts while the assignment is still in question review
(qp_uploaded / qp_parsing / qp_parsed / qp_parse_failed, or no status yet), a result only lands
while its PDF (etag) is still the current one, and questions_version is bumped when questions are stored.
"""
from dataclasses import dataclass

from . import config, dynamo, pg_rest
from .pipeline import s3io

PARSEABLE = ('qp_uploaded', 'qp_parsing', 'qp_parsed', 'qp_parse_failed')


@dataclass(frozen=True)
class _Parse:
    """One parse kind: its RPC names and the item fields it owns."""
    rpc: str               # assignment_<rpc>_begin / _finish
    status: str            # status field
    parsing: str           # status while parsing
    parsed: str            # status once stored
    etag: str
    started_at: str
    error: str
    payload: str           # field whose presence in set_fields bumps version
    version: str
    parseable: tuple = None  # statuses a parse may start from (None: always)


QP = _Parse('qp_parse', 'qp_status', 'qp_parsing', 'qp_parsed', 'qp_source_etag', 'qp_parse_started_at',
            'qp_parse_error', 'questions', 'questions_version', PARSEABLE)
SOLUTION = _Parse('solution_parse', 'solution_status', 'solution_parsing', 'solution_parsed', 'solution_source_etag',
                  'solution_parse_started_at', 'solution_parse_error', 'model_answers', 'model_answers_version')


def _supabase():
    return config.database() == 'supabase'


def _table():
    return dynamo.table('assignments')


def _classify(kind, item, qp_id, etag):
    if not item or item.get('qp_id') != qp_id:
        return 'missing'
    status = item.get(kind.status)
    if kind.parseable is not None and status is not None and status not in kind.parseable:
        return 'locked'
    if status == kind.parsed and item.get(kind.etag) == etag:
        return 'duplicate'
    return 'started'


def _begin(kind, assignment_id, qp_id, etag, now):
    if _supabase():
        out = pg_rest.rpc(f'assignment_{kind.rpc}_begin',
                          {'p_assignment_id': assignment_id, 'p_qp_id': qp_id, 'p_etag': etag, 'p_now': now})
        return {'result': out.get('result'), 'questions': out.get('questions')}
    tbl = _table()
    item = dynamo.from_dynamo(tbl.get_item(Key={'assignment_id': assignment_id}, ConsistentRead=True).get('Item'))
    result = _classify(kind, item, qp_id, etag)
    if result != 'started':
        return {'result': result, 'questions': None}
    names = {'#qp': 'qp_id', '#st': kind.status, '#etag': kind.etag, '#at': kind.started_at, '#err': kind.error}
    values = {':qp': qp_id, ':parsing': kind.parsing, ':etag': etag, ':now': now}
    condition = '#qp = :qp'
    if kind.parseable is not None:
        allowed = []
        for i, status in enumerate(kind.parseable):
            values[f':s{i}'] = status
            allowed.append(f':s{i}')
        condition += f' AND (attribute_not_exists(#st) OR #st IN ({", ".join(allowed)}))'
    try:
        tbl.update_item(
            Key={'assignment_id': assignment_id},
            UpdateExpression='SET #st = :parsing, #etag = :etag, #at = :now REMOVE #err',
            ConditionExpression=condition,
            ExpressionAttributeNames=names,
            ExpressionAttributeValues=values,
        )
    except Exception as exc:  # noqa: BLE001 — only a lost race is expected here
        if not dynamo.is_conditional_check_failed(exc):
            raise
        return {'result': 'locked' if kind.parseable is not None else 'missing', 'questions': None}
    return {'result': 'started', 'questions': item.get('questions')}


def _finish(kind, assignment_id, qp_id, etag, set_fields, remove=()):
    if _supabase():
        return pg_rest.rpc(f'assignment_{kind.rpc}_finish', {
            'p_assignment_id': assignment_id, 'p_qp_id': qp_id, 'p_etag': etag,
            'p_set': set_fields, 'p_remove': list(remove)})
    # DynamoDB can't store a top-level None: such a field is removed (readers treat missing = null).
    remove = list(dict.fromkeys([*remove, *(key for key, value in set_fields.items() if value is None)]))
    set_fields = {key: value for key, value in set_fields.items() if value is not None}
    names = {'#qp': 'qp_id', '#st': kind.status, '#etag': kind.etag}
    values = {':qp': qp_id, ':etag': etag, ':parsing': kind.parsing}
    sets = []
    for i, (key, value) in enumerate(set_fields.items()):
        names[f'#k{i}'] = key
        values[f':v{i}'] = value
        sets.append(f'#k{i} = :v{i}')
    expression = 'SET ' + ', '.join(sets)
    if kind.payload in set_fields:
        names['#ver'] = kind.version
        values[':one'] = 1
        expression += ' ADD #ver :one'
    removable = [key for key in remove if key not in set_fields]
    if removable:
        for i, key in enumerate(removable):
            names[f'#r{i}'] = key
        expression += ' REMOVE ' + ', '.join(f'#r{i}' for i in range(len(removable)))
    try:
        _table().update_item(
            Key={'assignment_id': assignment_id},
            UpdateExpression=expression,
            ConditionExpression='#qp = :qp AND #etag = :etag AND #st = :parsing',
            ExpressionAttributeNames=names,
            ExpressionAttributeValues=dynamo.to_dynamo(values),
        )
    except Exception as exc:  # noqa: BLE001
        if not dynamo.is_conditional_check_failed(exc):
            raise
        return 'stale'
    return 'applied'


def qp_parse_begin(assignment_id, qp_id, etag, now):
    return _begin(QP, assignment_id, qp_id, etag, now)


def qp_parse_finish(assignment_id, qp_id, etag, set_fields, remove=()):
    return _finish(QP, assignment_id, qp_id, etag, set_fields, remove)


def solution_parse_begin(assignment_id, qp_id, etag, now):
    """Answer key: started | duplicate | missing (never locked: a key can always be read again)."""
    return _begin(SOLUTION, assignment_id, qp_id, etag, now)


def solution_parse_finish(assignment_id, qp_id, etag, set_fields, remove=()):
    return _finish(SOLUTION, assignment_id, qp_id, etag, set_fields, remove)


def has_parsed_answers(layout, bucket):
    """Any student sheet of this paper already turned into JSON (then the question structure is locked:
    grading.extract_qa_pairs matches answers to questions by position)."""
    page = s3io.s3().list_objects_v2(Bucket=bucket, Prefix=layout.parsed_json_prefix, MaxKeys=1)
    return bool(page.get('KeyCount') or page.get('Contents'))
