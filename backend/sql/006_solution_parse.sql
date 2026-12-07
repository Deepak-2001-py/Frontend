-- ---------------------------------------------------------------------------
-- Answer-key parse (python-backend gradeant_common.assignments; SOLUTION_PARSE_PLAN.md §1.2, Group 2).
-- The jsonifier worker reads an uploaded answer key and stores the model answers on the assignment
-- item (model_answers + solution_* fields). It never touches qp_status, which carries the question
-- and rubric states. Like 004, the worker calls only these two functions, never the table.
-- ---------------------------------------------------------------------------

-- Start a parse of the key whose S3 ETag is p_etag. Returns {"result": ..., "questions": ...}:
--   started    solution_status set to solution_parsing for this etag; "questions" = the paper's stored
--              question list (or null), so the model can use the same numbering
--   duplicate  this exact PDF was already parsed (repeated SQS delivery): nothing to do
--   missing    no such assignment, or it belongs to another question paper
-- A key can always be parsed again (a new upload replaces the answers; an approved rubric keeps grading
-- until the teacher re-approves), so there is no 'locked' result.
create or replace function gradeant.assignment_solution_parse_begin(p_assignment_id text, p_qp_id text, p_etag text, p_now text)
returns jsonb
language plpgsql
security definer  -- runs as the owner: callers need only EXECUTE (007), never table rights
set search_path = ''
as $$
declare
  cur jsonb;
begin
  select item into cur from gradeant.assignments where assignment_id = p_assignment_id for update;
  if cur is null or cur->>'qp_id' is distinct from p_qp_id then
    return jsonb_build_object('result', 'missing');
  end if;
  if cur->>'solution_status' = 'solution_parsed' and cur->>'solution_source_etag' = p_etag then
    return jsonb_build_object('result', 'duplicate');
  end if;
  update gradeant.assignments
     set item = (item || jsonb_build_object('solution_status', 'solution_parsing', 'solution_source_etag', p_etag,
                                             'solution_parse_started_at', p_now)) - 'solution_parse_error'
   where assignment_id = p_assignment_id;
  return jsonb_build_object('result', 'started', 'questions', cur->'questions');
end
$$;

-- Finish the parse started for p_etag: item || p_set - p_remove, only while that parse is still the
-- current one (same etag, still solution_parsing, same QP). A newer upload wins: the result is dropped
-- ('stale'). model_answers_version is bumped when p_set carries model_answers.
create or replace function gradeant.assignment_solution_parse_finish(p_assignment_id text, p_qp_id text, p_etag text,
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
                 || case when p_set ? 'model_answers'
                         then jsonb_build_object('model_answers_version', coalesce((item->>'model_answers_version')::int, 0) + 1)
                         else '{}'::jsonb end) - p_remove
   where assignment_id = p_assignment_id
     and item->>'qp_id' = p_qp_id
     and item->>'solution_source_etag' = p_etag
     and item->>'solution_status' = 'solution_parsing';
  get diagnostics n = row_count;
  return case when n = 1 then 'applied' else 'stale' end;
end
$$;
