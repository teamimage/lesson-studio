import "server-only";
import { PLAN_LOOKBACK, guestOf, regularOnly } from "@/lib/guest";
import { createClient } from "@/lib/supabase/server";
import { PRACTICE_BUCKET } from "@/lib/constants";
import type { Json, Tables } from "@/lib/supabase/types";
import { getTranscription, MissingKeyError, submitTranscription } from "@/lib/ai/assemblyai";
import { analyzePractice, type PracticeAnalysis } from "@/lib/ai/analyze-practice";
import { handTicked, heardIds } from "./hand-ticks";
import { DraftError } from "@/lib/ai/draft-lesson";
import { bookPieces } from "@/lib/ai/process-lesson";
import { claudeCost, TRANSCRIPTION_MODEL, transcriptionCost, type ClaudeUsage } from "@/lib/ai/pricing";
import { activityText, clock, parseActivity, tooQuiet, tuningChecksOf } from "./activity";
import { tunedWithTuner } from "./tuner";
import { extractNotes } from "./notes";
import { findScales, scaleLabel, summarizeScales, type ScaleSummary } from "./scales";
import { addPieceGroups, intonationText, sessionIntonation, withPrevious } from "./intonation";
import { workOnTexts, type SessionIntonation } from "./review-types";
import { matchMusic, musicByPiece, type MusicMatch } from "@/lib/melody";
import { studentMelodies } from "@/lib/ai/transcribe-melody";
import { methodText, practiceMethod } from "./method";
import { focusDb, openFocus } from "@/lib/focus/data";
import { QUIET_AFTER, STATUS_WORDS, type FocusItem } from "@/lib/focus/types";
import { teachingStyleFor } from "@/lib/ai/teaching-style";
import { gradingForStudent } from "@/lib/grading-server";
import { gradesFor } from "@/lib/grading";
import { keepHandGrade } from "./hand-grade";

// A practice session after Stop:
//
//   finishUpload()  the file is in storage. Sessions with almost no musical
//                   sound are marked "not counted" right away. Otherwise
//                   AssemblyAI is asked to transcribe any talking.
//   advance()       called every few seconds by any open page showing the
//                   session. When the transcript is in, Claude reviews the
//                   session, the practice log is ticked, and the recording
//                   is deleted.
//   retry()         runs the review again after an error.
//
// Each step moves `status` with a conditional update, so two open pages
// can't run (and pay for) the same step twice.

export type PracticeSession = Tables<"practice_sessions">;
export type PracticeState = { status: PracticeSession["status"]; error: string | null; counted: boolean | null };

type Db = Awaited<ReturnType<typeof createClient>>;

const LINK_SECONDS = 24 * 60 * 60;
const STALE_MS = 6 * 60 * 1000;
const SETUP_ERROR =
  "Practice sessions aren't set up in Supabase yet. Run practice-sessions.sql in the Supabase SQL Editor.";

export function stateOf(s: PracticeSession): PracticeState {
  return { status: s.status, error: s.error, counted: s.counted };
}

async function load(db: Db, id: string): Promise<PracticeSession | null> {
  const { data } = await db.from("practice_sessions").select("*").eq("id", id).maybeSingle();
  return data;
}

async function patch(db: Db, id: string, change: Partial<PracticeSession>, fromStatus?: string[]) {
  let q = db
    .from("practice_sessions")
    .update({ ...change, updated_at: new Date().toISOString() })
    .eq("id", id);
  if (fromStatus) q = q.in("status", fromStatus);
  const { data } = await q.select("*").maybeSingle();
  return data;
}

function messageOf(e: unknown): string {
  if (e instanceof MissingKeyError || e instanceof DraftError) return e.message;
  if (e instanceof Error && e.message) return e.message.slice(0, 300);
  return "Something went wrong.";
}

/**
 * Flags a session whose recording never reached storage. Kept separate from
 * other updates so it does nothing (rather than breaking the update) before
 * practice-upload-fix.sql has added the column.
 */
