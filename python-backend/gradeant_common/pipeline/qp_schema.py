"""Parsed question papers: validation and the grader's schema files (QP_PARSE_PLAN.md §1.2–§1.5).

The stored form (assignments item.questions) is a FLAT list, one entry per gradable unit:

    {"question_number": "2", "subpart": "a", "question": "...", "max_marks": 3,
     "ocr_confidence": 0.82, "is_latex": false, "question_reviewed_at": null, "question_reviewed_by": null}

It is the source of truth. The S3 files the pipeline reads are derived from it here:

    to_grader_schema → QP_schemas_json/<qp>_schema.json   (grading.extract_qa_pairs reads it)
    to_answer_schema → QP_schemas_answers/<qp>_schema_answer.txt   (jsonify.to_json fills it)

Both keep the flat list's order. extract_qa_pairs matches a student's answers to questions BY
POSITION, so the order and the (question_number, subpart) structure must not change once a
student sheet has been parsed (structure_key is what callers compare).

The model's reply is untrusted (it is shaped by the PDF's text): validate_parsed re-checks every
field, drops unknown keys and caps sizes. Question text is kept as plain data, never interpreted.
The Node twin is backend/src/services/workflow/qpSchema.js; tests/fixtures/qp_schema pins both.
"""
import json
import re

from . import PipelineInputError

MAX_QUESTIONS = 150
MAX_TEXT = 2000
MAX_MARKS = 1000

_QNUM = re.compile(r'^[0-9]{1,3}[A-Za-z]?$')
_SUBPART = re.compile(r'^(?:[a-z]{1,2}|[ivx]{1,5})$')
_CONTROL = re.compile('[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]')

# Gemini structured output (response_json_schema). The reply is validated again below.
QP_PARSE_SCHEMA = {
    'type': 'object',
    'properties': {
        'questions': {
            'type': 'array',
            'items': {
                'type': 'object',
                'properties': {
                    'question_number': {'type': 'string', 'description': 'As printed, e.g. "1", "2", "3b".'},
                    'subpart': {'type': ['string', 'null'], 'description': 'e.g. "a", "ii"; null if none.'},
                    'question': {'type': 'string', 'description': 'The full text of this question or subpart.'},
                    'max_marks': {'type': ['number', 'null'], 'description': 'Marks printed for it; null if not shown.'},
                    'confidence': {'type': 'number', 'description': '0..1: how sure the text was read correctly.'},
                },
                'required': ['question_number', 'subpart', 'question', 'max_marks', 'confidence'],
            },
        },
    },
    'required': ['questions'],
}


def clean_text(value):
    """Plain text: control characters removed, trimmed, capped. Raises if not a string."""
    if not isinstance(value, str):
        raise PipelineInputError('Question text must be a string.')
    text = _CONTROL.sub('', value).strip()
    if len(text) > MAX_TEXT:
        raise PipelineInputError(f'Question text is longer than {MAX_TEXT} characters.')
    return text


def norm_question_number(value):
    if isinstance(value, bool):
        raise PipelineInputError('Bad question number.')
    if isinstance(value, (int, float)) and float(value).is_integer():
        value = str(int(value))
    if not isinstance(value, str):
        raise PipelineInputError('Bad question number.')
    value = value.strip().rstrip('.)').lstrip('Qq').strip()
    if not _QNUM.match(value):
        raise PipelineInputError(f'Bad question number {value[:20]!r}.')
    return value


def norm_subpart(value):
    if value is None:
        return None
    if not isinstance(value, str):
        raise PipelineInputError('Bad subpart.')
    value = value.strip().strip('()').rstrip('.)').strip().lower()
    if not value:
        return None
    if not _SUBPART.match(value):
        raise PipelineInputError(f'Bad subpart {value[:20]!r}.')
    return value


def norm_marks(value):
    """A number in [0, MAX_MARKS], or None (the teacher fills it in before confirming)."""
    if value is None:
        return None
    if isinstance(value, bool):
        raise PipelineInputError('Bad marks value.')
    if isinstance(value, str):
        try:
            value = float(value.strip())
        except ValueError:
            raise PipelineInputError('Bad marks value.') from None
    if not isinstance(value, (int, float)) or value != value or not 0 <= value <= MAX_MARKS:
        raise PipelineInputError('Marks must be a number between 0 and 1000.')
    return int(value) if float(value).is_integer() else float(value)


