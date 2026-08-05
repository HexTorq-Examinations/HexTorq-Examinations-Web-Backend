const prisma = require('../lib/prisma');
const logger = require('../lib/logger');

// Single source of truth for "when does this student's exam window actually
// close" — used both by the lazy per-request sync in examAttempts.controller.js
// and by extendAttemptsForMapping below, so the two paths can't drift apart.
const mappingDeadline = (mapping, profile) => new Date(
  mapping.endAt.getTime() + (mapping.graceMinutes + Math.max(0, profile?.extraTimeMinutes || 0)) * 60 * 1000
);

// Called right after an admin widens an ExamMapping's window (later endAt
// and/or larger graceMinutes). A lazy per-request sync can't handle two cases
// on its own:
//   1. A still-active attempt may already be capped by its fixed per-student
//      exam-duration window, which nothing else ever revisits — this pushes
//      expiresAt out directly instead of waiting for the student's next request.
//   2. A student who was auto-submitted at the OLD deadline gets reopened if
//      the NEW deadline is still in the future — the system cut them off
//      while they were still working, so more time should mean more time.
// A VOLUNTARY submit is never reopened here — a student who finished early
// and chose to stop doesn't get a second pass just because the schedule
// changed later (they could otherwise submit fast, go compare answers, and
// come back to fix them). TERMINATED attempts (violations) are also left
// alone — that's a disciplinary outcome, not a scheduling one.
const extendAttemptsForMapping = async (mapping) => {
  const students = await prisma.studentProfile.findMany({ where: { classId: mapping.classId } });
  const now = new Date();
  let extended = 0;
  let reopened = 0;

  for (const profile of students) {
    const deadline = mappingDeadline(mapping, profile);
    const attempt = await prisma.examAttempt.findFirst({
      where: { examId: mapping.examId, userId: profile.userId, status: { in: ['IN_PROGRESS', 'COMPLETED'] } },
      orderBy: { createdAt: 'desc' },
    });
    if (!attempt) continue;

    if (attempt.status === 'IN_PROGRESS') {
      if (!attempt.expiresAt || deadline.getTime() <= attempt.expiresAt.getTime()) continue;
      await prisma.examAttempt.update({ where: { id: attempt.id }, data: { expiresAt: deadline } });
      await prisma.attemptDeadlineJob.upsert({
        where: { attemptId: attempt.id },
        update: { runAt: deadline, status: 'PENDING', completedAt: null, lockedAt: null, lockedBy: null },
        create: { attemptId: attempt.id, runAt: deadline },
      });
      extended += 1;
      continue;
    }

    // COMPLETED: only reopen an auto-submitted attempt, and only if there's
    // genuinely more time under the new window. A voluntary submit stays final.
    if (!attempt.autoSubmitted) continue;
    if (deadline.getTime() <= now.getTime()) continue;
    await prisma.$transaction([
      prisma.examAttempt.update({ where: { id: attempt.id }, data: { status: 'IN_PROGRESS', endedAt: null, expiresAt: deadline } }),
      prisma.attemptDeadlineJob.upsert({
        where: { attemptId: attempt.id },
        update: { runAt: deadline, status: 'PENDING', completedAt: null, lockedAt: null, lockedBy: null },
        create: { attemptId: attempt.id, runAt: deadline },
      }),
      prisma.codingEvaluationJob.deleteMany({ where: { attemptId: attempt.id } }),
    ]);
    reopened += 1;
  }

  if (extended > 0 || reopened > 0) {
    logger.info({ mappingId: mapping.id, examId: mapping.examId, classId: mapping.classId, extended, reopened }, 'exam window extension synced to attempts');
  }
  return { extended, reopened };
};

module.exports = { mappingDeadline, extendAttemptsForMapping };
