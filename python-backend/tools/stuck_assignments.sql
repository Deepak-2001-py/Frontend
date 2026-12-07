-- SOLUTION_PARSE_PLAN.md Group 8, step 1: READ-ONLY diagnosis of the two assignments whose answer key
-- was uploaded from the new site but never read (the old QP_rubric Lambda got the ids wrong).
-- Paste into the Supabase SQL Editor and run. Nothing here changes data (select only).
-- Change the ids in the two lists if you check other assignments.

-- 1. Where each assignment stands: paper, method, rubric, key, grading.
select a.assignment_id,
       a.item->>'qp_id'                                        as qp_id,
       a.item->>'title'                                        as title,
       a.item->>'qp_status'                                    as qp_status,
       a.item->>'method'                                       as method,
       jsonb_array_length(coalesce(a.item->'questions', '[]')) as stored_questions,  -- 0 → re-read the paper first
       a.item ? 'rubric'                                       as has_rubric,
       a.item->>'rubric_reviewed_at'                           as rubric_approved_at,
       a.item->>'rubric_file_written'                          as rubric_file_written, -- null: approved before this release
       a.item->>'solution_status'                              as key_status,          -- null: key never read
       a.item->>'grading_started_at'                           as grading_started_at,
       a.item->>'grades_status'                                as grades_status
from gradeant.assignments a
where a.assignment_id in ('A-7b5cba8732', 'A-75245bd640');

-- 2. Students per assignment: how many sheets are in, and how many were already graded
--    (graded = has a summary row, and answer_with says whether model answers were used).
select g.assignment_id,
       count(distinct g.student_id)                                                     as students_with_rows,
       count(*) filter (where g."type" = 'summary')                                     as graded_students,
       count(*) filter (where g."type" = 'summary'
                          and g.item->>'answer_with' = 'without_standard_answer')       as graded_without_model_answers,
       count(*) filter (where g."type" is distinct from 'summary' and g.item ? 'updated_at') as rows_edited_by_a_teacher
from gradeant.assignment_grading g
where g.assignment_id in ('A-7b5cba8732', 'A-75245bd640')
group by g.assignment_id;

-- How to read the result (SOLUTION_PARSE_PLAN.md Group 8):
--   stored_questions = 0            → python tools/reparse_qp.py --assignment <id> --send  (the paper first)
--   key_status null                 → python tools/reparse_qp.py --assignment <id> --solution --send
--   then the teacher opens the rubric step, checks the answers and approves (writes the grader's file).
--   graded_without_model_answers > 0 and you want them graded against the key
--                                   → python tools/regrade.py --assignment <id> --all-graded  (dry run, then --send)
--   rows_edited_by_a_teacher > 0    → those students are skipped by regrade.py unless --include-edited.
