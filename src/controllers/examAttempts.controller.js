const prisma = require('../lib/prisma');
const asyncHandler = require('../utils/asyncHandler');
const ApiError = require('../utils/ApiError');
const { answersMatch, scoreAttemptSnapshot, codeOutputMatches } = require('../utils/scoring');
const PDFDocument = require('pdfkit');
const crypto = require('crypto');
const { getResolvedSettings } = require('../utils/platformSettings');
const { repairQuestionOptions } = require('../utils/questionOptionRepair');
const { runJavaBatch } = require('../utils/codeExecution');
const { enqueueCodingEvaluationJob } = require('../services/codingEvaluation');
const { mappingDeadline } = require('../services/attemptDeadlineSync');
const { parseListQuery, paginated, applySortOrder } = require('../utils/listQuery');

// Unbiased Fisher-Yates shuffle. Never mutates the input array.
const shuffle = (arr) => {
  const result = [...arr];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
};

const buildQuestionSnapshot = (exam, questions) => {
  let snapshot = questions.map((question) => {
    const options = repairQuestionOptions(question.options).options;
    return {
      id: question.id,
      text: question.text,
      type: question.type,
      options: exam.shuffleOptions ? shuffle(options) : [...options],
      correctAnswer: options[question.correctAnswer],
      marks: question.marks,
      starterCode: question.type === 'Coding' ? (question.starterCode || '') : undefined,
    };
  });
  if (exam.shuffleQuestions) snapshot = shuffle(snapshot);
  return snapshot;
};

// Types with no fixed option list to pick from — students type a free-text answer instead.
const FREE_TEXT_TYPES = new Set(['Descriptive', 'Fill in the Blank', 'Coding']);

const repairSnapshotQuestion = (question) => {
  const options = repairQuestionOptions(question.options).options;
  const matchedCorrect = options.find((option) => answersMatch(option, question.correctAnswer));
  return { ...question, options, correctAnswer: matchedCorrect || question.correctAnswer };
};

const repairQuestionSnapshot = (snapshot) => (Array.isArray(snapshot) ? snapshot.map(repairSnapshotQuestion) : []);

// Strip the accepted-answer text out of `options` for free-text types before this
// reaches the browser — it's the correct answer and must never be visible to students.
const toCandidateQuestions = (snapshot) => repairQuestionSnapshot(snapshot).map(({ correctAnswer, ...question }) => ({
  ...question,
  options: FREE_TEXT_TYPES.has(question.type) ? [] : question.options,
}));

const normalizeAnswerMap = (answers, snapshot = []) => {
  const repairedSnapshot = repairQuestionSnapshot(snapshot);
  return Object.fromEntries(Object.entries(answers || {}).map(([questionId, selectedAnswer]) => {
    const question = repairedSnapshot.find((item) => item.id === questionId);
    const matched = question?.options?.find((option) => answersMatch(option, selectedAnswer));
    return [questionId, matched || selectedAnswer];
  }));
};

const answerRecordsToMap = (records, snapshot = []) => normalizeAnswerMap(
  Object.fromEntries(records.map((record) => [record.questionId, record.selectedAnswer])),
  snapshot
);

const ensureQuestionSnapshot = async (attempt) => {
  if (Array.isArray(attempt.questionSnapshot) && attempt.questionSnapshot.length > 0) return attempt;
  const exam = await prisma.exam.findUnique({
    where: { id: attempt.examId },
    include: { questions: { orderBy: { createdAt: 'asc' } } },
  });
  if (!exam || exam.questions.length === 0) return attempt;
  return prisma.examAttempt.update({
    where: { id: attempt.id },
    data: { questionSnapshot: buildQuestionSnapshot(exam, exam.questions) },
  });
};

const calculateScore = async (attempt) => {
  const frozenAttempt = await ensureQuestionSnapshot(attempt);
  const [records, legacyAnswers] = await Promise.all([
    prisma.examAnswer.findMany({ where: { attemptId: frozenAttempt.id } }),
    Promise.resolve(frozenAttempt.answers || {}),
  ]);
  const snapshot = repairQuestionSnapshot(frozenAttempt.questionSnapshot);
  const answers = records.length > 0 ? answerRecordsToMap(records, snapshot) : normalizeAnswerMap(legacyAnswers, snapshot);
  const codingResults = Object.fromEntries(
    records
      .filter((r) => r.codingTotalCount !== null && r.codingTotalCount !== undefined)
      .map((r) => [r.questionId, { passedCount: r.codingPassedCount, totalCount: r.codingTotalCount }]),
  );
  return scoreAttemptSnapshot(snapshot, answers, {
    negativeMarking: frozenAttempt.negativeMarking,
    negativeMarkingRate: frozenAttempt.negativeMarkingRate,
    codingResults,
  });
};

const resolveFinalStatus = (attempt, requestedStatus) => {
  if (requestedStatus !== 'COMPLETED') return requestedStatus;
  const violationCount = Array.isArray(attempt?.violations) ? attempt.violations.length : 0;
  return violationCount >= (attempt?.maxViolations || 0) ? 'TERMINATED' : 'COMPLETED';
};