async function setRecordingMissing(db: Db, id: string, missing: boolean) {
  await db.from("practice_sessions").update({ recording_missing: missing }).eq("id", id);
}

/**
 * The recording finished uploading (or, with `noRecording`, never made it).
 * Without a recording the session is still logged and reviewed from the
 * sound timeline the phone wrote down while recording; only the
 * transcript of any talking is missing.
 */
export async function finishUpload(id: string, opts: { noRecording?: boolean } = {}): Promise<PracticeState> {
  const db = await createClient();
  let s = await load(db, id);
  if (!s) return { status: "error", error: SETUP_ERROR, counted: null };
  if (s.status !== "uploading") return stateOf(s);
  if (opts.noRecording) {
    await setRecordingMissing(db, id, true);
    s = (await patch(db, id, { storage_path: null }, ["uploading"])) ?? s;
  }

  const activity = parseActivity(s.activity);
  if (opts.noRecording && tooQuiet(activity, s.duration_seconds)) {
    // Start and Stop were pressed but neither a recording nor the sound
    // timeline came through. Log the time anyway; there's nothing to review.
    const analysis: PracticeAnalysis = {
      counted: true,
      not_counted_reason: "",
      summary: "Practice logged with Start and Stop. No sound came through from the phone, so there's no review or grade for this one.",
      items: [],
      repertoire: [],
      other: [],
      timeline: [],
      encouragement: "",
      going_well: [],
      work_on: [],
      teacher_note: "Logged by Start/Stop only: no audio recording or sound timeline reached the app.",
    };
    const done = await patch(db, id, { status: "done", counted: true, analysis: analysis as unknown as Json }, ["uploading"]);
    if (done && !done.applied) await applyToLog(db, done, analysis);
    return stateOf(done ?? s);
  }
  if (tooQuiet(activity, s.duration_seconds)) {
    const analysis: PracticeAnalysis = {
      counted: false,
      not_counted_reason: "The recording was almost silent, so there wasn't any playing to count.",
      summary: "We didn't hear much playing in this one.",
      items: [],
      repertoire: [],
      other: [],
      timeline: [],
      encouragement: "",
      going_well: [],
      work_on: [{ text: "Set the phone a little closer next time", topic: "routine", piece: "" }],
      teacher_note: "",
    };
    const done = await patch(
      db,
      id,
      { status: "done", counted: false, analysis: analysis as unknown as Json, applied: true },
      ["uploading"],
    );
    await deleteRecording(db, done ?? s);
    return stateOf(done ?? s);
  }

  // Transcribing the talking helps but isn't essential: without a key, or if
  // it fails, Claude reviews the sound timeline alone.
  let jobId: string | null = null;
  if (s.storage_path && process.env.ASSEMBLYAI_API_KEY) {
    try {
      const { data: signed } = await db.storage.from(PRACTICE_BUCKET).createSignedUrl(s.storage_path, LINK_SECONDS);
      if (signed) jobId = await submitTranscription(signed.signedUrl, []);
    } catch {
      jobId = null;
    }
  }
  if (jobId) {
    const next = await patch(db, id, { status: "transcribing", provider_job_id: jobId, error: null }, ["uploading"]);
    return stateOf(next ?? s);
  }
  const claimed = await patch(db, id, { status: "analyzing", error: null }, ["uploading"]);
  if (!claimed) return stateOf((await load(db, id)) ?? s);
  return review(db, claimed);
}

/**
 * A recording that failed to upload at Stop has now uploaded: clear the
 * warning and review the session again with the transcript. Minutes and
 * ticks were already added to the log the first time (`applied`), so they
 * aren't added twice.
 */
export async function attachRecording(id: string, path: string): Promise<PracticeState | null> {
  const db = await createClient();
  const s = await load(db, id);
  if (!s) return null;
  if (path !== `${s.student_id}/${s.id}.${path.split(".").pop()}`) return stateOf(s);
  if (s.status === "transcribing" || s.status === "analyzing") return stateOf(s);
  const reopened = await patch(db, id, { status: "uploading", storage_path: path, error: null }, ["done", "error"]);
  if (!reopened) return stateOf(s);
  await setRecordingMissing(db, id, false);
  return finishUpload(id);
}

