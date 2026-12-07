"""Answer keys: validation, matching to the paper's questions, and the approved rubric file
(SOLUTION_PARSE_PLAN.md §1.3, §1.5).

Stored form (assignments item.model_answers) is a flat list in the KEY's own numbering:

    {"question_number": "2", "subpart": "a", "answer": "...", "marking_notes": "...",
     "confidence": 0.9, "truncated": false}

Matching to the paper (item.questions) happens when the answers are READ, by (question_number,
subpart), never by position, so the key and the paper can be parsed in any order and a re-parsed
paper is matched again for free. Marks printed in a key are ignored: max_marks comes from the paper.

The model's reply is untrusted (shaped by the PDF): validate_answers re-checks every field, drops
unknown keys and caps sizes. Answer text is kept as plain data. The Node twin is
backend/src/services/workflow/solutionSchema.js; tests/fixtures/solution pins both.
"""
import json
import re

from . import PipelineInputError
from .qp_schema import _CONTROL, _confidence, _group_order, norm_question_number, norm_subpart

MAX_ANSWERS = 150
MAX_ANSWER = 4000          # same cap as rubric criteria
MAX_NOTES = 1000
MAX_TOTAL_BYTES = 200_000  # keeps a DynamoDB item well under its 400 KB limit
MAX_LABELS = 20

_SPLIT_LABEL = re.compile(r'^\s*[Qq]?\s*(\d{1,3})\s*[.(\-]?\s*([a-z]{1,2}|[ivx]{1,5})\s*\)?\s*\.?\s*$', re.I)
_TRAILING_LETTER = re.compile(r'^(\d{1,3})([a-z])$')


class SolutionParseError(PipelineInputError):
    """A key that can't be used. code is one of unreadable, no_answers, too_long, no_match."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


# Gemini structured output (response_json_schema). The reply is validated again below.
SOLUTION_PARSE_SCHEMA = {
    'type': 'object',
    'properties': {
        'answers': {
            'type': 'array',
            'items': {
                'type': 'object',
                'properties': {
                    'question_number': {'type': 'string', 'description': 'As printed, e.g. "1", "2", "3b".'},
                    'subpart': {'type': ['string', 'null'], 'description': 'e.g. "a", "ii"; null if none.'},
                    'answer': {'type': 'string', 'description': 'The model answer, copied faithfully.'},
                    'marking_notes': {'type': ['string', 'null'],
                                      'description': 'How marks are awarded, if the key says; null if not.'},
                    'confidence': {'type': 'number', 'description': '0..1: how sure the text was read correctly.'},
                },
                'required': ['question_number', 'subpart', 'answer', 'marking_notes', 'confidence'],
            },
        },
    },
    'required': ['answers'],
}


def _plain(value, cap):
    """→ (text, truncated). Non-strings become ''."""
    if not isinstance(value, str):
        return '', False
    text = _CONTROL.sub('', value).strip()
    return (text[:cap], True) if len(text) > cap else (text, False)


def norm_label(question_number, subpart):
    """(question_number, subpart) as printed → normalized pair. Also accepts '1(a)', 'Q1.a', '2-ii'
    with no separate subpart. Raises PipelineInputError if it can't be read."""
    try:
        return norm_question_number(question_number), norm_subpart(subpart)
    except PipelineInputError:
        if subpart not in (None, '') or not isinstance(question_number, str):
            raise
        m = _SPLIT_LABEL.match(question_number)
        if not m:
            raise
        return norm_question_number(m.group(1)), norm_subpart(m.group(2).lower())


def canon(question_number, subpart):
    """Lookup key: '3b' with no subpart and ('3', 'b') are the same unit."""
    qn, sub = str(question_number), subpart or None
    if sub is None:
        m = _TRAILING_LETTER.match(qn)
        if m:
            return m.group(1), m.group(2)
    return qn, sub


def label(question_number, subpart):
    return f'Q{question_number}{subpart or ""}'


def validate_answers(obj):
    """The model's reply ({'answers': [...]}) → the stored list. Raises SolutionParseError.

    Entries whose label can't be read or whose answer is empty are dropped (a key often has
    headings and notes that aren't answers); repeated labels are joined (alternative answers).
    """
    if not isinstance(obj, dict) or not isinstance(obj.get('answers'), list):
        raise SolutionParseError('unreadable', 'The reply is not an {"answers": [...]} object.')
    if len(obj['answers']) > MAX_ANSWERS * 2:
        raise SolutionParseError('too_long', f'More than {MAX_ANSWERS} answers.')
    out, index = [], {}
    for raw in obj['answers']:
        if not isinstance(raw, dict):
            continue
        try:
            qn, sub = norm_label(raw.get('question_number'), raw.get('subpart'))
        except PipelineInputError:
            continue
        answer, cut = _plain(raw.get('answer'), MAX_ANSWER)
        if not answer:
            continue
        notes, _ = _plain(raw.get('marking_notes'), MAX_NOTES)
        key = canon(qn, sub)
        if key in index:  # the same unit twice: keep both answers
            prev = out[index[key]]
            joined, cut2 = _plain(f'{prev["answer"]}\n\n{answer}', MAX_ANSWER)
            prev['answer'] = joined
            prev['truncated'] = prev['truncated'] or cut or cut2
            if notes:
                prev['marking_notes'], _ = _plain('\n'.join(x for x in (prev['marking_notes'], notes) if x), MAX_NOTES)
            continue
        index[key] = len(out)
        out.append({
            'question_number': qn,
            'subpart': sub,
            'answer': answer,
            'marking_notes': notes,
            'confidence': _confidence(raw.get('confidence')),
            'truncated': cut,
        })
    if not out:
        raise SolutionParseError('no_answers', 'No answers were found in the answer key.')
    if len(out) > MAX_ANSWERS:
        raise SolutionParseError('too_long', f'More than {MAX_ANSWERS} answers.')
    if len(json.dumps(out, ensure_ascii=False).encode('utf-8')) > MAX_TOTAL_BYTES:
        raise SolutionParseError('too_long', 'The answer key is too long to store.')
    return out


