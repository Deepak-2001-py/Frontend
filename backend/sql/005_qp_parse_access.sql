-- Supabase only (PGlite skips it, like 003): the jsonifier worker (service_role) may call the two
-- question-paper parse functions from 004 and nothing else on gradeant.assignments.
revoke all on function gradeant.assignment_qp_parse_begin(text, text, text, text) from public, anon, authenticated;
revoke all on function gradeant.assignment_qp_parse_finish(text, text, text, jsonb, text[]) from public, anon, authenticated;
grant execute on function gradeant.assignment_qp_parse_begin(text, text, text, text) to service_role;
grant execute on function gradeant.assignment_qp_parse_finish(text, text, text, jsonb, text[]) to service_role;
