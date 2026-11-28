"use server";

import { revalidatePath } from "next/cache";
import { getViewer } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";
import type { Json } from "@/lib/supabase/types";
import { checkPracticePinFor, pinMessage } from "@/lib/practice-pin";
import { gradingForStudent } from "@/lib/grading-server";
import { gradesFor, type GradeValue } from "@/lib/grading";
import { withHandGrade } from "@/lib/practice/hand-grade";
import type { PracticeAnalysis } from "@/lib/practice/review-types";

type Result = { ok: true } | { ok: false; error: string };

/**
 * The teacher or a parent changes the grade of one recorded practice, or
 * (grade null) puts the review's own grade back. Only grades the student is
 * graded with (letter or pass/fail) can be given. The parent PIN applies as
 * it does to the rest of the day's record.
 */
export async function setPracticeGrades(input: {
  studentId: string;
  date: string;
  changes: { sessionId: string; grade: string | null }[];
  pin?: string;
  familyMode?: boolean;
}): Promise<Result> {
  const { studentId, date } = input;
  if (!input.changes.length) return { ok: true };
  const viewer = await getViewer();
  const db = await createClient();
  const { data: student } = await db.from("students").select("*").eq("id", studentId).maybeSingle();
  if (!student) return { ok: false, error: "That student couldn't be found." };
  const isTeacher = !!viewer.teacher && viewer.teacher.id === student.teacher_id;
  if (!isTeacher || input.familyMode) {
    const r = await checkPracticePinFor(studentId, input.pin ?? "", db);
    if (r !== "ok") return { ok: false, error: pinMessage(r) };
  }
  const grading = await gradingForStudent(db, student as Record<string, unknown> & { teacher_id: string });
  const allowed = gradesFor(grading.system);
  if (!allowed.length) return { ok: false, error: "Grades are off for this student." };

  const by = isTeacher && !input.familyMode ? "teacher" : "family";
  for (const c of input.changes) {
    if (c.grade !== null && !allowed.includes(c.grade as GradeValue))
      return { ok: false, error: `${c.grade} isn't one of this student's grades.` };
    const { data: s } = await db
      .from("practice_sessions")
      .select("id, student_id, practice_date, status, counted, analysis")
      .eq("id", c.sessionId)
      .maybeSingle();
    if (!s || s.student_id !== studentId || s.practice_date !== date) return { ok: false, error: "That practice wasn't found." };
    const a = s.analysis as PracticeAnalysis | null;
    if (s.status !== "done" || !a) return { ok: false, error: "Wait until the review has finished, then change the grade." };
    if (!a.counted || s.counted === false) return { ok: false, error: "That recording wasn't counted as practice, so it has no grade." };
    const next = withHandGrade(a, c.grade as GradeValue | null, by);
    const { error } = await db
      .from("practice_sessions")
      .update({ analysis: next as unknown as Json, updated_at: new Date().toISOString() })
      .eq("id", s.id);
    if (error) return { ok: false, error: "Couldn't save the grade. Try again." };
  }
  revalidatePath("/");
  revalidatePath(`/family/${studentId}`);
  revalidatePath(`/v3/students/${studentId}`);
  revalidatePath(`/v3/students/${studentId}/practice/${date}`);
  revalidatePath(`/v3/family/${studentId}`);
  revalidatePath(`/v3/family/${studentId}/practice`);
  return { ok: true };
}
