CREATE TABLE "ExamMappingStudent" (
    "id" TEXT NOT NULL,
    "mappingId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ExamMappingStudent_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ExamMappingStudent_mappingId_userId_key" ON "ExamMappingStudent"("mappingId", "userId");
CREATE INDEX "ExamMappingStudent_userId_idx" ON "ExamMappingStudent"("userId");

ALTER TABLE "ExamMappingStudent" ADD CONSTRAINT "ExamMappingStudent_mappingId_fkey" FOREIGN KEY ("mappingId") REFERENCES "ExamMapping"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ExamMappingStudent" ADD CONSTRAINT "ExamMappingStudent_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
