-- Supabase only (PGlite skips it, like 003, 005 and 007). The row-level-security loop in 003 ran once
-- and does not cover tables added later, so gradeant.classes gets the same lock-down here: RLS on with
-- no policies, and no table rights for the public API roles. Only the Node API (database owner over
-- the session pooler) reads or writes it; the pipeline Lambdas' service_role key never needs it.
alter table gradeant.classes enable row level security;
revoke all on gradeant.classes from public, anon, authenticated;
