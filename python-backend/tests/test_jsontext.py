"""Model replies holding students' LaTeX (live error 2026-12-08: "Failed to generate valid JSON after 3
attempts: JSONDecodeError: Invalid \\escape"), JSON mode for the fill step, and fitting the reply to the
question paper's answer schema (the grader pairs answers BY POSITION)."""
import json
import os
import sys

import pytest

ROOT = os.path.join(os.path.dirname(__file__), '..')
sys.path[:0] = [ROOT]

from gradeant_common.pipeline import PipelineInputError, grading, jsonify, jsontext, llm  # noqa: E402

BS = '\\'


# --- the parser -----------------------------------------------------------------

def test_the_live_error_single_backslash_latex_now_parses():
    reply = '```json\n{"questions": [{"question_number": "1", "reply": "x = ' + BS + 'sqrt{2} + ' + BS + 'alpha"}]}\n```'
    with pytest.raises(json.JSONDecodeError, match='Invalid'):
        json.loads(jsontext.outer_object(reply))  # what the original did
    data = jsontext.parse_object(reply)
    assert data['questions'][0]['reply'] == 'x = ' + BS + 'sqrt{2} + ' + BS + 'alpha'


@pytest.mark.parametrize('cmd', ['frac{1}{2}', 'times 3', 'theta', 'beta', 'nabla', 'rho', 'right)', 'text{m}',
                                 'neq 0', 'nu', 'tau', 'to 0', 'bar{x}', 'forall'])
def test_latex_that_looks_like_a_valid_escape_is_kept_not_turned_into_a_control_character(cmd):
    reply = '{"reply": "a ' + BS + cmd + ' b, ' + BS + 'sqrt{2}"}'
    assert jsontext.parse_object(reply)['reply'] == 'a ' + BS + cmd + ' b, ' + BS + 'sqrt{2}'


def test_real_newlines_tabs_and_unicode_escapes_stay():
    reply = '{"reply": "Step 1' + BS + 'nThen' + BS + 'ti) e.g.' + BS + 'ne.g. x' + BS + 'u00b2 ' + BS + '"q' + BS + '""}'
    assert jsontext.parse_object(reply)['reply'] == 'Step 1\nThen\ti) e.g.\ne.g. x² "q"'


def test_a_well_escaped_json_mode_reply_is_read_exactly():
    text = 'Line one\nnabla ' + BS + 'frac{a}{b} and ' + BS + 'times\ttab'
    reply = json.dumps({'reply': text})
    assert jsontext.repair_escapes(reply) == reply
    assert jsontext.parse_object(reply)['reply'] == text


def test_raw_newlines_inside_strings_and_doubled_braces():
    assert jsontext.parse_object('{"reply": "two\nlines"}')['reply'] == 'two\nlines'
    assert jsontext.parse_object('{{"marks_awarded": 2, "reasoning": "ok"}}')['marks_awarded'] == 2


def test_no_object_or_not_an_object():
    for bad in ('Sorry', '[1, 2]', '', None):
        with pytest.raises(ValueError):
            jsontext.parse_object(bad)
    with pytest.raises(ValueError):
        jsontext.parse_object('{"a": 1,, }')


def test_grader_marks_with_latex_reasoning():
    reply = '{"marks_awarded": 3, "reasoning": "Correct use of ' + BS + 'int_0^1 x' + BS + ',dx and ' + BS + 'frac{1}{2}"}'
    marks, reasoning = grading.parse_marks(reply, 5)
    assert marks == 3 and reasoning == 'Correct use of ' + BS + 'int_0^1 x' + BS + ',dx and ' + BS + 'frac{1}{2}'


# --- fitting the reply to the paper's schema ---------------------------------------

SCHEMA = json.dumps({'questions': [
    {'question_number': 1, 'reply': ''},
    {'question_number': 2, 'subparts': [{'subpart': 'a', 'reply': ''}, {'subpart': 'b', 'reply': ''}]},
    {'question_number': 3, 'reply': ''},
]})