const ensurePendingResult = async (examId) => {
  const exam = await prisma.exam.findUnique({ where: { id: examId }, select: { organizationId: true } });
  await prisma.result.upsert({
    where: { examId },
    update: {},
    create: { examId, organizationId: exam?.organizationId || null, status: 'Pending Evaluation', totalStudents: 1 },
  });
};

// Finalization is server-owned and conditional, so a worker, a client submit, and
// a last-second request can race without completing/scoring the same attempt twice.
const completeFinalizingAttempt = async (attemptId, finalStatus, endedAt) => {
  let frozenAttempt = await prisma.examAttempt.findUnique({ where: { id: attemptId } });
  if (!frozenAttempt || frozenAttempt.status !== 'FINALIZING') return frozenAttempt;
  // Read answers only after claiming the attempt. No answer endpoint accepts the
  // FINALIZING state, so this is a stable server-side snapshot for scoring.
  const score = await calculateScore(frozenAttempt);
  const resolvedFinalStatus = resolveFinalStatus(frozenAttempt, finalStatus);
  // A submit that lands at or after the deadline was forced by the system —
  // whether that's the worker, an inline expiry check, or a client request
  // that simply arrived late — never a considered choice to stop early.
  // Only this case is eligible to be reopened later; a genuine voluntary
  // submit while time remained must stay final.
  const autoSubmitted = !frozenAttempt.expiresAt || endedAt.getTime() >= frozenAttempt.expiresAt.getTime();
  const completed = await prisma.examAttempt.updateMany({
    where: { id: attemptId, status: 'FINALIZING' },
    data: { status: resolvedFinalStatus, endedAt, score, autoSubmitted },
  });
  if (completed.count > 0) {
    await ensurePendingResult(frozenAttempt.examId);
    await enqueueCodingEvaluationJob(attemptId, frozenAttempt.questionSnapshot);
  }
  return prisma.examAttempt.findUnique({ where: { id: attemptId } });
};

const finalizeAttempt = async (attempt, finalStatus = 'COMPLETED', endedAt = new Date()) => {
  const claimed = await prisma.examAttempt.updateMany({
    where: { id: attempt.id, status: 'IN_PROGRESS' },
    data: { status: 'FINALIZING', endedAt },
  });
  const current = await prisma.examAttempt.findUnique({ where: { id: attempt.id } });
  if (!current || (claimed.count === 0 && current.status !== 'FINALIZING')) return current;
  return completeFinalizingAttempt(attempt.id, finalStatus, endedAt);
};

const claimDeadlineJobs = async (workerId, batchSize = 25) => {
  const staleBefore = new Date(Date.now() - 60_000);
  return prisma.$queryRaw`
    WITH claimable AS (
      SELECT "id"
      FROM "AttemptDeadlineJob"
      WHERE ("status" = 'PENDING' AND "runAt" <= NOW())
         OR ("status" = 'PROCESSING' AND "lockedAt" < ${staleBefore})
      ORDER BY "runAt" ASC
      LIMIT ${batchSize}
      FOR UPDATE SKIP LOCKED
    )
    UPDATE "AttemptDeadlineJob" AS job
    SET "status" = 'PROCESSING',
        "lockedAt" = NOW(),
        "lockedBy" = ${workerId},
        "attempts" = job."attempts" + 1,
        "updatedAt" = NOW()
    FROM claimable
    WHERE job."id" = claimable."id"
    RETURNING job."id", job."attemptId"
  `;
};

