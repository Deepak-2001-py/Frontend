-- ---------------------------------------------------------------------------
-- Class join codes (backend/CLASS_CODE_PLAN.md §1.1, Group 2).
-- One row per class (class_name, as used on assignments) holding that class's current join code.
-- Students who enter the code get the class added to their users.item.classes, exactly what an
-- admin student invite writes. Rows are created lazily the first time a teacher lists codes.
--
-- item: {class_name, join_code, code_created_at, code_created_by, code_rotations}
-- The generated join_code column carries the DynamoDB-style 'join_code-index' used to look a code
-- up, and its unique index makes two classes with the same code impossible.
-- Safe to re-run (if not exists); runs on PGlite (tests) and Supabase alike.
-- ---------------------------------------------------------------------------

create table if not exists gradeant.classes (
  class_name text primary key,
  item       jsonb not null,
  join_code  text generated always as (item->>'join_code') stored
);

create unique index if not exists classes_join_code_idx on gradeant.classes (join_code);
