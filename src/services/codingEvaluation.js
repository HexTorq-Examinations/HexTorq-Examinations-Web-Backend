const prisma = require('../lib/prisma');
const logger = require('../lib/logger');
const { runJavaBatch } = require('../utils/codeExecution');
const { codeOutputMatches } = require('../utils/scoring');

// Enqueues the authoritative post-submission re-check for an attempt's Coding
// answers. This is the source of truth: whatever a student saw pass during a
// live Run is only provisional, since they could edit the code afterwards
// without re-running it — this job re-executes the actual final saved code.
const enqueueCodingEvaluationJob = async (attemptId, snapshot) => {
  const codingQuestionCount = Array.isArray(snapshot)
    ? snapshot.filter((q) => q.type === 'Coding').length
    : 0;
  if (codingQuestionCount === 0) return;
  await prisma.codingEvaluationJob.upsert({
    where: { attemptId },
    update: { status: 'PENDING', runAt: new Date(), totalQuestions: codingQuestionCount, evaluatedQuestions: 0, lastError: null },
    create: { attemptId, totalQuestions: codingQuestionCount },
  });
};

const claimCodingEvaluationJobs = async (workerId, batchSize = 10) => {
  const staleBefore = new Date(Date.now() - 5 * 60_000); // long timeout budget for many-test-case attempts
  return prisma.$queryRaw`
    WITH claimable AS (
      SELECT "id"
      FROM "CodingEvaluationJob"
      WHERE ("status" = 'PENDING' AND "runAt" <= NOW())
         OR ("status" = 'PROCESSING' AND "lockedAt" < ${staleBefore})
      ORDER BY "runAt" ASC
      LIMIT ${batchSize}
      FOR UPDATE SKIP LOCKED
    )
    UPDATE "CodingEvaluationJob" AS job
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

const evaluateCodingAnswer = async (attemptId, question) => {
  const [answer, questionRecord] = await Promise.all([
    prisma.examAnswer.findUnique({ where: { attemptId_questionId: { attemptId, questionId: question.id } } }),
    prisma.question.findUnique({ where: { id: question.id }, select: { testCases: true } }),
  ]);
  const testCases = Array.isArray(questionRecord?.testCases) ? questionRecord.testCases : [];
  if (testCases.length === 0) return; // question misconfigured post-publish; nothing to grade against

  const code = answer?.selectedAnswer || '';
  let passedCount = 0;
  const totalCount = testCases.length;

  if (code.trim()) {
    const result = await runJavaBatch({ code, testCases });
    if (!result.compileError && !result.executionFailed) {
      passedCount = result.testResults.filter(
        (r, idx) => !r.timedOut && codeOutputMatches(r.actualOutput, testCases[idx]?.expectedOutput),
      ).length;
    }
  }

  await prisma.examAnswer.upsert({
    where: { attemptId_questionId: { attemptId, questionId: question.id } },
    update: { codingPassedCount: passedCount, codingTotalCount: totalCount, codingEvaluatedAt: new Date() },
    create: {
      attemptId, questionId: question.id, selectedAnswer: code, codingPassedCount: passedCount, codingTotalCount: totalCount, codingEvaluatedAt: new Date(),
    },
  });
};

const processCodingEvaluationJobs = async (workerId, batchSize = 10) => {
  // Deferred require avoids a circular dependency (examAttempts.controller.js
  // enqueues jobs via this module, and this module needs its scoring helper).
  const { calculateScore } = require('../controllers/examAttempts.controller');
  const jobs = await claimCodingEvaluationJobs(workerId, batchSize);

  for (const job of jobs) {
    try {
      const attempt = await prisma.examAttempt.findUnique({ where: { id: job.attemptId } });
      if (!attempt) {
        await prisma.codingEvaluationJob.update({
          where: { id: job.id },
          data: { status: 'DONE', completedAt: new Date(), lockedAt: null, lockedBy: null },
        });
        continue;
      }
      const snapshot = Array.isArray(attempt.questionSnapshot) ? attempt.questionSnapshot : [];
      const codingQuestions = snapshot.filter((q) => q.type === 'Coding');

      let evaluated = 0;
      for (const question of codingQuestions) {
        await evaluateCodingAnswer(job.attemptId, question);
        evaluated += 1;
        await prisma.codingEvaluationJob.update({ where: { id: job.id }, data: { evaluatedQuestions: evaluated } });
      }

      const score = await calculateScore(attempt);
      await prisma.$transaction([
        prisma.examAttempt.update({ where: { id: job.attemptId }, data: { score } }),
        prisma.codingEvaluationJob.update({
          where: { id: job.id },
          data: { status: 'DONE', completedAt: new Date(), lockedAt: null, lockedBy: null, lastError: null },
        }),
      ]);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error({ err: error, jobId: job.id }, 'coding evaluation job failed');
      await prisma.codingEvaluationJob.updateMany({
        where: { id: job.id, lockedBy: workerId },
        data: { status: 'PENDING', runAt: new Date(Date.now() + 30_000), lockedAt: null, lockedBy: null, lastError: message.slice(0, 2000) },
      });
    }
  }
  return jobs.length;
};

module.exports = { enqueueCodingEvaluationJob, processCodingEvaluationJobs };