export async function advance(id: string): Promise<PracticeState | null> {
  const db = await createClient();
  const s = await load(db, id);
  if (!s) return null;

  if (s.status === "analyzing" && Date.now() - Date.parse(s.updated_at) > STALE_MS) {
    const failed = await patch(db, id, { status: "error", error: "The review stopped part way. Press Try again." }, ["analyzing"]);
    return stateOf(failed ?? s);
  }
  if (s.status !== "transcribing" || !s.provider_job_id) return stateOf(s);

  let transcript = "";
  let audioSeconds = 0;
  try {
    const result = await getTranscription(s.provider_job_id);
    if (result.status === "pending") return stateOf(s);
    if (result.status === "completed") {
      transcript = result.text;
      audioSeconds = result.audioSeconds;
    }
  } catch {
    return stateOf(s);
  }

  const claimed = await patch(db, id, { status: "analyzing", transcript, error: null }, ["transcribing"]);
  if (!claimed) return stateOf((await load(db, id)) ?? s);
  if (audioSeconds) {
    await db.from("ai_usage").insert({
      teacher_id: s.teacher_id,
      practice_session_id: s.id,
      kind: "transcription",
      provider: "assemblyai",
      model: TRANSCRIPTION_MODEL,
      audio_seconds: audioSeconds,
      cost_usd: round(transcriptionCost(audioSeconds)),
    });
  }
  return review(db, claimed);
}

export async function retry(id: string): Promise<PracticeState | null> {
  const db = await createClient();
  const s = await load(db, id);
  if (!s) return null;
  // A finished review can be written again too (e.g. after the intonation
  // scale changed); the practice log isn't ticked twice (`applied`).
  const claimed = await patch(db, id, { status: "analyzing", error: null }, ["error", "done"]);
  if (!claimed) return stateOf(s);
  return review(db, claimed);
}

/** Writes the review for a session that is already marked "analyzing" (used by merge.ts). */
export async function reviewSession(db: Db, s: PracticeSession): Promise<PracticeState> {
  return review(db, s);
}

async function review(db: Db, s: PracticeSession): Promise<PracticeState> {
  let usage: ClaudeUsage[] = [];
  let analysis: PracticeAnalysis;
  try {
    const ctx = await contextFor(db, s);
    const out = await analyzePractice(ctx);
    analysis = {
      ...out.analysis,
      scales: ctx.scales,
      ...(ctx.lessonId && ctx.lessonDate ? { checked_against: { lesson_id: ctx.lessonId, lesson_date: ctx.lessonDate } } : {}),
      ...(ctx.music.length ? { music: ctx.music } : {}),
      ...(ctx.method.length ? { method: ctx.method } : {}),
    };
    if (ctx.intonation && out.analysis.counted) {
      // Each piece gets its own verdict too: where code matched it against the
      // uploaded music, else where Claude's timeline puts it.
      const timeline = [
        ...ctx.music.map((m) => ({ start: clock(m.start), end: clock(m.end), label: m.title })),
        ...out.analysis.timeline.filter((t) => !ctx.music.some((m) => t.label.toLowerCase().includes(m.title.toLowerCase()))),
      ];
      const withPieces = addPieceGroups(ctx.intonation, ctx.notes, timeline, [...ctx.knownTitles, ...ctx.music.map((m) => m.title)]);
      analysis.intonation = withPrevious(withPieces, ctx.earlierIntonation);
    }
    quietFocus(analysis, ctx.focusRows);
    // A grade the teacher or a parent set by hand stays on top of the new review.
    analysis = keepHandGrade(s.analysis as PracticeAnalysis | null, analysis, gradesFor(ctx.grading.system));
    usage = out.usage;
  } catch (e) {
    if (e instanceof DraftError) usage = e.usage;
    await logClaude(db, s, usage);
    const failed = await patch(db, s.id, { status: "error", error: messageOf(e) });
    // Try again works from the sound timeline and transcript, so the
    // recording itself isn't needed any more.
    await deleteRecording(db, failed ?? s);
    return stateOf(failed ?? s);
  }
  await logClaude(db, s, usage);

  const done = await patch(db, s.id, {
    status: "done",
    counted: analysis.counted,
    analysis: analysis as unknown as Json,
  });
  const row = done ?? s;
  if (!row.applied) await applyToLog(db, row, analysis);
  // A tick the last review made that has since been taken off by hand stays off.
  else await tickLog(db, row, analysis, heardIds(s.analysis as PracticeAnalysis | null));
  await recordFocus(db, row, analysis);
  await deleteRecording(db, row);
  return stateOf(row);
}