const processDeadlineJobs = async (workerId, batchSize = 25) => {
  const jobs = await claimDeadlineJobs(workerId, batchSize);
  for (const job of jobs) {
    try {
      const attempt = await prisma.examAttempt.findUnique({ where: { id: job.attemptId } });
      if (!attempt || ['COMPLETED', 'TERMINATED'].includes(attempt.status)) {
        await prisma.attemptDeadlineJob.update({
          where: { id: job.id },
          data: { status: 'DONE', completedAt: new Date(), lockedAt: null, lockedBy: null, lastError: null },
        });
        continue;
      }

      if (attempt.expiresAt && attempt.expiresAt.getTime() > Date.now()) {
        await prisma.attemptDeadlineJob.update({
          where: { id: job.id },
          data: { status: 'PENDING', runAt: attempt.expiresAt, lockedAt: null, lockedBy: null },
        });
        continue;
      }

      const finalized = await finalizeAttempt(attempt, 'COMPLETED', attempt.expiresAt || new Date());
      if (!finalized || !['COMPLETED', 'TERMINATED'].includes(finalized.status)) {
        throw new Error(`Attempt ${attempt.id} did not reach a final state`);
      }
      await prisma.attemptDeadlineJob.update({
        where: { id: job.id },
        data: { status: 'DONE', completedAt: new Date(), lockedAt: null, lockedBy: null, lastError: null },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await prisma.attemptDeadlineJob.updateMany({
        where: { id: job.id, lockedBy: workerId },
        data: {
          status: 'PENDING',
          runAt: new Date(Date.now() + 30_000),
          lockedAt: null,
          lockedBy: null,
          lastError: message.slice(0, 2000),
        },
      });
    }
  }
  return jobs.length;
};

const finalizeIfExpired = async (attempt) => {
  if (!attempt?.expiresAt || attempt.expiresAt.getTime() > Date.now()) return null;
  return finalizeAttempt(attempt, 'COMPLETED', attempt.expiresAt);
};

const syncActiveAttemptDeadline = async (attempt, mapping, profile) => {
  if (!attempt || attempt.status !== 'IN_PROGRESS') return attempt;
  // `expiresAt` is fixed when an attempt starts: it is the earlier of the
  // exam-duration cap and the mapping deadline. Never recalculate an existing
  // deadline during a status refresh. In particular, if the duration expires
  // while the class window remains open, replacing it with the mapping deadline
  // would wrongly give the student more time after their timer reached zero.
  // Explicit admin extensions are handled by extendAttemptsForMapping instead.
  if (attempt.expiresAt) return attempt;

  // Compatibility for legacy attempts created before expiresAt was stored.
  const deadline = mappingDeadline(mapping, profile);
  const updated = await prisma.examAttempt.update({
    where: { id: attempt.id },
    data: { expiresAt: deadline },
  });
  await prisma.attemptDeadlineJob.upsert({
    where: { attemptId: attempt.id },
    update: { runAt: deadline, status: 'PENDING', completedAt: null, lockedAt: null, lockedBy: null },
    create: { attemptId: attempt.id, runAt: deadline },
  });
  return updated;
};

// A student may only view/start an exam once it's been mapped to their Class —
// this is what Exam Mapping actually assigns. Throws 403 if no mapping exists,
// if the exam's scheduled window hasn't opened yet or has already closed, or if
// the student has already completed/been terminated from this exam once.
const assertStudentHasMapping = async (examId, userId) => {
  const profile = await prisma.studentProfile.findUnique({ where: { userId } });
  if (!profile) throw new ApiError(403, 'Only students can take exams');

  const mapping = await prisma.examMapping.findUnique({
    where: { examId_classId: { examId, classId: profile.classId } },
    include: { exam: { select: { status: true } }, studentAssignments: { where: { userId }, select: { id: true } }, _count: { select: { studentAssignments: true } } },
  });
  if (!mapping) throw new ApiError(403, 'This exam has not been scheduled for your class');
  if (mapping._count.studentAssignments > 0 && mapping.studentAssignments.length === 0) throw new ApiError(403, 'This exam has not been assigned to you');
  if (mapping.exam.status !== 'Published') throw new ApiError(403, 'This exam has not been published yet');

  const priorAttempt = await prisma.examAttempt.findFirst({
    where: { examId, userId, status: { in: ['COMPLETED', 'TERMINATED'] } },
  });
  if (priorAttempt) throw new ApiError(403, 'You have already attempted this exam');

  const now = new Date();
  if (now < mapping.startAt) throw new ApiError(403, 'This exam has not started yet');
  const effectiveEnd = mappingDeadline(mapping, profile);
  if (now > effectiveEnd) throw new ApiError(403, 'This exam window has already ended');

  return { mapping, profile };
};

// Returns exam details + the question set (without correct answers) for the exam-taking UI.
// Both question order and option order are randomized server-side, per request, when enabled
// on the exam. The client only ever receives option text (never the correct-answer index),
// and answers are matched by text server-side, so shuffling here cannot affect scoring.
const getExamForTaking = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { mapping, profile } = await assertStudentHasMapping(id, req.user.id);

  const exam = await prisma.exam.findUnique({
    where: { id },
    include: { questions: { orderBy: { createdAt: 'asc' } } },
  });
  if (!exam) throw new ApiError(404, 'Exam not found');
  if (exam.questions.length === 0) {
    throw new ApiError(400, 'This exam has no questions configured. Please contact your exam administrator.');
  }

  let activeAttempt = await prisma.examAttempt.findFirst({
    where: { examId: id, userId: req.user.id, status: 'IN_PROGRESS' },
  });
  activeAttempt = await syncActiveAttemptDeadline(activeAttempt, mapping, profile);
  if (activeAttempt) {
    activeAttempt = await ensureQuestionSnapshot(activeAttempt);
  }
  const answerRecords = activeAttempt
    ? await prisma.examAnswer.findMany({ where: { attemptId: activeAttempt.id } })
    : [];
  const snapshot = activeAttempt?.questionSnapshot?.length
    ? activeAttempt.questionSnapshot
    : buildQuestionSnapshot(exam, exam.questions);
  const settings = await getResolvedSettings({ organizationId: exam.organizationId });

  res.json({
    id: exam.id,
    title: exam.title,
    subject: exam.subject,
    duration: exam.duration,
    totalMarks: exam.totalMarks,
    negativeMarking: exam.negativeMarking,
    strictFullscreen: settings.strictFullscreen,
    disableClipboard: settings.disableClipboard,
    graceMinutes: mapping.graceMinutes,
    hasActiveAttempt: !!activeAttempt,
    attemptId: activeAttempt?.id || null,
    status: activeAttempt?.status || null,
    answers: activeAttempt ? (answerRecords.length > 0 ? answerRecordsToMap(answerRecords, snapshot) : normalizeAnswerMap(activeAttempt.answers, snapshot)) : {},
    violations: activeAttempt?.violations || [],
    serverNow: new Date().toISOString(),
    startedAt: activeAttempt?.startedAt?.toISOString() || null,
    expiresAt: activeAttempt?.expiresAt?.toISOString() || null,
    durationSeconds: activeAttempt?.expiresAt ? Math.max(0, Math.ceil((activeAttempt.expiresAt.getTime() - Date.now()) / 1000)) : null,
    maxViolations: activeAttempt?.maxViolations || exam.maxViolations,
    calculatorEnabled: activeAttempt?.calculatorEnabled ?? exam.calculatorEnabled,
    questions: toCandidateQuestions(snapshot),
  });
});