def _confidence(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value != value:
        return None
    return round(min(1.0, max(0.0, float(value))), 3)


def _check_structure(flat):
    if not flat:
        raise PipelineInputError('No questions were found in the question paper.')
    if len(flat) > MAX_QUESTIONS:
        raise PipelineInputError(f'More than {MAX_QUESTIONS} questions.')
    seen, whole, split = set(), set(), set()
    for q in flat:
        key = (q['question_number'], q['subpart'])
        if key in seen:
            raise PipelineInputError(f'Question {q["question_number"]}{q["subpart"] or ""} appears twice.')
        seen.add(key)
        (split if q['subpart'] else whole).add(q['question_number'])
    both = whole & split
    if both:
        raise PipelineInputError(f'Question {sorted(both)[0]} is listed both whole and in subparts.')


def _group_order(flat):
    """Questions grouped by number in first-appearance order (subparts keep the paper's order)."""
    groups = {}
    for q in flat:
        groups.setdefault(q['question_number'], []).append(q)
    return list(groups.values())


def validate_parsed(obj):
    """The model's reply ({'questions': [...]}) → the flat stored list. Raises PipelineInputError."""
    if not isinstance(obj, dict) or not isinstance(obj.get('questions'), list):
        raise PipelineInputError('The reply is not a {"questions": [...]} object.')
    if len(obj['questions']) > MAX_QUESTIONS:
        raise PipelineInputError(f'More than {MAX_QUESTIONS} questions.')
    flat = []
    for raw in obj['questions']:
        if not isinstance(raw, dict):
            raise PipelineInputError('Each question must be an object.')
        text = clean_text(raw.get('question'))
        if not text:
            raise PipelineInputError('A question has no text.')
        flat.append({
            'question_number': norm_question_number(raw.get('question_number')),
            'subpart': norm_subpart(raw.get('subpart')),
            'question': text,
            'max_marks': norm_marks(raw.get('max_marks')),
            'ocr_confidence': _confidence(raw.get('confidence', raw.get('ocr_confidence'))),
            'is_latex': False,
            'question_reviewed_at': None,
            'question_reviewed_by': None,
        })
    _check_structure(flat)
    # Keep each question's entries together (a model may interleave them); the paper's order otherwise.
    return [q for group in _group_order(flat) for q in group]


def structure_key(flat):
    """The ordered (question_number, subpart) tuple the grader's positional matching depends on."""
    return tuple((str(q.get('question_number')), q.get('subpart') or None) for q in flat or [])


def marks_complete(flat):
    return bool(flat) and all(isinstance(q.get('max_marks'), (int, float)) and q['max_marks'] > 0 for q in flat)


def total_marks(flat):
    return sum(q['max_marks'] for q in flat or [] if isinstance(q.get('max_marks'), (int, float)))


def _sum_marks(entries):
    marks = [q.get('max_marks') for q in entries]
    if any(not isinstance(m, (int, float)) for m in marks):
        return None
    total = sum(marks)
    return int(total) if float(total).is_integer() else total


def to_grader_schema(flat):
    """Flat list → {'questions': [{question_number, description, max_marks[, subparts]}]}."""
    out = []
    for group in _group_order(flat):
        first = group[0]
        if len(group) == 1 and not first.get('subpart'):
            out.append({'question_number': first['question_number'], 'description': first['question'],
                        'max_marks': first.get('max_marks')})
            continue
        out.append({
            'question_number': first['question_number'],
            'description': '',
            'max_marks': _sum_marks(group),
            'subparts': [{'subpart': q['subpart'], 'description': q['question'], 'max_marks': q.get('max_marks')}
                         for q in group],
        })
    return {'questions': out}


def to_answer_schema(flat):
    """Flat list → the empty answer schema text the jsonifier asks the model to fill."""
    out = []
    for group in _group_order(flat):
        first = group[0]
        if len(group) == 1 and not first.get('subpart'):
            out.append({'question_number': first['question_number'], 'reply': ''})
        else:
            out.append({'question_number': first['question_number'],
                        'subparts': [{'subpart': q['subpart'], 'reply': ''} for q in group]})
    return json.dumps({'questions': out}, indent=2, ensure_ascii=False)


def merge_edits(stored, corrections, *, reviewer=None, now=None):
    """Apply teacher edits (text and/or marks) to the stored list → (new list, changed count).

    corrections: [{question_number, subpart?, corrected_question?, corrected_max_marks?, is_latex?}].
    The structure never changes here; an unknown (question_number, subpart) raises.
    """
    index = {(str(q['question_number']), q.get('subpart') or None): i for i, q in enumerate(stored)}
    out = [dict(q) for q in stored]
    changed = 0
    for c in corrections or []:
        if not isinstance(c, dict):
            raise PipelineInputError('Each correction must be an object.')
        key = (norm_question_number(c.get('question_number')), norm_subpart(c.get('subpart')))
        if key not in index:
            raise PipelineInputError(f'Question {key[0]}{key[1] or ""} is not on this paper.')
        q = out[index[key]]
        if 'corrected_question' in c:
            text = clean_text(c['corrected_question'])
            if not text:
                raise PipelineInputError("Question text can't be empty.")
            q['question'] = text
            q['is_latex'] = bool(c.get('is_latex', False))
        if 'corrected_max_marks' in c:
            q['max_marks'] = norm_marks(c['corrected_max_marks'])
        q['question_reviewed_at'] = now
        q['question_reviewed_by'] = reviewer
        changed += 1
    return out, changed
