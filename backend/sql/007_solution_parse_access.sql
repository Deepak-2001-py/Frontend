-- Supabase only (PGlite skips it, like 003 and 005): the jsonifier worker (service_role) may call the
-- two answer-key parse functions from 006 and nothing else on gradeant.assignments.
revoke all on function gradeant.assignment_solution_parse_begin(text, text, text, text) from public, anon, authenticated;
revoke all on function gradeant.assignment_solution_parse_finish(text, text, text, jsonb, text[]) from public, anon, authenticated;
grant execute on function gradeant.assignment_solution_parse_begin(text, text, text, text) to service_role;
grant execute on function gradeant.assignment_solution_parse_finish(text, text, text, jsonb, text[]) to service_role;
