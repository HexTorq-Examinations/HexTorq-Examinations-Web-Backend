-- Existing classes are undergraduate classes unless explicitly reclassified.
ALTER TABLE "Class" ADD COLUMN "degreeLevel" TEXT NOT NULL DEFAULT 'UG';
