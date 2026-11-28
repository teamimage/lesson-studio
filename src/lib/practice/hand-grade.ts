// A practice grade changed by hand. The teacher or a parent can overrule the
// review's grade; the review's own grade and reason are kept beside it so
// "Use the review's grade" brings them back, and a later review (Review
// again, a new practice list) keeps the hand grade on top and only updates
// what the review said underneath.

import type { PracticeAnalysis, PracticeGrade } from "./review-types";

export type GradeSetter = "teacher" | "family";

function who(by: GradeSetter) {
  return by === "teacher" ? "the teacher" : "a parent";
}

function handReason(by: GradeSetter, reviewGrade: PracticeGrade | "") {
  return reviewGrade
    ? `Grade changed by ${who(by)}. The review gave ${reviewGrade}.`
    : `Grade given by ${who(by)}. The review gave no grade.`;
}

/** Sets (grade) or clears (null: back to the review's grade) a hand grade. */
export function withHandGrade(a: PracticeAnalysis, grade: PracticeGrade | null, by: GradeSetter): PracticeAnalysis {
  const reviewGrade = a.grade_set ? a.grade_set.review_grade : (a.grade ?? "");
  const reviewReason = a.grade_set ? a.grade_set.review_reason : (a.grade_reason ?? "");
  if (grade === null || grade === reviewGrade) {
    const next: PracticeAnalysis = { ...a, grade: reviewGrade, grade_reason: reviewReason };
    delete next.grade_set;
    return next;
  }
  return {
    ...a,
    grade,
    grade_reason: handReason(by, reviewGrade),
    grade_set: { by, at: new Date().toISOString(), review_grade: reviewGrade, review_reason: reviewReason },
  };
}

/**
 * A fresh review of a session whose grade was set by hand: the hand grade
 * stays, as long as it is still a grade the student is graded with and the
 * session still counts as practice.
 */
export function keepHandGrade(prev: PracticeAnalysis | null | undefined, next: PracticeAnalysis, allowed: readonly string[]): PracticeAnalysis {
  const set = prev?.grade_set;
  if (!set || !prev?.grade || !next.counted || !allowed.includes(prev.grade)) return next;
  const reviewGrade = next.grade ?? "";
  if (prev.grade === reviewGrade) return next;
  return {
    ...next,
    grade: prev.grade,
    grade_reason: handReason(set.by, reviewGrade),
    grade_set: { ...set, review_grade: reviewGrade, review_reason: next.grade_reason ?? "" },
  };
}