/**
 * The family's card goes quiet about a focus point that hasn't moved: after
 * three practices with no change, a fourth "same" line is left off and a
 * plain note goes to the teacher instead ("your rule: change something").
 */
function quietFocus(a: PracticeAnalysis, items: FocusItem[]) {
  a.focus = (a.focus ?? []).filter((f) => items.some((i) => i.id === f.id));
  const notes: string[] = [];
  a.changed = (a.changed ?? []).slice(0, 3).filter((line) => {
    const item = items.find((i) => i.id === line.focus_id);
    if (!item) return true;
    if (line.tag !== "same" && line.tag !== "went_back") return true;
    const run = item.sameRun + 1;
    if (line.tag === "same" && run > QUIET_AFTER) {
      notes.push(`"${item.title}": no change for ${run} practices running, so it was left off the family's card.`);
      return false;
    }
    return true;
  });
  if (notes.length) a.teacher_note = [a.teacher_note, ...notes].filter(Boolean).join(" ");
}

/**
 * Saves what the practice showed about each focus point, replacing the rows
 * of an earlier review of the same session. Quietly does nothing before
 * working-on.sql has run.
 */
async function recordFocus(db: Db, s: PracticeSession, a: PracticeAnalysis) {
  const f = focusDb(db);
  const { error } = await f.from("focus_events").delete().eq("practice_session_id", s.id).eq("source", "practice");
  if (error || !a.counted || !a.focus?.length) return;
  await f.from("focus_events").insert(
    a.focus.map((x) => ({
      focus_item_id: x.id,
      student_id: s.student_id,
      event_date: s.practice_date,
      source: "practice",
      practice_session_id: s.id,
      verdict: x.verdict,
      note: x.note.slice(0, 200),
    })),
  );
}

/**
 * A review written again (often against a newer list): ticks the rows it
 * found practised without adding the minutes a second time.
 */
async function tickLog(db: Db, s: PracticeSession, a: PracticeAnalysis, heardBefore: string[] = []) {
  if (!a.counted) return;
  const heard = a.items.filter((i) => i.practiced && i.confidence !== "low").map((i) => i.assignment_id);
  if (!heard.length) return;
  const { data: log } = await db
    .from("practice_logs")
    .select("*")
    .eq("student_id", s.student_id)
    .eq("practice_date", s.practice_date)
    .maybeSingle();
  if (!log) return;
  const unticked = new Set(heardBefore.filter((id) => !(log.completed_assignment_ids ?? []).includes(id)));
  const ticked = heard.filter((id) => !unticked.has(id));
  if (!ticked.length) return;
  const { data: valid } = await db.from("assignments").select("id").eq("student_id", s.student_id).in("id", ticked);
  const completed = [...new Set([...(log.completed_assignment_ids ?? []), ...(valid ?? []).map((v) => v.id)])];
  if (completed.length === (log.completed_assignment_ids ?? []).length) return;
  await db.from("practice_logs").update({ completed_assignment_ids: completed }).eq("id", log.id);
}

/**
 * Ticks the practised assignments in that day's practice log and adds the
 * session's minutes. Runs once per session (guarded by `applied`).
 */
