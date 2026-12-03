"""The jsonifier worker's writes to the assignments table: question-paper parse state (QP_PARSE_PLAN.md §1.4).

    qp_parse_begin(aid, qp, etag, now)        → {'result': started|duplicate|locked|missing, 'questions': [...]|None}
    qp_parse_finish(aid, qp, etag, set, rm)   → 'applied' | 'stale'
    has_parsed_answers(layout, bucket)        → True once any student sheet of this paper was parsed

config.database() picks the store, like grading.py:
  supabase  the two SECURITY DEFINER functions in backend/sql/004_qp_parse.sql via PostgREST RPC
            (the service-role key may call them and nothing else on gradeant.assignments: 005)
  dynamodb  get_item + update_item with the same conditions as the SQL (all-AWS deployment)

Both stores behave the same: a parse only starts while the assignment is still in question review
(qp_uploaded / qp_parsing / qp_parsed / qp_parse_failed, or no status yet), a result only lands
while its PDF (etag) is still the current one, and questions_version is bumped when questions are stored.
"""
from . import config, dynamo, pg_rest
from .pipeline import s3io

PARSEABLE = ('qp_uploaded', 'qp_parsing', 'qp_parsed', 'qp_parse_failed')


def _supabase():
    return config.database() == 'supabase'


def _table():
    return dynamo.table('assignments')


def _classify(item, qp_id, etag):
    if not item or item.get('qp_id') != qp_id:
        return 'missing'
    status = item.get('qp_status')
    if status is not None and status not in PARSEABLE:
        return 'locked'
    if status == 'qp_parsed' and item.get('qp_source_etag') == etag:
        return 'duplicate'
    return 'started'


def qp_parse_begin(assignment_id, qp_id, etag, now):
    if _supabase():
        out = pg_rest.rpc('assignment_qp_parse_begin',
                          {'p_assignment_id': assignment_id, 'p_qp_id': qp_id, 'p_etag': etag, 'p_now': now})
        return {'result': out.get('result'), 'questions': out.get('questions')}
    tbl = _table()
    item = dynamo.from_dynamo(tbl.get_item(Key={'assignment_id': assignment_id}, ConsistentRead=True).get('Item'))
    result = _classify(item, qp_id, etag)
    if result != 'started':
        return {'result': result, 'questions': None}
    names = {'#qp': 'qp_id', '#st': 'qp_status', '#etag': 'qp_source_etag', '#at': 'qp_parse_started_at', '#err': 'qp_parse_error'}
    values = {':qp': qp_id, ':parsing': 'qp_parsing', ':etag': etag, ':now': now}
    allowed = []
    for i, status in enumerate(PARSEABLE):
        values[f':s{i}'] = status
        allowed.append(f':s{i}')
    try:
        tbl.update_item(
            Key={'assignment_id': assignment_id},
            UpdateExpression='SET #st = :parsing, #etag = :etag, #at = :now REMOVE #err',
            ConditionExpression=f'#qp = :qp AND (attribute_not_exists(#st) OR #st IN ({", ".join(allowed)}))',
            ExpressionAttributeNames=names,
            ExpressionAttributeValues=values,
        )
    except Exception as exc:  # noqa: BLE001 — only a lost race is expected here
        if not dynamo.is_conditional_check_failed(exc):
            raise
        return {'result': 'locked', 'questions': None}
    return {'result': 'started', 'questions': item.get('questions')}


def qp_parse_finish(assignment_id, qp_id, etag, set_fields, remove=()):
    if _supabase():
        return pg_rest.rpc('assignment_qp_parse_finish', {
            'p_assignment_id': assignment_id, 'p_qp_id': qp_id, 'p_etag': etag,
            'p_set': set_fields, 'p_remove': list(remove)})
    # DynamoDB can't store a top-level None: such a field is removed (readers treat missing = null).
    remove = list(dict.fromkeys([*remove, *(key for key, value in set_fields.items() if value is None)]))
    set_fields = {key: value for key, value in set_fields.items() if value is not None}
    names = {'#qp': 'qp_id', '#st': 'qp_status', '#etag': 'qp_source_etag'}
    values = {':qp': qp_id, ':etag': etag, ':parsing': 'qp_parsing'}
    sets = []
    for i, (key, value) in enumerate(set_fields.items()):
        names[f'#k{i}'] = key
        values[f':v{i}'] = value
        sets.append(f'#k{i} = :v{i}')
    expression = 'SET ' + ', '.join(sets)
    if 'questions' in set_fields:
        names['#ver'] = 'questions_version'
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


def has_parsed_answers(layout, bucket):
    """Any student sheet of this paper already turned into JSON (then the question structure is locked:
    grading.extract_qa_pairs matches answers to questions by position)."""
    page = s3io.s3().list_objects_v2(Bucket=bucket, Prefix=layout.parsed_json_prefix, MaxKeys=1)
    return bool(page.get('KeyCount') or page.get('Contents'))