def test_fit_keeps_the_papers_questions_and_order_whatever_the_model_did():
    model = {'questions': [
        {'question_number': 'Q3', 'reply': 'three'},          # out of order
        {'question_number': '9', 'reply': 'not on paper'},    # extra
        {'question_number': '2', 'subparts': [{'subpart': '2(b)', 'reply': 'two b'}, {'subpart': 'a', 'reply': 'two a'}]},
    ]}                                                        # Q1 missing
    data, unplaced = jsonify.fit_to_schema(model, SCHEMA)
    assert data == {'questions': [
        {'question_number': 1, 'reply': ''},
        {'question_number': 2, 'subparts': [{'subpart': 'a', 'reply': 'two a'}, {'subpart': 'b', 'reply': 'two b'}]},
        {'question_number': 3, 'reply': 'three'},
    ]}
    assert unplaced == 1


def test_fit_by_position_when_labels_are_missing_and_unsplit_answers_kept():
    model = {'questions': [{'reply': 'one'}, {'question_number': 2, 'reply': 'whole of two'},
                           {'question_number': 3, 'subparts': [{'subpart': 'i', 'reply': 'x'}, {'subpart': 'ii', 'reply': 'y'}]}]}
    data, unplaced = jsonify.fit_to_schema(model, SCHEMA)
    assert [q.get('reply') for q in data['questions']] == ['one', None, '(i) x\n\n(ii) y']
    assert data['questions'][1]['subparts'] == [{'subpart': 'a', 'reply': 'whole of two'}, {'subpart': 'b', 'reply': ''}]
    assert unplaced == 0


def test_fit_leaves_data_alone_when_the_schema_is_not_json():
    assert jsonify.fit_to_schema({'questions': []}, 'not json') == ({'questions': []}, 0)


# --- JSON mode ------------------------------------------------------------------------

class JsonModeLLM:
    def __init__(self, json_reply=None, json_error=None, text_reply=None):
        self.json_reply, self.json_error, self.text_reply = json_reply, json_error, text_reply
        self.calls = []

    def generate_json(self, prompt, schema, *, temperature, max_output_tokens, **_):
        self.calls.append(('json', schema))
        if self.json_error:
            raise self.json_error
        return self.json_reply

    def generate(self, prompt, *, temperature, max_output_tokens=None):
        self.calls.append(('text', None))
        return self.text_reply


def test_fill_uses_json_mode_with_the_answer_schema():
    fake = JsonModeLLM(json_reply=json.dumps({'questions': [{'question_number': '1', 'reply': BS + 'frac{1}{2}'}]}))
    data, _ = jsonify.to_json('seg', SCHEMA, fake)
    assert fake.calls == [('json', jsonify.ANSWER_JSON_SCHEMA)]
    assert data['questions'][0]['reply'] == BS + 'frac{1}{2}'


def test_json_mode_failing_falls_back_to_plain_replies():
    fake = JsonModeLLM(json_error=llm.LLMError('schema not supported'),
                       text_reply='{"questions": [{"question_number": 1, "reply": "' + BS + 'sqrt{2}"}]}')
    data, _ = jsonify.to_json('seg', SCHEMA, fake)
    assert [c[0] for c in fake.calls] == ['json', 'text']
    assert data['questions'][0]['reply'] == BS + 'sqrt{2}'


def test_a_cut_off_json_reply_is_never_retried_or_used():
    fake = JsonModeLLM(json_error=llm.LLMTruncated('limit'))
    with pytest.raises(llm.LLMTruncated):
        jsonify.to_json('seg', SCHEMA, fake)
    assert len(fake.calls) == 1


def test_still_fails_after_three_unusable_replies():
    fake = JsonModeLLM(json_reply='no json here')
    with pytest.raises(PipelineInputError, match='after 3 attempts'):
        jsonify.to_json('seg', SCHEMA, fake)
    assert len(fake.calls) == 3