async function applyToLog(db: Db, s: PracticeSession, a: PracticeAnalysis) {
  const { data: claimed } = await db
    .from("practice_sessions")
    .update({ applied: true })
    .eq("id", s.id)
    .eq("applied", false)
    .select("id")
    .maybeSingle();
  if (!claimed || !a.counted) return;

  const ticked = a.items.filter((i) => i.practiced && i.confidence !== "low").map((i) => i.assignment_id);
  const { data: valid } = ticked.length
    ? await db.from("assignments").select("id").eq("student_id", s.student_id).in("id", ticked)
    : { data: [] as { id: string }[] };
  const { data: log } = await db
    .from("practice_logs")
    .select("*")
    .eq("student_id", s.student_id)
    .eq("practice_date", s.practice_date)
    .maybeSingle();
  const completed = [...new Set([...(log?.completed_assignment_ids ?? []), ...(valid ?? []).map((v) => v.id)])];
  const minutes = (log?.minutes ?? 0) + Math.max(1, Math.round(s.duration_seconds / 60));
  await db.from("practice_logs").upsert(
    {
      student_id: s.student_id,
      practice_date: s.practice_date,
      completed_assignment_ids: completed,
      minutes,
      listened: log?.listened ?? false,
      parent_note: log?.parent_note ?? null,
      logged_by: log?.logged_by ?? s.created_by,
    },
    { onConflict: "student_id,practice_date" },
  );
}

export async function deleteRecording(db: Db, s: PracticeSession) {
  if (!s.storage_path) return;
  const { error } = await db.storage.from(PRACTICE_BUCKET).remove([s.storage_path]);
  if (!error) await db.from("practice_sessions").update({ storage_path: null }).eq("id", s.id);
}

/**
 * The list a practice is checked against: the newest approved lesson up to
 * the practice day, looked up when the review is written. The link saved at
 * Stop can be stale, because a lesson record is often approved a day or two
 * after the lesson, and practices in between were being checked against the
 * week before. Falls back to the saved link (a list dated after the
 * practice is better than none).
 */
async function planFor(db: Db, s: PracticeSession) {
  const { data: plan } = await db
    .from("lessons")
    .select("*, lesson_pieces(*), assignments(*)")
    .eq("student_id", s.student_id)
    .eq("status", "approved")
    .lte("lesson_date", s.practice_date)
    .order("lesson_date", { ascending: false })
    .order("approved_at", { ascending: false })
    .limit(PLAN_LOOKBACK)
    // A guest-taught lesson doesn't replace the regular teacher's list.
    .then((r) => ({ data: regularOnly(r.data)[0] ?? null }));
  if (plan) {
    if (plan.id !== s.lesson_id) await db.from("practice_sessions").update({ lesson_id: plan.id }).eq("id", s.id);
    return { data: plan };
  }
  if (!s.lesson_id) return { data: null };
  return db.from("lessons").select("*, lesson_pieces(*), assignments(*)").eq("id", s.lesson_id).maybeSingle();
}

/**
 * A lesson record was just approved: practices from that lesson day on that
 * were reviewed against an older list are reviewed again against this one.
 * Minutes aren't logged twice; the new list's rows are ticked.
 */
export async function reviewAgainstNewList(lessonId: string): Promise<void> {
  const db = await createClient();
  const { data: lesson } = await db.from("lessons").select("*").eq("id", lessonId).maybeSingle();
  // A guest-taught lesson isn't a new list: nothing to check again.
  if (!lesson || lesson.status !== "approved" || guestOf(lesson)) return;
  const { data: laterRows } = await db
    .from("lessons")
    .select("*")
    .eq("student_id", lesson.student_id)
    .eq("status", "approved")
    .gt("lesson_date", lesson.lesson_date)
    .order("lesson_date", { ascending: true })
    .limit(PLAN_LOOKBACK);
  const later = regularOnly(laterRows)[0] ?? null;
  let q = db
    .from("practice_sessions")
    .select("id, lesson_id, analysis")
    .eq("student_id", lesson.student_id)
    .eq("status", "done")
    .eq("counted", true)
    .gte("practice_date", lesson.lesson_date)
    .order("practice_date", { ascending: true })
    .limit(6);
  if (later) q = q.lt("practice_date", later.lesson_date);
  const { data: sessions } = await q;
  const stale = (sessions ?? []).filter(
    (p) => ((p.analysis as PracticeAnalysis | null)?.checked_against?.lesson_id ?? p.lesson_id) !== lesson.id,
  );
  await Promise.all(stale.map((p) => retry(p.id).catch(() => null)));
}