const startAttempt = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { mapping, profile } = await assertStudentHasMapping(id, req.user.id);

  const exam = await prisma.exam.findUnique({
    where: { id },
    include: { questions: { orderBy: { createdAt: 'asc' } } },
  });
  if (!exam) throw new ApiError(404, 'Exam not found');
  if (exam.questions.length === 0) {
    throw new ApiError(400, 'This exam has no questions configured. Add questions before starting it.');
  }

  let attempt = await prisma.examAttempt.findFirst({
    where: { examId: id, userId: req.user.id, status: 'IN_PROGRESS' },
  });

  if (!attempt) {
    const startedAt = new Date();
    const accommodationMinutes = Math.max(0, profile.extraTimeMinutes || 0);
    const durationDeadline = new Date(startedAt.getTime() + (exam.duration + accommodationMinutes) * 60 * 1000);
    const mappingDeadline = mapping.endAt.getTime() + (mapping.graceMinutes + accommodationMinutes) * 60 * 1000;
    const expiresAt = new Date(Math.min(durationDeadline.getTime(), mappingDeadline));
    const questionSnapshot = buildQuestionSnapshot(exam, exam.questions);
    const latest = await prisma.examAttempt.aggregate({ where: { examId: id, userId: req.user.id }, _max: { attemptNumber: true } });
    try {
      attempt = await prisma.examAttempt.create({
        data: {
        examId: id,
        userId: req.user.id,
        attemptNumber: (latest._max.attemptNumber || 0) + 1,
        status: 'IN_PROGRESS',
        startedAt,
        expiresAt,
        negativeMarking: exam.negativeMarking,
        negativeMarkingRate: 0.25,
        maxViolations: exam.maxViolations,
        calculatorEnabled: exam.calculatorEnabled,
        questionSnapshot,
        answers: {},
        violations: [],
          deadlineJob: { create: { runAt: expiresAt } },
        },
      });
    } catch (error) {
      if (error.code !== 'P2002') throw error;
      attempt = await prisma.examAttempt.findFirst({ where: { examId: id, userId: req.user.id, status: 'IN_PROGRESS' } });
      if (!attempt) throw new ApiError(409, 'An attempt is already being started. Please retry.');
    }
  } else if (!attempt.expiresAt) {
    const expiresAt = new Date(attempt.startedAt.getTime() + exam.duration * 60 * 1000);
    attempt = await prisma.examAttempt.update({ where: { id: attempt.id }, data: { expiresAt } });
  }
  attempt = await syncActiveAttemptDeadline(attempt, mapping, profile);
  attempt = await ensureQuestionSnapshot(attempt);
  if (attempt.expiresAt) {
    await prisma.attemptDeadlineJob.upsert({
      where: { attemptId: attempt.id },
      update: {
        runAt: attempt.expiresAt,
        ...(attempt.status === 'IN_PROGRESS' ? { status: 'PENDING', completedAt: null } : {}),
      },
      create: { attemptId: attempt.id, runAt: attempt.expiresAt },
    });
  }
  const answerRecords = await prisma.examAnswer.findMany({ where: { attemptId: attempt.id } });
  const settings = await getResolvedSettings({ organizationId: exam.organizationId });

  const expiredAttempt = await finalizeIfExpired(attempt);
  if (expiredAttempt) throw new ApiError(409, 'This exam attempt has expired and was submitted automatically');

  res.status(201).json({
    attemptId: attempt.id,
    status: attempt.status,
    answers: answerRecords.length > 0 ? answerRecordsToMap(answerRecords, attempt.questionSnapshot) : normalizeAnswerMap(attempt.answers, attempt.questionSnapshot),
    violations: attempt.violations,
    questions: toCandidateQuestions(attempt.questionSnapshot),
    serverNow: new Date().toISOString(),
    startedAt: attempt.startedAt.toISOString(),
    expiresAt: attempt.expiresAt.toISOString(),
    durationSeconds: Math.max(0, Math.ceil((attempt.expiresAt.getTime() - Date.now()) / 1000)),
    maxViolations: attempt.maxViolations,
    calculatorEnabled: attempt.calculatorEnabled,
    strictFullscreen: settings.strictFullscreen,
    disableClipboard: settings.disableClipboard,
  });
});

