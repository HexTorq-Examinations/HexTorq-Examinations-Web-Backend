-- Existing classes remain valid until an administrator assigns their year.
ALTER TABLE "Class" ADD COLUMN "yearOfStudy" INTEGER;