async function contextFor(db: Db, s: PracticeSession) {
  const [{ data: student }, { data: lesson }, { data: repertoire }, { data: earlier }, melodies, offRecording] = await Promise.all([
    db.from("students").select("*").eq("id", s.student_id).single(),
    planFor(db, s),
    db.from("repertoire").select("title, status").eq("student_id", s.student_id),
    db
      .from("practice_sessions")
      .select("practice_date, analysis")
      .eq("student_id", s.student_id)
      .eq("status", "done")
      .neq("id", s.id)
      .lt("started_at", s.started_at)
      .order("started_at", { ascending: false })
      .limit(20),
    studentMelodies(db, s.student_id),
    doneOffRecording(db, s),
  ]);
  // As the list stood before this practice (a review can be written again).
  const focusItems = await openFocus(db, s.student_id, { before: s.practice_date, notSession: s.id });
  const style = await teachingStyleFor(db, s.teacher_id);
  if (!student) throw new Error("That student wasn't found.");
  const grading = await gradingForStudent(db, { ...(student as Record<string, unknown>), teacher_id: s.teacher_id });
  const activity = parseActivity(s.activity);
  const notes = extractNotes(activity);
  const scales = summarizeScales(findScales(notes));
  const scaleTimes = scales.flatMap((g) => g.when);
  const music = matchMusic(notes, melodies, scaleTimes);
  const method = practiceMethod(notes, melodies, music, scaleTimes);
  const assignments = (lesson?.assignments ?? []).slice().sort((a, b) => a.sort_order - b.sort_order);
  const earlierIntonation = (earlier ?? []).flatMap((e) => {
    const i = (e.analysis as PracticeAnalysis | null)?.intonation;
    return i ? [{ date: e.practice_date, intonation: i as SessionIntonation }] : [];
  });
  // What the family was already told, so this review can lead with what
  // changed. Counted sessions only, and at most three: enough to count a
  // problem to its 4th practice running.
  const told = (earlier ?? []).flatMap((e) => {
    const a = e.analysis as PracticeAnalysis | null;
    if (!a || a.counted === false || !a.summary) return [];
    return [
      {
        date: e.practice_date,
        summary: a.summary,
        goingWell: (a.going_well ?? []).map((x) => x.text),
        workOn: workOnTexts(a),
        methodNote: a.method_note ?? "",
      },
    ];
  });
  const sinceLesson = lesson ? told.filter((t) => t.date >= lesson.lesson_date).length + 1 : undefined;
  const base = sessionIntonation(notes, student.instrument, scales, tunedWithTuner(tuningChecksOf(s.activity)));
  const intonation = base ? withPrevious(base, earlierIntonation) : null;
  const knownTitles = [
    ...assignments.map((a) => a.title),
    ...(lesson?.lesson_pieces ?? []).map((p) => p.title),
    ...(repertoire ?? []).map((r) => r.title),
  ];
  return {
    studentName: student.name,
    instrument: student.instrument,
    age: student.age,
    currentBook: student.current_book,
    bookPieces: bookPieces(student.instrument, student.current_book),
    lessonId: lesson?.id ?? null,
    lessonDate: lesson?.lesson_date ?? null,
    focus: lesson?.focus_points ?? null,
    assignments: assignments.map((a) => ({ id: a.id, kind: a.kind, title: a.title, how: a.how })),
    pieces: (lesson?.lesson_pieces ?? []).map((p) => ({ title: p.title, notes: p.notes })),
    currentPieces: currentPieces(repertoire ?? [], assignments.map((a) => a.title)),
    durationSeconds: s.duration_seconds,
    playingSeconds: s.playing_seconds,
    withHelper: !!s.with_helper,
    joinedAt: joinedAt(s),
    activity: activityText(activity),
    transcript: s.transcript ?? "",
    scales,
    scalesText: scalesText(scales),
    earlierReviews: told.slice(0, 3),
    focusItems: focusItems.map((f) => ({ id: f.id, title: f.title, piece: f.piece, status: STATUS_WORDS[f.status] })),
    focusRows: focusItems,
    practiceNumber: sinceLesson,
    doneOffRecording: offRecording,
    musicText: musicText(music, melodies.length),
    methodText: methodText(method),
    style,
    grading,
    intonationText: intonation ? intonationText(intonation, notes) : "",
    // Used after the review, not sent to Claude.
    notes,
    music,
    method,
    intonation,
    earlierIntonation,
    knownTitles,
  };
}

