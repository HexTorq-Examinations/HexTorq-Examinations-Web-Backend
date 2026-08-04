-- AlterTable
ALTER TABLE "ExamAnswer" ADD COLUMN "codingPassedCount" INTEGER,
ADD COLUMN "codingTotalCount" INTEGER,
ADD COLUMN "codingEvaluatedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "CodingEvaluationJob" (
    "id" TEXT NOT NULL,
    "attemptId" TEXT NOT NULL,
    "runAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "totalQuestions" INTEGER NOT NULL DEFAULT 0,
    "evaluatedQuestions" INTEGER NOT NULL DEFAULT 0,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lockedAt" TIMESTAMP(3),
    "lockedBy" TEXT,
    "lastError" TEXT,
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CodingEvaluationJob_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CodingEvaluationJob_attemptId_key" ON "CodingEvaluationJob"("attemptId");

-- CreateIndex
CREATE INDEX "CodingEvaluationJob_status_runAt_idx" ON "CodingEvaluationJob"("status", "runAt");

-- CreateIndex
CREATE INDEX "CodingEvaluationJob_status_lockedAt_idx" ON "CodingEvaluationJob"("status", "lockedAt");

-- AddForeignKey
ALTER TABLE "CodingEvaluationJob" ADD CONSTRAINT "CodingEvaluationJob_attemptId_fkey" FOREIGN KEY ("attemptId") REFERENCES "ExamAttempt"("id") ON DELETE CASCADE ON UPDATE CASCADE;
