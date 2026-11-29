import { useTranslation } from "react-i18next"
import type { Meeting } from "../meetings/model"
import type { SpokenSegment } from "./use-live-session"

export function TranscriptSegment({ segment, meeting, number }: { segment: SpokenSegment; meeting: Meeting; number?: number }) {
  const { t } = useTranslation()
  const ids = meeting.participantIds ?? []
  const name = segment.person_name || (segment.person_id && meeting.participants?.[ids.indexOf(segment.person_id)])
  const label = segment.speaker === "user" ? t("You") : name || (number
    ? t("Interlocutor {{number}}", { number }) : segment.speaker === "other"
      ? t("Interlocutor") : t("Unknown"))
  return <p><strong>{label} · </strong>{segment.transcript}</p>
}
