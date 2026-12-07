"""Answer-sheet PDF → transcript → segregated answers → JSON in the question paper's schema.

Port of lambda_python_files/excute_jsonifier.py (transcription) and jsonifier.py
(JsonifierProcessor.process_file). Prompts are VERBATIM. Differences, by design:
  - the PDF goes to the model as inline bytes (no Files API upload left behind)
  - a model failure in segregation / JSON conversion raises (the message is retried), instead of
    writing the error text into the pipeline as if it were an answer
  - the JSON is written ONCE (the original wrote it twice → the grader ran twice)
  - the root folder comes from the key, not a hard-coded 'Data_warehouse'
"""
import json
import logging
from concurrent.futures import ThreadPoolExecutor

from ..config import env_int
from ..http import log as _log
from . import PipelineInputError, llm, pdf, s3io
from .llm import LLMError

log = logging.getLogger(__name__)

# excute_jsonifier.py PROMPT / GENERATION_CONFIG
TRANSCRIBE_PROMPT = "TASK - Transcribe this document. Output- Transcribed document "
TRANSCRIBE_CONFIG = {'max_output_tokens': 5120, 'temperature': 0.6}

# excute_jsonifier.py parse_pdf_with_gemini_text_method improvement_prompt. Written with explicit
# escapes: the original has trailing spaces that editors strip (test_prompts_match_original pins it).
IMPROVE_PROMPT = (
    '\n'
    '        Please analyze and improve the following text extracted from a PDF document. \n'
    '        Your task is to:\n'
    '        1. Clean up any formatting issues or OCR errors\n'
    '        2. Ensure proper sentence structure and paragraph breaks\n'
    '        3. Maintain the original meaning and content\n'
    '        4. Remove any duplicate content that might have occurred during extraction\n'
    '        5. Organize the content in a readable format\n'
    '        \n'
    '        Please provide the cleaned and improved text:\n'
    '        '
)

# jsonifier.py default_config
STRUCTURE_CONFIG = {'max_output_tokens': 8192, 'temperature': 0.6}
JSON_ATTEMPTS = 3

# The limits actually used (2026-12-08). The originals above (kept for the parity test) cut long sheets
# short: gemini-3.5-flash spends part of max_output_tokens on thinking, so a 5,120-token budget for a
# whole 5-7 page sheet returned about one page, silently. Now every page is read on its own call, every
# call gets a large budget, and a reply that still hits the limit fails the sheet instead of being used.
PAGE_TRANSCRIBE_CONFIG = {'max_output_tokens': 32768, 'temperature': 0.6}
LONG_STRUCTURE_CONFIG = {'max_output_tokens': 65536, 'temperature': 0.6}
BLANK_PAGE = '[This page has no writing.]'


def segregation_prompt(qp_text):
    """jsonifier.py get_prompt_segregation (the transcript is appended after it)."""
    return (
        "You are an expert examiner. You are given a Question Paper and a Text. Your task is to segregate the given Text into different answer numbers based on the Question Paper.\n"
        "If you are unsure about the answer number for a particular part of the text, reason based on the Question Paper to find the correct answer number.\n"
        "If you find any misnumbered answers in the provided Text based on the Question Paper, correct the answer number.\n"
        "If the text contains parts that do not have answer numbers, reason based on the Question Paper to assign the correct answer number to those parts.\n"
        "If the text for some subpart of a question is missing, it can be inside other subparts of questions (e.g., 2a contains the answer for 2b, 2c, etc.). Ensure that these parts are correctly identified and segregated.\n"
        "Do not create any subparts that are not in the Question Paper.\n"
        "Do not make any corrections to the text. Do not modify or remove the Text content; segregate it as it is.\n"
        "Return a JSON object mapping answer numbers to their corresponding answers.\n"
        f"#Question Paper:\n{qp_text}\n\n#Text: "
    )


def schema_prompt(schema_text):
    """jsonifier.py get_prompt_schema (the segregated answers are appended after it)."""
    return (
        f"Please fill the given Text in the following JSON Schema. \nStrict Rules:"
        f"1.Schema Compliance: The output must adhere exactly to the provided schema. Do not add or modify any fields beyond what is specified."
        f"2.Do not add/remove anything to 'Text' content. Ensure the full text, including any JSON content within the 'Text' section, is mapped correctly to the corresponding Questions in the JSON Schema reply."
        f"""3.Subparts should always be within a "subparts" array, even if there's only one."""
        f"4.Do not create subparts that are not explicitly mentioned in the input text.\n"
        f"#JSON Schema: {schema_text}\n\n# Text:\n"
    )


def output_to_json(response):
    """jsonifier.py output_to_json → (dict, None) or (None, error)."""
    try:
        start = response.find('{')
        end = response.rfind('}') + 1
        if start == -1 or end == -1 or start >= end:
            return None, 'No valid JSON object found in the response.'
        data = json.loads(response[start:end])
        if not isinstance(data, dict):
            return None, 'The JSON in the response is not an object.'
        return data, None
    except ValueError as exc:
        return None, f'JSONDecodeError: {exc}. Raw response length: {len(response)}'


def _usage():
    return llm.last_usage()