/**
 * That day's ticks that came by hand, not from a recording: the log's ticks
 * less what the other counted sessions that day heard and what this
 * session's own earlier review heard (a review written again).
 */
async function doneOffRecording(db: Db, s: PracticeSession): Promise<string[]> {
  const [{ data: log }, { data: others }] = await Promise.all([
    db
      .from("practice_logs")
      .select("completed_assignment_ids")
      .eq("student_id", s.student_id)
      .eq("practice_date", s.practice_date)
      .maybeSingle(),
    db
      .from("practice_sessions")
      .select("analysis, counted")
      .eq("student_id", s.student_id)
      .eq("practice_date", s.practice_date)
      .neq("id", s.id),
  ]);
  const own = new Set(heardIds(s.analysis as PracticeAnalysis | null));
  return handTicked(log?.completed_assignment_ids, others ?? []).filter((id) => !own.has(id));
}

/** Where each later recording starts on a merged session's timeline. */
function joinedAt(s: PracticeSession): string[] {
  const m = s.merged_from as { parts?: { offset?: number }[] } | null;
  return (m?.parts ?? []).slice(1).map((p) => clock(p.offset ?? 0));
}

/** The code's matches against the uploaded music, as lines for Claude. */
function musicText(music: MusicMatch[], pieces: number): string {
  if (!pieces) return "";
  if (!music.length) return `None of the ${pieces} pieces with notes read from the student's uploaded music matched.`;
  const lines = music.map(
    (m) =>
      `${clock(m.start)}-${clock(m.end)}: ${m.title} (${m.score_title}), bars ${m.bars} (the piece ends at bar ${m.bars_total}), ${m.hits >= 12 ? "strong" : m.hits >= 7 ? "good" : "possible"} match`,
  );
  const pieceLines = musicByPiece(music).map((p) => `${p.title}: bars ${p.bars}, about ${Math.max(1, Math.round(p.seconds / 60))} min`);
  return `${lines.join("\n")}\nBy piece:\n${pieceLines.join("\n")}`;
}

/** The code-found scales as lines for Claude. */
export function scalesText(scales: ScaleSummary[]): string {
  return scales
    .map((g) => {
      const when = g.when.map((w) => `${clock(w.start)}-${clock(w.end)}`).join(", ");
      const off = g.off_notes.length ? `; notes outside the key: ${g.off_notes.join(", ")}` : "";
      return `${scaleLabel(g)}, ${g.octaves} octave${g.octaves === 1 ? "" : "s"}, about ${g.times} time${g.times === 1 ? "" : "s"}, at ${when}${off}`;
    })
    .join("\n");
}

async function logClaude(db: Db, s: PracticeSession, usage: ClaudeUsage[]) {
  if (!usage.length) return;
  await db.from("ai_usage").insert(
    usage.map((u) => ({
      teacher_id: s.teacher_id,
      practice_session_id: s.id,
      kind: "practice",
      provider: "anthropic",
      model: u.model,
      input_tokens: u.input_tokens,
      output_tokens: u.output_tokens,
      cache_read_tokens: u.cache_read_tokens,
      cache_write_tokens: u.cache_write_tokens,
      cost_usd: round(claudeCost(u)),
    })),
  );
}

