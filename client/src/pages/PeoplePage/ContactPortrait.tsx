import { useTranslation } from "react-i18next"
import { LoadingStatus } from "../../components/LoadingStatus/LoadingStatus"
import styles from "./PeoplePage.module.css"
import { formatDay } from "../../platform/format-date"

const fields = [
  ["roles_projects", "Roles and projects"],
  ["priorities", "Priorities"],
  ["communication", "Communication style"],
  ["shared_context", "Shared experience"],
  ["shared_goals", "Shared goals"],
  ["open_questions", "Open questions"],
] as const

type PortraitEvidence = { chat_id: string; message_id: number; sent_at: string; quote?: string }
type PortraitFact = { kind: string; topic_key: string; text: string; chat_id?: string; evidence?: PortraitEvidence[] }

export type TelegramPortrait = {
  summary?: string
  facts: PortraitFact[]
  sections?: Partial<Record<typeof fields[number][0] | "agreements", string[]>>
  about?: string
  about_status?: "pending" | "ready" | "unavailable" | "insufficient"
}

function BehaviorSection({ kind, title, facts }: { kind: string; title: string; facts: PortraitFact[] }) {
  const { t, i18n } = useTranslation()
  const items = facts.filter(fact => fact.kind === kind)
  if (!items.length) return null
  return <section aria-labelledby={`portrait-${kind}`} className={styles.behaviorSection}>
    <h4 id={`portrait-${kind}`}>{t(title)}</h4>
    <ul>{items.map(fact => {
      const examples = fact.evidence?.filter(ref => ref.quote)
      return <li key={`${fact.chat_id}:${kind}:${fact.topic_key}`}>
        <p>{fact.text}</p>
        {Boolean(examples?.length) && <details className={styles.portraitEvidence}>
          <summary>{t("Examples from the conversation")}</summary>
          {examples?.map(ref => <blockquote key={`${ref.chat_id}:${ref.message_id}`}>
            <p>{ref.quote}</p>
            <footer><time dateTime={ref.sent_at}>{formatDay(ref.sent_at, i18n.language)}</time>
              {" · "}{t("Message #{{id}}", { id: ref.message_id })}</footer>
          </blockquote>)}
        </details>}
      </li>
    })}</ul>
  </section>
}

export function ContactPortrait({ portrait }: { portrait: TelegramPortrait }) {
  const { t } = useTranslation()
  const { about_status: status, about, sections, summary, facts } = portrait
  const monthly = facts.some(fact => fact.kind === "behavior" || fact.kind === "hypothesis")
  return <section className={styles.card} aria-labelledby="person-portrait">
    <h3 id="person-portrait">{t("Portrait")}</h3>
    {monthly && <>
      <BehaviorSection kind="behavior" title="Observed behavior" facts={facts} />
      <BehaviorSection kind="hypothesis" title="Hypotheses" facts={facts} />
    </>}
    {!monthly && status && <section className={styles.aboutPerson} aria-labelledby="portrait-about">
      <h4 id="portrait-about">{t("About the person")}</h4>
      {status === "pending" ? <LoadingStatus>{t("Preparing the description…")}</LoadingStatus> :
        status === "ready" && about ? <p className={styles.note}>{about}</p> :
          <p className={styles.muted}>{t(status === "unavailable" ? "The description is currently unavailable." :
            "There are too few confirmed facts to describe this person yet.")}</p>}
    </section>}
    {!monthly && !sections && !status && summary && <p className={styles.note}>{summary}</p>}
    {!monthly && facts.length > 0 && <details className={styles.portraitEvidence}>
      <summary>{t("Facts from Telegram")}</summary>
      <ul className={styles.portraitFacts}>{facts.map(fact =>
        <li key={`${fact.kind}:${fact.topic_key}`}>{fact.text}</li>
      )}</ul>
    </details>}
  </section>
}


export function ContactProfileFields({ sections }: { sections?: TelegramPortrait["sections"] }) {
  const { t } = useTranslation()
  const populated = fields.map(([key, label]) => ({ key, label, items: sections?.[key] ?? [] }))
    .filter(field => field.items.length > 0)
  if (!populated.length) return null
  return <div className={styles.portraitFields}>
    {populated.map(({ key, label, items }) => <section key={key} className={styles.card} aria-labelledby={`person-${key}`}>
      <h3 id={`person-${key}`}>{t(label)}</h3>
      <ul className={styles.portraitFacts}>{items.map((line, i) => <li key={i}>{line}</li>)}</ul>
    </section>)}
  </div>
}