const saveAnswer = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { questionId, answer } = req.body;
  if (!questionId) throw new ApiError(400, 'questionId is required');

  const attempt = await prisma.examAttempt.findFirst({
    where: { examId: id, userId: req.user.id, status: 'IN_PROGRESS' },
  });
  if (!attempt) {
    // A delayed offline retry may arrive after the server has already finalized
    // the deadline. Return the authoritative final snapshot so the client can
    // stop retrying; answers received after expiry are intentionally not counted.
    const finished = await prisma.examAttempt.findFirst({
      where: { examId: id, userId: req.user.id, status: { in: ['COMPLETED', 'TERMINATED'] } },
      orderBy: { endedAt: 'desc' },
    });
    if (finished) return res.json({ answers: finished.answers, status: finished.status });
    throw new ApiError(404, 'No active attempt found for this exam');
  }
  if (await finalizeIfExpired(attempt)) {
    throw new ApiError(409, 'The exam time has ended and the attempt was submitted automatically');
  }

  const frozenAttempt = await ensureQuestionSnapshot(attempt);
  const repairedSnapshot = repairQuestionSnapshot(frozenAttempt.questionSnapshot);
  const question = repairedSnapshot.find((item) => item.id === questionId);
  if (!question) throw new ApiError(400, 'Question is not part of this attempt');
  let normalizedAnswer;
  if (FREE_TEXT_TYPES.has(question.type)) {
    normalizedAnswer = String(answer ?? '').trim();
    if (!normalizedAnswer) throw new ApiError(400, 'Answer cannot be empty');
  } else {
    normalizedAnswer = question.options.find((option) => answersMatch(option, answer));
    if (!normalizedAnswer) throw new ApiError(400, 'Answer is not a valid option for this question');
  }

  // Lock the attempt row while saving. The expiry worker must acquire the same
  // row before FINALIZING it, so an answer either commits before the deadline
  // snapshot is scored or is rejected—never half-saved during finalization.
  const saved = await prisma.$transaction(async (tx) => {
    const activeRows = await tx.$queryRaw`
      SELECT "id" FROM "ExamAttempt"
      WHERE "id" = ${attempt.id}
        AND "status" = 'IN_PROGRESS'
        AND "expiresAt" > NOW()
      FOR UPDATE
    `;
    if (activeRows.length === 0) return null;
    // Plain autosave never re-verifies Coding answers — clear any pass/fail
    // recorded by an earlier Run so the UI doesn't show a stale "passed" badge
    // for code that's since changed. runCode() re-populates these itself.
    const codingReset = question.type === 'Coding'
      ? { codingPassedCount: null, codingTotalCount: null, codingEvaluatedAt: null }
      : {};
    return tx.examAnswer.upsert({
      where: { attemptId_questionId: { attemptId: attempt.id, questionId } },
      update: {
        selectedAnswer: normalizedAnswer,
        revision: { increment: 1 },
        syncStatus: 'SYNCED',
        ...codingReset,
      },
      create: {
        attemptId: attempt.id,
        questionId,
        selectedAnswer: normalizedAnswer,
        revision: 1,
        syncStatus: 'SYNCED',
      },
    });
  });
  if (!saved) {
    await finalizeIfExpired(attempt);
    throw new ApiError(409, 'The exam time has ended and the attempt was submitted automatically');
  }
  res.json({
    questionId: saved.questionId,
    answer: saved.selectedAnswer,
    revision: saved.revision,
    syncStatus: saved.syncStatus,
    savedAt: saved.savedAt,
  });
});

// Guards against a student (or a broken client) hammering the Run button and
// piling up concurrent Docker containers on a VPS that also runs other
// production services. No new dependency needed for limits this simple.
const RUN_COOLDOWN_MS = 2000;
const MAX_CONCURRENT_RUNS = 6;
const lastRunAtByUser = new Map();
let activeRunCount = 0;

