"""LLM client interface for the pipeline (google-genai SDK, Gemini).

    get_client('grade') / get_client('parse') → GEMINI_MODEL (default DEFAULT_MODEL)
One model for every AI call in GradeAnt: grading, reading answer sheets, rubric drafting and the
teacher assistant (gradeant_common/ai.py, backend/src/ai/index.js use the same setting).
PIPELINE_LLM=gemini is the only provider.

Failures never turn into answer text (the original graded "ERROR: ..." strings as 0 marks):
after PIPELINE_LLM_RETRIES attempts an LLMError is raised. The key comes from
secrets.gemini_api_key() and is checked on first use, not at import.
"""
import re
import threading
import time
from typing import Optional, Protocol

from .. import secrets
from ..config import env, env_int

DEFAULT_MODEL = 'gemini-3.5-flash'
PURPOSES = ('grade', 'parse')


def model_name():
    """GEMINI_MODEL, or the default. The single place the Python side names the model."""
    return env('GEMINI_MODEL', DEFAULT_MODEL)

_RETRYABLE = ('429', 'resource_exhausted', 'quota', 'rate', '500', '502', '503', '504', 'unavailable', 'internal', 'deadline')


class LLMError(Exception):
    """The model could not produce an answer (after retries), or isn't configured."""


class LLMTruncated(LLMError):
    """The reply hit max_output_tokens (thinking tokens count too): the text is incomplete. Never used."""


class LLMEmpty(LLMError):
    """The model finished normally but wrote nothing (e.g. a blank page), on every attempt."""


class LLMBlocked(LLMError):
    """The model stopped for a non-retryable reason (safety, recitation, ...): the text can't be trusted."""


_usage = threading.local()


def last_usage():
    """Token counts and stop reason of this thread's last model call (counts only, never text)."""
    return dict(getattr(_usage, 'value', None) or {})


def _finish_name(response):
    candidates = getattr(response, 'candidates', None) or []
    reason = getattr(candidates[0], 'finish_reason', None) if candidates else None
    if reason is None:
        return None
    return str(getattr(reason, 'name', reason)).rsplit('.', 1)[-1].upper()


def _record_usage(response, finish):
    meta = getattr(response, 'usage_metadata', None)
    _usage.value = {
        'finish': finish,
        'prompt_tokens': getattr(meta, 'prompt_token_count', None),
        'output_tokens': getattr(meta, 'candidates_token_count', None),
        'thinking_tokens': getattr(meta, 'thoughts_token_count', None),
    }


class LLMClient(Protocol):
    def generate(self, prompt: str, *, temperature: float, max_output_tokens: Optional[int] = None) -> str: ...

    def transcribe_pdf(self, pdf_bytes: bytes, prompt: str, *, temperature: float, max_output_tokens: int) -> str: ...

    def generate_json(self, prompt: str, schema: dict, *, pdf_bytes: Optional[bytes] = None, system: Optional[str] = None,
                      temperature: float, max_output_tokens: int) -> str: ...


def retry_delay_from(message: str) -> Optional[int]:
    """The server's suggested wait, if the error text carries one (port of grader_lambda._extract_retry_delay)."""
    for pattern in (r'retry_delay\s*\{\s*seconds:\s*(\d+)', r'retry.*?(\d+)\s*seconds?', r'retryDelay["\']?\s*:\s*["\']?(\d+)s'):
        m = re.search(pattern, message, re.IGNORECASE)
        if m:
            return int(m.group(1))
    return None


def _retryable(exc):
    code = str(getattr(exc, 'code', '') or getattr(exc, 'status', '') or '')
    text = f'{code} {exc}'.lower()
    return any(token in text for token in _RETRYABLE)