function round(n: number) {
  return Math.round(n * 1_000_000) / 1_000_000;
}

/**
 * The student's current pieces (learning, polishing or on review) that aren't
 * already on the assignment list, so the review can check them off too.
 */
export function currentPieces(rep: { title: string; status: string }[], assignmentTitles: string[]): string[] {
  const norm = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const assigned = assignmentTitles.map(norm);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const r of rep) {
    if (!["learning", "polishing", "review"].includes(r.status)) continue;
    const t = norm(r.title);
    if (!t || seen.has(t) || assigned.some((a) => a.includes(t) || t.includes(a))) continue;
    seen.add(t);
    out.push(r.title);
  }
  return out.slice(0, 12);
}

/**
 * A recording first saved as a lesson and switched to a practice (see
 * src/lib/convert.ts): the session row is already saved with the lesson's
 * transcript and, when the browser could listen through the file, a sound
 * timeline. Reviews it like any practice. With neither playing nor talking
 * to go on, the time is logged without a review.
 */
export async function reviewConverted(id: string): Promise<PracticeState | null> {
  const db = await createClient();
  const s = await load(db, id);
  if (!s) return null;
  if (s.status !== "uploading") return stateOf(s);
  const activity = parseActivity(s.activity);
  if (tooQuiet(activity, s.duration_seconds) && !s.transcript?.trim()) {
    const analysis: PracticeAnalysis = {
      counted: true,
      not_counted_reason: "",
      summary: "Practice logged from a recording first saved as a lesson. There was no sound timeline or transcript to review, so there's no grade for this one.",
      items: [],
      repertoire: [],
      other: [],
      timeline: [],
      encouragement: "",
      going_well: [],
      work_on: [],
      teacher_note: "Switched from a lesson; nothing to review.",
    };
    const done = await patch(db, id, { status: "done", counted: true, analysis: analysis as unknown as Json }, ["uploading"]);
    if (done && !done.applied) await applyToLog(db, done, analysis);
    return stateOf(done ?? s);
  }
  const claimed = await patch(db, id, { status: "analyzing", error: null }, ["uploading"]);
  if (!claimed) return stateOf((await load(db, id)) ?? s);
  return review(db, claimed);
}

/**
 * Takes a session's minutes and ticks back out of that day's practice log
 * (before it is switched to a lesson). Ticks another counted session that
 * day also made stay.
 */
export async function unapplyFromLog(db: Db, s: PracticeSession) {
  if (!s.applied) return;
  const a = s.analysis as PracticeAnalysis | null;
  if (s.counted === false || (a && a.counted === false)) return;
  const { data: log } = await db
    .from("practice_logs")
    .select("*")
    .eq("student_id", s.student_id)
    .eq("practice_date", s.practice_date)
    .maybeSingle();
  if (!log) return;
  const ticksOf = (x: PracticeAnalysis | null) =>
    (x?.items ?? []).filter((i) => i.practiced && i.confidence !== "low").map((i) => i.assignment_id);
  const { data: others } = await db
    .from("practice_sessions")
    .select("analysis, counted")
    .eq("student_id", s.student_id)
    .eq("practice_date", s.practice_date)
    .eq("applied", true)
    .neq("id", s.id);
  const keep = new Set((others ?? []).filter((o) => o.counted !== false).flatMap((o) => ticksOf(o.analysis as PracticeAnalysis | null)));
  const mine = new Set(ticksOf(a).filter((id) => !keep.has(id)));
  const completed = (log.completed_assignment_ids ?? []).filter((id) => !mine.has(id));
  const minutes = Math.max(0, (log.minutes ?? 0) - Math.max(1, Math.round(s.duration_seconds / 60)));
  if (!completed.length && !minutes && !log.listened && !log.parent_note?.trim()) {
    await db.from("practice_logs").delete().eq("student_id", s.student_id).eq("practice_date", s.practice_date);
    return;
  }
  await db
    .from("practice_logs")
    .update({ completed_assignment_ids: completed, minutes })
    .eq("student_id", s.student_id)
    .eq("practice_date", s.practice_date);
}