const runCode = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { questionId } = req.body;
  if (!questionId) throw new ApiError(400, 'questionId is required');

  const lastRunAt = lastRunAtByUser.get(req.user.id) || 0;
  if (Date.now() - lastRunAt < RUN_COOLDOWN_MS) {
    throw new ApiError(429, 'Please wait a moment before running again.');
  }
  if (activeRunCount >= MAX_CONCURRENT_RUNS) {
    throw new ApiError(503, 'The code runner is busy. Please try again shortly.');
  }

  const attempt = await prisma.examAttempt.findFirst({
    where: { examId: id, userId: req.user.id, status: 'IN_PROGRESS' },
  });
  if (!attempt) throw new ApiError(404, 'No active attempt found for this exam');
  if (await finalizeIfExpired(attempt)) {
    throw new ApiError(409, 'The exam time has ended and the attempt was submitted automatically');
  }

  const frozenAttempt = await ensureQuestionSnapshot(attempt);
  const snapshot = Array.isArray(frozenAttempt.questionSnapshot) ? frozenAttempt.questionSnapshot : [];
  const question = snapshot.find((item) => item.id === questionId);
  if (!question || question.type !== 'Coding') throw new ApiError(400, 'This question does not accept code execution');

  const questionRecord = await prisma.question.findUnique({ where: { id: questionId }, select: { testCases: true } });
  const testCases = Array.isArray(questionRecord?.testCases) ? questionRecord.testCases : [];

  const code = String(req.body.code ?? '');
  lastRunAtByUser.set(req.user.id, Date.now());
  activeRunCount += 1;
  try {
    const result = await runJavaBatch({ code, testCases });

    if (result.executionFailed) {
      return res.status(503).json({ message: 'The code runner is temporarily unavailable. Please try again.' });
    }
    if (result.compileError) {
      return res.json({ compileError: result.compileError, testResults: null });
    }

    const testResults = result.testResults.map((r, idx) => ({
      passed: !r.timedOut && codeOutputMatches(r.actualOutput, testCases[idx]?.expectedOutput),
      timedOut: r.timedOut,
    }));
    const passedCount = testResults.filter((r) => r.passed).length;
    const totalCount = testResults.length;

    // Persist the code that was just verified, together with its fresh
    // pass/fail count, in the same write — this is the "give marks directly"
    // path: the post-submission worker later re-checks the truly final code.
    const activeRows = await prisma.$queryRaw`
      SELECT "id" FROM "ExamAttempt"
      WHERE "id" = ${attempt.id} AND "status" = 'IN_PROGRESS' AND "expiresAt" > NOW()
      FOR UPDATE
    `;
    if (activeRows.length > 0) {
      await prisma.examAnswer.upsert({
        where: { attemptId_questionId: { attemptId: attempt.id, questionId } },
        update: {
          selectedAnswer: code,
          revision: { increment: 1 },
          syncStatus: 'SYNCED',
          codingPassedCount: passedCount,
          codingTotalCount: totalCount,
          codingEvaluatedAt: new Date(),
        },
        create: {
          attemptId: attempt.id,
          questionId,
          selectedAnswer: code,
          revision: 1,
          syncStatus: 'SYNCED',
          codingPassedCount: passedCount,
          codingTotalCount: totalCount,
          codingEvaluatedAt: new Date(),
        },
      });
    }

    res.json({
      compileError: null,
      testResults: testResults.map((r) => ({ passed: r.passed, timedOut: r.timedOut })),
      passedCount,
      totalCount,
      allPassed: totalCount > 0 && passedCount === totalCount,
    });
  } finally {
    activeRunCount -= 1;
  }
});