class GeminiClient:
    def __init__(self, model: str, retries: Optional[int] = None):
        self.model = model
        self.retries = max(1, retries if retries is not None else env_int('PIPELINE_LLM_RETRIES', 3))
        self._client = None
        self._lock = threading.Lock()

    def _sdk(self):
        with self._lock:
            if self._client is None:
                key = secrets.gemini_api_key()
                if not key:
                    raise LLMError('Gemini API key not configured')
                from google import genai  # lazy: only the worker layer ships it
                self._client = genai.Client(api_key=key)
            return self._client

    def _call(self, contents, temperature, max_output_tokens, **extra):
        from google.genai import types
        client = self._sdk()
        config = types.GenerateContentConfig(temperature=temperature, max_output_tokens=max_output_tokens, **extra)
        last = None
        _usage.value = None
        for attempt in range(self.retries):
            try:
                response = client.models.generate_content(model=self.model, contents=contents, config=config)
                finish = _finish_name(response)
                _record_usage(response, finish)
                # A cut-off reply looks like a normal one: never hand it on. Same budget → same cut, so no retry.
                if finish == 'MAX_TOKENS':
                    raise LLMTruncated(f'The reply hit the {max_output_tokens}-token limit (thinking included): '
                                       f'{last_usage()}')
                if finish in ('SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'LANGUAGE'):
                    raise LLMBlocked(f'The model stopped early ({finish}).')
                text = getattr(response, 'text', None)
                if not text or not text.strip():
                    raise LLMEmpty('Empty response from the model')
                return text
            except (LLMTruncated, LLMBlocked):
                raise
            except LLMError as exc:
                last = exc
                delay = 2
            except Exception as exc:  # SDK/network errors
                last = exc
                if not _retryable(exc):
                    raise LLMError(f'Gemini call failed: {exc}') from exc
                delay = retry_delay_from(str(exc)) or min(60, 2 * 2 ** attempt)
            if attempt < self.retries - 1:
                time.sleep(delay)
        if isinstance(last, LLMEmpty):
            raise LLMEmpty(f'Empty response from the model on all {self.retries} attempts') from last
        raise LLMError(f'Gemini failed after {self.retries} attempts: {last}') from last

    def generate(self, prompt, *, temperature, max_output_tokens=None):
        return self._call(prompt, temperature, max_output_tokens)

    def transcribe_pdf(self, pdf_bytes, prompt, *, temperature, max_output_tokens):
        # Inline bytes (no Files API upload to clean up); uploads are capped well under the 20 MB inline limit.
        from google.genai import types
        part = types.Part.from_bytes(data=pdf_bytes, mime_type='application/pdf')
        return self._call([part, prompt], temperature, max_output_tokens)

    def generate_json(self, prompt, schema, *, pdf_bytes=None, system=None, temperature, max_output_tokens):
        """A reply constrained to `schema` (Gemini structured output). Returns the raw text; the caller
        parses and validates it again, because a schema-shaped reply can still carry bad values."""
        from google.genai import types
        contents = [types.Part.from_bytes(data=pdf_bytes, mime_type='application/pdf'), prompt] if pdf_bytes else prompt
        extra = {'response_mime_type': 'application/json', 'response_json_schema': schema}
        if system:
            extra['system_instruction'] = system
        return self._call(contents, temperature, max_output_tokens, **extra)


_override = None
_clients = {}
_clients_lock = threading.Lock()


def get_client(purpose: str) -> LLMClient:
    if _override is not None:
        return _override
    if purpose not in PURPOSES:
        raise ValueError(f'Unknown LLM purpose {purpose!r}')
    provider = env('PIPELINE_LLM', 'gemini')
    if provider != 'gemini':
        raise LLMError(f'Unsupported PIPELINE_LLM {provider!r}')
    model = model_name()
    with _clients_lock:
        if (purpose, model) not in _clients:
            _clients[(purpose, model)] = GeminiClient(model)
        return _clients[(purpose, model)]


def set_client(client) -> None:
    """Tests only: force every get_client() to return this client (None restores the default)."""
    global _override
    _override = client
    with _clients_lock:
        _clients.clear()
