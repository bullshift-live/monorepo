-- Additional meeting participants beyond the primary person_id.
CREATE TABLE "meeting_participants" (
  "meeting_id" UUID NOT NULL REFERENCES "meetings"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "person_id" UUID NOT NULL REFERENCES "people"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "position" INTEGER NOT NULL,
  PRIMARY KEY ("meeting_id", "person_id")
);
CREATE INDEX "meeting_participants_person_id_idx" ON "meeting_participants"("person_id");