def match_answers(questions, answers):
    """Paper questions (flat stored list) + stored answers → (rows, report).

    rows: one per question, in the paper's order:
        {question_number, subpart, answer, marking_notes, confidence, match}
    match: 'exact'; 'whole_question' (the key answers the question whole, the paper splits it: the
    whole answer goes on each subpart); 'joined_subparts' (the key splits it, the paper doesn't:
    the parts are joined with labels); 'missing' (no answer, empty text).
    report: {matched, total, missing: [labels], extra: [labels]} (label lists capped at 20).
    """
    by_key = {canon(a['question_number'], a.get('subpart')): a for a in answers or []}
    by_number = {}
    for key, a in by_key.items():
        by_number.setdefault(key[0], []).append((key[1], a))
    used, rows, missing = set(), [], []
    for q in questions or []:
        qn, sub = str(q['question_number']), q.get('subpart') or None
        key = canon(qn, sub)
        hit, how = by_key.get(key), 'exact'
        if hit:
            used.add(key)
        elif key[1] and (key[0], None) in by_key:
            hit, how = by_key[(key[0], None)], 'whole_question'
            used.add((key[0], None))
        elif key[1] is None and any(s for s, _ in by_number.get(key[0], [])):
            parts = [(s, a) for s, a in by_number[key[0]] if s]
            used.update((key[0], s) for s, _ in parts)
            text, _ = _plain('\n'.join(f'({s}) {a["answer"]}' for s, a in parts), MAX_ANSWER)
            notes, _ = _plain('\n'.join(f'({s}) {a["marking_notes"]}' for s, a in parts if a['marking_notes']), MAX_NOTES)
            confs = [a['confidence'] for _, a in parts if a.get('confidence') is not None]
            hit = {'answer': text, 'marking_notes': notes, 'confidence': min(confs) if confs else None}
            how = 'joined_subparts'
        if not hit:
            how = 'missing'
            missing.append(label(qn, sub))
        rows.append({
            'question_number': qn,
            'subpart': sub,
            'answer': hit['answer'] if hit else '',
            'marking_notes': hit['marking_notes'] if hit else '',
            'confidence': hit.get('confidence') if hit else None,
            'match': how,
        })
    extra = [label(*k) for k in by_key if k not in used]
    total = len(rows)
    return rows, {'matched': total - len(missing), 'total': total,
                  'missing': missing[:MAX_LABELS], 'extra': extra[:MAX_LABELS]}


def rubric_with_answers(rubric_items, questions, model_answers):
    """The standard method's starting rubric: the default items (title, marks, empty criteria) with
    each question's matched model answer. Marking notes pre-fill empty criteria (decision O4). A question
    the key doesn't answer keeps the item's own standard_answer (applying a newer key never blanks one)."""
    rows, _ = match_answers(questions, model_answers)
    by_key = {canon(r['question_number'], r['subpart']): r for r in rows}
    out = []
    for item in rubric_items:
        row = by_key.get(canon(item['question_number'], item.get('subpart')))
        merged = dict(item)
        # A question the key doesn't answer keeps what the teacher already has (e.g. an approved answer).
        merged['standard_answer'] = (row['answer'] if row and row['answer'] else '') or str(item.get('standard_answer') or '')
        merged['match'] = row['match'] if row else 'missing'
        merged['answer_confidence'] = row['confidence'] if row else None
        if row and not merged.get('criteria') and row['marking_notes']:
            merged['criteria'] = row['marking_notes']
        out.append(merged)
    return out


def to_rubric_json(questions, rubric, *, version, method):
    """Approved rubric → the grader's rubric_jsons/<qp>_rubric.json.

    Same grouping and order as qp_schema.to_grader_schema, because grading.extract_qa_pairs reads it
    BY POSITION. Each entry also carries question_number/subpart so the regrade can look answers up
    by key. standard_answer is written only for the standard method (decision O6).
    """
    by_key = {canon(r['question_number'], r.get('subpart')): r for r in rubric or []}
    with_answer = method == 'standard'

    def entry(q, **base):
        r = by_key.get(canon(q['question_number'], q.get('subpart'))) or {}
        out = {**base, 'rubric': str(r.get('criteria') or '')}
        if with_answer:
            out['standard_answer'] = str(r.get('standard_answer') or '')
        return out

    out = []
    for group in _group_order(questions or []):
        first = group[0]
        if len(group) == 1 and not first.get('subpart'):
            out.append(entry(first, question_number=first['question_number']))
            continue
        out.append({'question_number': first['question_number'], 'rubric': '',
                    'subparts': [entry(q, subpart=q['subpart']) for q in group]})
    return {'source': 'approved', 'method': method, 'rubric_version': version, 'questions': out}


PENDING_RUBRIC = {'source': 'pending', 'questions': []}