const recordViolation = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { type, description, clientViolationId } = req.body;
  if (!type) throw new ApiError(400, 'Violation type is required');

  const attempt = await prisma.examAttempt.findFirst({
    where: { examId: id, userId: req.user.id, status: 'IN_PROGRESS' },
  });
  if (!attempt) {
    // The attempt may already be terminated/completed (e.g. a queued retry landing
    // after the exam ended offline). Return the final state instead of erroring so
    // background sync loops can resolve cleanly rather than retrying forever.
    const finished = await prisma.examAttempt.findFirst({
      where: { examId: id, userId: req.user.id },
      orderBy: { createdAt: 'desc' },
    });
    if (finished) return res.json({ violations: finished.violations, status: finished.status });
    throw new ApiError(404, 'No attempt found for this exam');
  }

  if (await finalizeIfExpired(attempt)) {
    return res.json({ violations: attempt.violations || [], status: 'COMPLETED' });
  }

  const endedAt = new Date();
  const recorded = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "ExamAttempt" WHERE "id" = ${attempt.id} FOR UPDATE`;
    const locked = await tx.examAttempt.findUnique({ where: { id: attempt.id } });
    if (!locked || locked.status !== 'IN_PROGRESS') return { attempt: locked, duplicate: false, shouldTerminate: false };
    const existing = Array.isArray(locked.violations) ? locked.violations : [];
    if (clientViolationId && existing.some((violation) => violation.clientViolationId === clientViolationId)) {
      return { attempt: locked, duplicate: true, shouldTerminate: false };
    }
    const violations = [...existing, {
      id: crypto.randomUUID(),
      clientViolationId,
      timestamp: endedAt.getTime(),
      type,
      description: String(description || type),
    }];
    const shouldTerminate = violations.length >= locked.maxViolations;
    const updated = await tx.examAttempt.update({
      where: { id: locked.id },
      data: { violations, ...(shouldTerminate ? { status: 'FINALIZING', endedAt } : {}) },
    });
    return { attempt: updated, duplicate: false, shouldTerminate };
  });

  if (!recorded.attempt) throw new ApiError(404, 'No attempt found for this exam');
  if (recorded.shouldTerminate) {
    const finalized = await completeFinalizingAttempt(recorded.attempt.id, 'TERMINATED', endedAt);
    return res.json({ violations: finalized.violations, status: finalized.status, score: finalized.score });
  }
  res.json({ violations: recorded.attempt.violations, status: recorded.attempt.status });
});

const submitAttempt = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { status } = req.body;

  const attempt = await prisma.examAttempt.findFirst({
    where: { examId: id, userId: req.user.id, status: 'IN_PROGRESS' },
  });

  if (!attempt) {
    // Idempotent: if a previous submit already landed (e.g. this is a retried
    // request whose earlier response was lost to a flaky connection), just
    // return the already-finalized result instead of erroring.
    const finished = await prisma.examAttempt.findFirst({
      where: { examId: id, userId: req.user.id, status: { in: ['COMPLETED', 'TERMINATED'] } },
      orderBy: { endedAt: 'desc' },
    });
    if (finished) {
      const confirmedAt = new Date().toISOString();
      return res.json({ attemptId: finished.id, status: finished.status, score: finished.score, submittedAt: finished.endedAt?.toISOString() || confirmedAt, serverConfirmedAt: confirmedAt });
    }
    throw new ApiError(404, 'No active attempt found for this exam');
  }

  const finalStatus = status === 'TERMINATED' ? 'TERMINATED' : 'COMPLETED';
  const updated = await finalizeAttempt(attempt, finalStatus);

  const serverConfirmedAt = new Date().toISOString();
  res.json({ attemptId: updated.id, status: updated.status, score: updated.score, submittedAt: updated.endedAt?.toISOString() || serverConfirmedAt, serverConfirmedAt });
});

// Scores are only ever revealed to the student once the org's Admin has explicitly
// published the Result for that exam — an unpublished/missing Result row means
// "Pending Evaluation" and the raw score is withheld entirely, not just hidden in the UI.
const historyEntry = (attempt, publishedExamIds) => {
  const isPublished = publishedExamIds.has(attempt.examId);
  return {
    examId: attempt.examId,
    examTitle: attempt.exam.title,
    examSubject: attempt.exam.subject,
    examDuration: attempt.exam.duration,
    totalMarks: attempt.exam.totalMarks,
    isTestExam: attempt.exam.isTestExam,
    status: attempt.status,
    resultStatus: isPublished ? 'Published' : 'Pending Evaluation',
    score: isPublished ? attempt.score : null,
    date: (attempt.endedAt || attempt.createdAt).getTime(),
  };
};

const historySummary = async (userId, excludeTests) => {
  const attempts = await prisma.examAttempt.findMany({
    where: {
      userId,
      status: { in: ['COMPLETED', 'TERMINATED'] },
      ...(excludeTests ? { exam: { isTestExam: false } } : {}),
    },
    select: {
      examId: true,
      score: true,
      endedAt: true,
      createdAt: true,
      exam: { select: { duration: true, totalMarks: true, subject: true } },
    },
    orderBy: { endedAt: 'desc' },
  });

  const examIds = [...new Set(attempts.map((a) => a.examId))];
  const published = examIds.length
    ? await prisma.result.findMany({ where: { examId: { in: examIds }, status: 'Published' }, select: { examId: true } })
    : [];
  const publishedExamIds = new Set(published.map((r) => r.examId));
  const subjects = new Map();
  let totalDurationMinutes = 0;
  let publishedCount = 0;
  let pendingCount = 0;
  let totalObtained = 0;
  let totalPossible = 0;
  let bestScorePercent = null;
  let lastExamAt = null;

  for (const attempt of attempts) {
    totalDurationMinutes += attempt.exam.duration || 0;
    const at = (attempt.endedAt || attempt.createdAt)?.getTime?.() || null;
    if (at && (lastExamAt === null || at > lastExamAt)) lastExamAt = at;

    if (!publishedExamIds.has(attempt.examId)) {
      pendingCount += 1;
      continue;
    }
    publishedCount += 1;
    const marks = attempt.exam.totalMarks || 0;
    const score = attempt.score || 0;
    totalObtained += score;
    totalPossible += marks;
    const pct = marks > 0 ? (score / marks) * 100 : 0;
    if (marks > 0 && (bestScorePercent === null || pct > bestScorePercent)) bestScorePercent = pct;

    const subject = subjects.get(attempt.exam.subject) || { subject: attempt.exam.subject, obtained: 0, total: 0 };
    subject.obtained += score;
    subject.total += marks;
    subjects.set(attempt.exam.subject, subject);
  }

  return {
    totalCompleted: attempts.length,
    totalDurationMinutes,
    lastExamAt,
    publishedCount,
    pendingCount,
    totalObtained,
    totalPossible,
    bestScorePercent,
    subjects: [...subjects.values()].map((subject) => ({
      ...subject,
      percent: subject.total > 0 ? Math.round((subject.obtained / subject.total) * 100) : 0,
    })),
    publishedExamIds,
  };
};

const myHistory = asyncHandler(async (req, res) => {
  const excludeTests = req.query.excludeTests === 'true' || req.query.scope === 'results';
  const summary = await historySummary(req.user.id, excludeTests);

  if (req.query.page === undefined && req.query.pageSize === undefined) {
    const attempts = await prisma.examAttempt.findMany({
      where: { userId: req.user.id, status: { in: ['COMPLETED', 'TERMINATED'] }, ...(excludeTests ? { exam: { isTestExam: false } } : {}) },
      include: { exam: true },
      orderBy: { endedAt: 'desc' },
    });
    return res.json(attempts.map((attempt) => historyEntry(attempt, summary.publishedExamIds)));
  }

  const search = String(req.query.search || '').trim();
  const status = ['Published', 'Pending Evaluation'].includes(req.query.status) ? req.query.status : undefined;
  const attemptStatus = ['COMPLETED', 'TERMINATED'].includes(req.query.attemptStatus) ? req.query.attemptStatus : undefined;
  const examFilter = {
    ...(excludeTests ? { isTestExam: false } : {}),
    ...(search ? { OR: [{ title: { contains: search, mode: 'insensitive' } }, { subject: { contains: search, mode: 'insensitive' } }] } : {}),
    ...(status === 'Published' ? { results: { some: { status: 'Published' } } } : {}),
    ...(status === 'Pending Evaluation' ? { results: { none: { status: 'Published' } } } : {}),
  };
  const where = {
    userId: req.user.id,
    status: attemptStatus || { in: ['COMPLETED', 'TERMINATED'] },
    ...(Object.keys(examFilter).length ? { exam: examFilter } : {}),
  };
  const listQuery = parseListQuery(req.query, {
    defaultSort: 'date',
    sortable: {
      date: { endedAt: 'desc' },
      examTitle: { exam: { title: 'asc' } },
      examSubject: { exam: { subject: 'asc' } },
      examDuration: { exam: { duration: 'asc' } },
      status: { status: 'asc' },
      score: { score: 'desc' },
    },
  });
  listQuery.orderBy = applySortOrder(listQuery.orderBy, listQuery.order);
  const [attempts, total] = await prisma.$transaction([
    prisma.examAttempt.findMany({ where, include: { exam: true }, orderBy: listQuery.orderBy, skip: listQuery.skip, take: listQuery.take }),
    prisma.examAttempt.count({ where }),
  ]);

  const { publishedExamIds, ...summaryData } = summary;
  res.json({ ...paginated(attempts.map((attempt) => historyEntry(attempt, publishedExamIds)), total, listQuery), summary: summaryData });
});

// Read-only progress snapshot for the Active Exams list — does NOT create an
// attempt as a side effect (unlike startAttempt), so simply viewing the list
// can never start the clock on an exam.
const myAttemptStatus = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { mapping, profile } = await assertStudentHasMapping(id, req.user.id);
  const [attempt, latestFinished, totalQuestions] = await Promise.all([
    prisma.examAttempt.findFirst({
      where: { examId: id, userId: req.user.id, status: 'IN_PROGRESS' },
      include: { answerRecords: { select: { questionId: true } } },
    }),
    prisma.examAttempt.findFirst({
      where: { examId: id, userId: req.user.id, status: { in: ['COMPLETED', 'TERMINATED'] } },
      orderBy: { endedAt: 'desc' },
    }),
    prisma.question.count({ where: { examId: id } }),
  ]);
  const refreshedAttempt = await syncActiveAttemptDeadline(attempt, mapping, profile);
  const finalized = refreshedAttempt ? await finalizeIfExpired(refreshedAttempt) : null;
  const activeAttempt = finalized ? null : refreshedAttempt;
  const receiptAttempt = finalized || (!activeAttempt ? latestFinished : null);
  const codingJob = receiptAttempt
    ? await prisma.codingEvaluationJob.findUnique({ where: { attemptId: receiptAttempt.id } })
    : null;
  const serverNow = new Date().toISOString();
  res.json({
    hasActiveAttempt: !!activeAttempt,
    status: receiptAttempt?.status || activeAttempt?.status || null,
    serverNow,
    attemptId: receiptAttempt?.id || activeAttempt?.id || null,
    submittedAt: receiptAttempt?.endedAt?.toISOString() || null,
    serverConfirmedAt: receiptAttempt ? serverNow : null,
    expiresAt: activeAttempt?.expiresAt?.toISOString() || null,
    answeredCount: activeAttempt
      ? (activeAttempt.answerRecords.length || Object.keys(activeAttempt.answers || {}).length)
      : 0,
    totalQuestions,
    score: receiptAttempt?.score ?? null,
    codingEvaluation: codingJob ? {
      status: codingJob.status,
      totalQuestions: codingJob.totalQuestions,
      evaluatedQuestions: codingJob.evaluatedQuestions,
    } : null,
  });
});

const myScorecard = asyncHandler(async (req, res) => {
  const attempt = await prisma.examAttempt.findFirst({
    where: { examId: req.params.id, userId: req.user.id, status: { in: ['COMPLETED', 'TERMINATED'] } },
    include: { exam: true, user: { include: { studentProfile: true } } },
    orderBy: { endedAt: 'desc' },
  });
  if (!attempt) throw new ApiError(404, 'Completed attempt not found');
  const published = await prisma.result.findFirst({ where: { examId: attempt.examId, status: 'Published' } });
  if (!published) throw new ApiError(403, 'Results have not been published yet');
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="scorecard-${attempt.examId}.pdf"`);
  const doc = new PDFDocument({ margin: 50 });
  doc.pipe(res);
  doc.fontSize(20).text('HexTorq Examination Scorecard', { align: 'center' }).moveDown();
  doc.fontSize(12).text(`Student: ${attempt.user.name}`);
  doc.text(`Register Number: ${attempt.user.studentProfile?.registerNumber || '-'}`);
  doc.text(`Exam: ${attempt.exam.title}`);
  doc.text(`Score: ${attempt.score} / ${attempt.exam.totalMarks}`);
  doc.text(`Result: ${attempt.score >= attempt.exam.passingMarks ? 'PASS' : 'FAIL'}`);
  doc.text(`Status: ${attempt.status}`);
  doc.end();
});

module.exports = {
  getExamForTaking, startAttempt, saveAnswer, runCode, recordViolation, submitAttempt, myHistory, myAttemptStatus,
  myScorecard, processDeadlineJobs, calculateScore,
};
