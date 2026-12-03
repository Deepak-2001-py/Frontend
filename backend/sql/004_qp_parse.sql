-- ---------------------------------------------------------------------------
-- Question-paper parse (python-backend gradeant_common.assignments; QP_PARSE_PLAN.md §1.4, Group 2).
-- The jsonifier worker parses an uploaded QP PDF and stores the questions on the assignment item.
-- It never reads or writes gradeant.assignments directly: only these two functions.
-- ---------------------------------------------------------------------------

-- Start a parse of the QP whose S3 ETag is p_etag. Returns {"result": ..., "questions": ...}:
--   started    status set to qp_parsing for this etag; "questions" = the stored list (or null),
--              so the worker can refuse a structure change once student sheets are parsed
--   duplicate  this exact PDF was already parsed (repeated SQS delivery): nothing to do
--   locked     the assignment moved past question review (rubric / grading): never overwritten
--   missing    no such assignment, or it belongs to another question paper
create or replace function gradeant.assignment_qp_parse_begin(p_assignment_id text, p_qp_id text, p_etag text, p_now text)
returns jsonb
language plpgsql
security definer  -- runs as the owner: callers need only EXECUTE (003), never table rights
set search_path = ''
as $$
declare
  cur jsonb;
  st  text;
begin
  select item into cur from gradeant.assignments where assignment_id = p_assignment_id for update;
  if cur is null or cur->>'qp_id' is distinct from p_qp_id then
    return jsonb_build_object('result', 'missing');
  end if;
  st := cur->>'qp_status';
  if st is not null and st not in ('qp_uploaded', 'qp_parsing', 'qp_parsed', 'qp_parse_failed') then
    return jsonb_build_object('result', 'locked');
  end if;
  if st = 'qp_parsed' and cur->>'qp_source_etag' = p_etag then
    return jsonb_build_object('result', 'duplicate');
  end if;
  update gradeant.assignments
     set item = (item || jsonb_build_object('qp_status', 'qp_parsing', 'qp_source_etag', p_etag,
                                             'qp_parse_started_at', p_now)) - 'qp_parse_error'
   where assignment_id = p_assignment_id;
  return jsonb_build_object('result', 'started', 'questions', cur->'questions');
end
$$;

-- Finish the parse started for p_etag: item || p_set - p_remove, only while that parse is still the
-- current one (same etag, still qp_parsing, same QP). A newer upload or a moved-on assignment wins:
-- the result is dropped ('stale'). questions_version is bumped when p_set carries questions.
create or replace function gradeant.assignment_qp_parse_finish(p_assignment_id text, p_qp_id text, p_etag text,
                                                               p_set jsonb, p_remove text[] default '{}')
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  n integer;
begin
  if jsonb_typeof(p_set) <> 'object' then
    raise exception 'p_set must be a JSON object';
  end if;
  update gradeant.assignments
     set item = (item || p_set
                 || case when p_set ? 'questions'
                         then jsonb_build_object('questions_version', coalesce((item->>'questions_version')::int, 0) + 1)
                         else '{}'::jsonb end) - p_remove
   where assignment_id = p_assignment_id
     and item->>'qp_id' = p_qp_id
     and item->>'qp_source_etag' = p_etag
     and item->>'qp_status' = 'qp_parsing';
  get diagnostics n = row_count;
  return case when n = 1 then 'applied' else 'stale' end;
end
$$;
