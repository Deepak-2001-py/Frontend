"""Reading JSON out of model replies that carry students' maths.

Model replies are JSON written by a language model, and the strings inside are students' answers: LaTeX
such as \\sqrt, \\alpha or \\left breaks json.loads ("Invalid \\escape"), and LaTeX that happens to be a
valid JSON escape is worse: \\frac, \\times, \\theta, \\beta, \\nabla, \\rho load "fine" as a form feed,
tab, backspace, newline or carriage return and the answer is silently changed. parse_object() reads such
replies without losing a character:

  - a backslash that doesn't start a valid JSON escape is kept as a literal backslash
  - \\b and \\f followed by a letter are kept literal (no student writes a backspace or form feed)
  - \\n, \\t, \\r are kept literal only when they start a known LaTeX command (\\nabla, \\times, \\rho...);
    otherwise they stay a newline / tab / carriage return
  - raw newlines and tabs inside strings are accepted (strict=False)
"""
import json
import re

# LaTeX commands starting with n / t / r — the only letters whose escapes are both valid JSON and common.
_LATEX_NTR = {
    # Not \\ne or \\ni: a newline before "e.g." or "i)" is common in answers.
    'n': ('abla', 'eq', 'eg', 'u', 'ot', 'otin', 'mid', 'leq', 'geq', 'ewline', 'exists', 'parallel',
          'subseteq', 'supseteq', 'warrow', 'earrow', 'Rightarrow', 'Leftarrow', 'cong', 'sim'),
    't': ('imes', 'heta', 'ext', 'extbf', 'extit', 'extrm', 'extsf', 'exttt', 'extstyle', 'an', 'anh', 'au',
          'o', 'frac', 'binom', 'ilde', 'op', 'riangle', 'riangleq', 'herefore', 'hinspace'),
    'r': ('ho', 'ight', 'ightarrow', 'ightleftharpoons', 'angle', 'ceil', 'floor', 'm', 'brace', 'brack',
          'ef', 'oot', 'aisebox', 'vert', 'Vert'),
}
_LATEX_AFTER = {k: re.compile(r'(?:%s)(?![A-Za-z])' % '|'.join(sorted(v, key=len, reverse=True)))
                for k, v in _LATEX_NTR.items()}
_ESCAPE = re.compile(r'\\(u[0-9a-fA-F]{4}|.)', re.DOTALL)
_VALID = set('"\\/bfnrt')


def repair_escapes(text):
    """JSON text → the same text with every backslash that would break or change a student's LaTeX doubled.
    Valid escapes (\\\\, \\", \\/, \\uXXXX, and newline/tab escapes that aren't LaTeX) are left alone.

    A reply that already writes LaTeX as \\\\frac and has no broken escape (what JSON mode returns) is
    returned unchanged: there every \\n really is a newline."""
    tokens = [m.group(1) for m in _ESCAPE.finditer(text)]
    if '\\' in tokens and all(t in _VALID or len(t) == 5 for t in tokens):
        if re.search(r'\\\\[A-Za-z]', text):
            return text

    def fix(m):
        token = m.group(1)
        if token in ('"', '\\', '/') or len(token) == 5:  # len 5: a real \\uXXXX escape
            return m.group(0)
        after = text[m.end():m.end() + 1]
        if token in 'bf':
            return '\\\\' + token if after.isalpha() else m.group(0)
        if token in 'ntr':
            return '\\\\' + token if _LATEX_AFTER[token].match(text, m.end()) else m.group(0)
        return '\\\\' + token  # not a JSON escape at all: \\alpha, \\sqrt, \\left, \\{, \\u not followed by hex...

    return _ESCAPE.sub(fix, text)


def outer_object(reply):
    """The text from the first '{' to the last '}', or None. Skips ```json fences and chatter around it."""
    if not isinstance(reply, str):
        return None
    start, end = reply.find('{'), reply.rfind('}') + 1
    return reply[start:end] if start != -1 and end > start else None


def parse_object(reply):
    """Model reply → dict. ValueError (json.JSONDecodeError is one) when there is no usable JSON object.
    The message never quotes the reply: replies hold students' answers."""
    blob = outer_object(reply)
    if blob is None:
        raise ValueError('No JSON object in the reply')
    try:
        data = json.loads(repair_escapes(blob), strict=False)
    except json.JSONDecodeError:
        # The grader's prompt shows '{{ ... }}'; a model may echo the doubled braces.
        if blob.startswith('{{') and blob.endswith('}}'):
            data = json.loads(repair_escapes(blob[1:-1]), strict=False)
        else:
            raise
    if not isinstance(data, dict):
        raise ValueError('The JSON in the reply is not an object')
    return data
