import { useEffect, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import styles from "./PrivacyPage.module.css"

const updated = new Date("2026-11-28T12:00:00Z")
const contact = "gamemode61@gmail.com"
const mail = <a href={`mailto:${contact}`}>{contact}</a>

const collected = [
  ["Your account", "Name and email from Google sign-in", "When you sign in"],
  ["Google Calendar", "Event titles, times, attendees and descriptions", "After you connect Calendar"],
  ["Google Drive", "Only the files you pick in the Google file picker", "When you pick a file"],
  ["Telegram", "Messages, senders and dates in the chats you choose", "After you sign in to Telegram and choose chats"],
  ["GBrain", "Pages that match a search, read live; no copy is kept", "During preparation and calls, after you connect it"],
  ["Even G2 glasses and phone", "Speech from the microphone during a meeting you start, turned into text", "Only while a meeting is running"],
  ["Voice samples", "A short sample of your voice, or of a contact you upload", "When you record or upload one"],
  ["Your input", "Meetings, goals, notes, documents, rules and decisions you add", "When you add them"],
  ["Technical data", "Sign-in sessions, device pairing, error logs", "While you use the service"],
]

const scopes = [
  ["Basic profile and email (openid, email, profile)", "To create your account and sign you in"],
  ["See your calendar events (calendar.events.readonly)", "To list upcoming meetings and know who you are meeting"],
  ["Calendar events created by Bullshift (calendar.events.owned)", "To create or update a meeting you plan in Bullshift, only when you ask"],
  ["Files you choose in Google Drive (drive.file)", "To read the documents you pick for a meeting; no other files"],
  ["Read your email (gmail.readonly), when available", "To find agreements and promises in threads with the people you meet, only if you connect Gmail"],
]

const providers = [
  ["OpenRouter", "Routes requests to the AI models below", "Text and audio of the current task"],
  ["Google (Gemini models)", "Writes hints, reports and answers", "Conversation text and matching facts"],
  ["OpenAI (Whisper and embedding models)", "Turns speech into text; indexes your documents for search", "Meeting audio while it is processed; document text"],
  ["Timeweb Cloud, Netherlands", "Runs our servers and database", "All stored data, encrypted at rest"],
  ["Telegram, Google, GBrain", "The sources you connect", "Your sign-in tokens for them, stored encrypted"],
]

const retention = [
  ["Meeting audio", "Not stored: used only while it is turned into text"],
  ["Full transcript", "Only if “Keep transcript” is on in Settings, and no longer than 3 months; otherwise the report keeps short excerpts"],
  ["Data from a connected source", "Until you disconnect the source, and no longer than 3 months"],
  ["GBrain pages", "Not stored: searched live"],
  ["Voice samples", "Until you replace or delete them, and no longer than 3 months"],
  ["Your account and everything in it", "Until you delete the account, and no longer than 3 months after collection; backups are deleted on the same schedule"],
]

function Table({ head, rows }: { head: string[]; rows: string[][] }) {
  const { t } = useTranslation("privacy")
  return <div className={styles.tableWrap}><table>
    <thead><tr>{head.map(cell => <th key={cell} scope="col">{t(cell)}</th>)}</tr></thead>
    <tbody>{rows.map(row => <tr key={row[0]}>{row.map((cell, index) => index === 0 ? <th key={cell} scope="row">{t(cell)}</th> : <td key={cell}>{t(cell)}</td>)}</tr>)}</tbody>
  </table></div>
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  const { t } = useTranslation("privacy")
  return <section><h2>{t(title)}</h2>{children}</section>
}

export function PrivacyPage() {
  const { t, i18n } = useTranslation("privacy")
  useEffect(() => { document.title = t("Privacy Policy") + " · Bullshift" }, [t])
  return <div className={styles.page}>
    <header className={styles.header}><a href="/" className={styles.brand}>Bullshift</a></header>
    <main className={styles.content}>
      <h1>{t("Privacy Policy")}</h1>
      <p className={styles.updated}>{t("Last updated")} {updated.toLocaleDateString(i18n.language, {day:"numeric", month:"short", year:"numeric", timeZone:"UTC"})}</p>
      <p className={styles.lead}>{t("Bullshift reads only the sources you connect, uses them to give you hints with their source, and never sells your data or uses it to train AI models.")}</p>
      <p>{t("Bullshift is a negotiation assistant for Even G2 smart glasses, an independent project run by Andrew Zatsepin, a private individual (“we”, “us”). There is no company behind it yet. It builds a model of the people you negotiate with from the chats, calendar events, files and notes you choose to connect. During a conversation it shows short hints on your lens, always with where and when something was said.")}</p>
      <p>{t("This policy covers the website at bullshift.live, the web workspace, the Bullshift app in the Even app and on the glasses. Questions:")} {mail}.</p>

      <Section title="Our role and your responsibility">
        <p>{t("Bullshift is a free, non-commercial hackathon project. We provide the technology; you decide what to connect, whom to record and what to do with the hints.")}</p>
        <ul>
          <li><strong>{t("You are responsible for the people in your conversations.")}</strong> {t("Before you record or analyze a conversation, or connect chats, events and files that involve other people, you must tell them and get their consent where your local law requires it. Bullshift does not notify them for you.")}</li>
          <li><strong>{t("We act only on your instructions.")}</strong> {t("We process this data only to show the results to you, and we are not responsible for how you collect it or use the hints.")}</li>
          <li><strong>{t("No use beyond the project.")}</strong> {t("We do not use the data for anything beyond running Bullshift during the hackathon, do not plan to use it later, and do not sell or share it.")}</li>
          <li><strong>{t("Deleted within 3 months.")}</strong> {t("We delete all collected data no later than 3 months after it was collected, or sooner if you ask.")}</li>
        </ul>
        <p>{t("This section does not limit rights you have under data protection law that cannot be waived.")}</p>
      </Section>

      <Section title="Information we collect">
        <p>{t("We collect only what you give us or what you connect. Each source is off until you turn it on.")}</p>
        <Table head={["Source", "What we read", "When"]} rows={collected} />
        <p>{t("We do not use cookies for advertising or analytics.")}</p>
      </Section>

      <Section title="How we use information">
        <p>{t("We use your data only to provide the features you see in Bullshift:")}</p>
        <ul>
          <li>{t("Build a model of each person you meet: what they agreed to, what they push on, how they negotiate.")}</li>
          <li>{t("Prepare you for a meeting and show hints on your lens during it, each with its source and date.")}</li>
          <li>{t("Turn a finished meeting into a report: agreements, open promises and a follow-up draft.")}</li>
          <li>{t("Answer your questions about people and past conversations, citing the source.")}</li>
          <li>{t("Keep the service secure, fix errors and prevent abuse.")}</li>
        </ul>
        <p>{t("Bullshift never sends a message, email or follow-up for you without your explicit confirmation. We do not use your data for advertising, and we do not sell it.")}</p>
      </Section>

      <Section title="Google user data">
        <p>{t("Bullshift’s use and transfer of information received from Google APIs will adhere to the")} <a href="https://developers.google.com/terms/api-services-user-data-policy">{t("Google API Services User Data Policy")}</a>{t(", including the Limited Use requirements.")}</p>
        <Table head={["Permission", "Why we ask"]} rows={scopes} />
        <p>{t("We use Google user data only to provide or improve features you can see in Bullshift. We do not use it for advertising, sell it, or let people read it, except:")}</p>
        <ul>
          <li>{t("with your explicit consent for a specific item;")}</li>
          <li>{t("when needed for security, such as investigating abuse;")}</li>
          <li>{t("to comply with the law.")}</li>
        </ul>
        <p>{t("We do not use Google user data to develop, improve or train generalized AI or machine learning models. Our AI providers process it only to produce your hints and answers and are not allowed to train on it.")}</p>
      </Section>

      <Section title="AI processing and service providers">
        <p>{t("To turn speech into text and to write hints and answers, we send the relevant pieces of your data to AI models. We send only what a task needs, for example the last part of the conversation and the matching facts, not your whole history.")}</p>
        <Table head={["Provider", "What it does", "Data it receives"]} rows={providers} />
        <p>{t("We configure our AI providers so that your data is not used to train their models.")}</p>
      </Section>

      <Section title="Sharing">
        <p>{t("We share your data only with the providers listed above, and only to run Bullshift. We do not sell data, share it with advertisers or data brokers, or show ads.")}</p>
        <p>{t("We may disclose data if the law requires it, to protect the safety of people or the service, or as part of a merger or sale of the business. In a sale, this policy keeps applying to data collected under it, and we will tell you first.")}</p>
      </Section>

      <Section title="Storage, retention and deletion">
        <p>{t("We keep data for 3 months at most, and you can delete it sooner at any time.")}</p>
        <Table head={["Data", "How long we keep it"]} rows={retention} />
        <p>{t("To delete your account, use Settings or email")} {mail}{t(". You can also remove Bullshift’s access at any time in your")} <a href="https://myaccount.google.com/permissions">{t("Google Account permissions")}</a> {t("or in Telegram under Settings, Devices.")}</p>
      </Section>

      <Section title="Security">
        <p>{t("Data travels over HTTPS. Tokens for Google, Telegram and GBrain are encrypted in our database, and access to production systems is limited to the people who run the service. No system is perfectly secure; if a breach affects your data, we will tell you and the authorities as the law requires.")}</p>
      </Section>

      <Section title="Your rights and choices">
        <p>{t("You can see, export, correct or delete your data, disconnect any source, and turn off transcript retention. Email")} {mail} {t("for anything you cannot do in Settings; we reply within 30 days. Depending on where you live, for example in the EU, UK or California, you may also object to processing, restrict it, or complain to your data protection authority.")}</p>
        <h3>{t("People mentioned in your data")}</h3>
        <p>{t("The chats, events and files you connect may contain information about other people, such as the people you negotiate with. You are responsible for having the right to use that information. We process it only to give you hints and do not use voice samples of other people to identify them unless you upload one yourself.")}</p>
        <p>{t("If you believe Bullshift holds information about you through another user, email")} {mail}{t(". We will help you see it and remove it.")}</p>
      </Section>

      <Section title="Children">
        <p>{t("Bullshift is for people aged 18 and over. We do not knowingly collect data from children; if you think we have, email us and we will delete it.")}</p>
      </Section>

      <Section title="Changes to this policy">
        <p>{t("We will post any change on this page with a new date. If a change affects how we use data you already gave us, we will tell you in the app or by email before it takes effect. If we set up a company to run Bullshift, it will take over this policy and we will tell you first.")}</p>
      </Section>

      <Section title="Contact">
        <p>{t("Andrew Zatsepin. Email:")} {mail}</p>
      </Section>
    </main>
    <footer className={styles.footer}>{t("Bullshift, a hackathon project. Not affiliated with Even Realities.")}</footer>
  </div>
}