def transcribe_page(index, page_bytes, whole_pdf, client):
    """One page → (text, how). how: 'model' | 'text_layer' | 'blank'. Raises when the page can't be read
    completely (a cut-off reply, a blocked reply, or a model failure with no text layer to fall back on):
    a missing page must fail the sheet, never be skipped quietly."""
    try:
        text = client.transcribe_pdf(page_bytes, TRANSCRIBE_PROMPT, **PAGE_TRANSCRIBE_CONFIG)
        if text and text.strip():
            return text.strip(), 'model'
        failure = llm.LLMEmpty('empty transcript')
    except (llm.LLMTruncated, llm.LLMBlocked):
        raise
    except LLMError as exc:
        failure = exc
    # The model gave nothing usable: a digital PDF still has its text layer, which is complete.
    layer = pdf.page_text(whole_pdf, index).strip()
    if layer:
        return layer, 'text_layer'
    if isinstance(failure, llm.LLMEmpty):
        return BLANK_PAGE, 'blank'
    raise LLMError(f'Page {index + 1} could not be read: {failure}')


def transcribe(pdf_bytes, client):
    """Answer sheet → one transcript with a '--- Page n ---' header per page, every page read on its own
    model call (in parallel). Logs counts only (pages, characters, tokens) — never the text."""
    pages = pdf.split_pages(pdf_bytes)
    if not pages:
        raise PipelineInputError('The answer sheet PDF could not be opened')
    workers = max(1, min(len(pages), env_int('JSONIFIER_PAGE_WORKERS', 4)))

    def one(i):
        text, how = transcribe_page(i, pages[i], pdf_bytes, client)
        return text, how, _usage()

    with ThreadPoolExecutor(max_workers=workers) as pool:
        results = list(pool.map(one, range(len(pages))))

    stats = [{'page': i + 1, 'chars': len(t), 'source': how, **{k: u.get(k) for k in ('output_tokens', 'thinking_tokens')}}
             for i, (t, how, u) in enumerate(results)]
    blank = [s['page'] for s in stats if s['source'] == 'blank']
    _log('info', 'jsonifier: transcribed', pages=len(pages), chars=sum(s['chars'] for s in stats),
         blank_pages=blank, per_page=stats)
    if len(blank) == len(pages):
        raise PipelineInputError('No writing was found on any page of the answer sheet')
    return '\n\n'.join(f'--- Page {i + 1} of {len(pages)} ---\n{t}' for i, (t, _, _) in enumerate(results))


def segregate(transcript, qp_text, client):
    reply = client.generate(segregation_prompt(qp_text) + transcript, **LONG_STRUCTURE_CONFIG)
    _log('info', 'jsonifier: answers sorted by question', chars_in=len(transcript), chars_out=len(reply), **_usage())
    return reply


def to_json(segregated, schema_text, client, attempts=JSON_ATTEMPTS):
    """Up to `attempts` model calls until the reply holds a JSON object → (data, last reply)."""
    error, response = 'No attempt made', ''
    for _ in range(attempts):
        response = client.generate(schema_prompt(schema_text) + segregated, **LONG_STRUCTURE_CONFIG)
        data, error = output_to_json(response)
        if error is None:
            return data, response
    raise PipelineInputError(f'Failed to generate valid JSON after {attempts} attempts: {error}')


def _leaves(questions):
    """(label, reply) for every answer slot of the filled schema (qp_schema.answer_schema's shape:
    {question_number, reply} or {question_number, subparts: [{subpart, reply}]})."""
    for q in questions if isinstance(questions, list) else []:
        if not isinstance(q, dict):
            continue
        number = str(q.get('question_number', '?'))
        subs = q.get('subparts')
        if isinstance(subs, list) and subs:
            for s in subs:
                if isinstance(s, dict):
                    yield number + str(s.get('subpart') or ''), s.get('reply')
        else:
            yield number, q.get('reply')


def completeness(data):
    """{'slots', 'answered', 'empty': [labels]} for the filled schema — numbers and labels only."""
    leaves = list(_leaves((data or {}).get('questions')))
    empty = [label for label, reply in leaves if not (isinstance(reply, str) and reply.strip())]
    return {'slots': len(leaves), 'answered': len(leaves) - len(empty), 'empty': empty}


def process(bucket, layout, stem, pdf_bytes, client):
    """Writes Parsed_pdfs/{text,JSON_Seg,JSON_Text}/<stem>.txt, then JSON/<stem>.json once (→ grader)."""
    # Inputs first, so a missing QP fails before any model call (the teacher may still be uploading).
    for key, what in ((layout.qp_pdf, 'Question-paper PDF'), (layout.qp_schema_answer_txt, 'Question-paper answer schema')):
        if not s3io.exists(bucket, key):
            raise PipelineInputError(f'{what} not found: {key}')
    qp_text = pdf.plain_text(s3io.read_bytes(bucket, layout.qp_pdf))
    schema_text = s3io.read_bytes(bucket, layout.qp_schema_answer_txt).decode('utf-8', errors='ignore')

    transcript = transcribe(pdf_bytes, client)
    s3io.write_text(bucket, layout.parsed_text(stem), transcript)

    segregated = segregate(transcript, qp_text, client)
    s3io.write_text(bucket, layout.parsed_seg(stem), segregated)

    data, reply = to_json(segregated, schema_text, client)
    report = completeness(data)
    _log('warning' if report['empty'] else 'info', 'jsonifier: answers found', assignment_id=layout.assignment_id,
         qp_id=layout.qp_id, student_id=stem, **report)
    s3io.write_text(bucket, layout.parsed_json_text(stem), reply)
    s3io.write_text(bucket, layout.parsed_json(stem), json.dumps(data, indent=2, ensure_ascii=False), 'application/json')
    return layout.parsed_json(stem)
