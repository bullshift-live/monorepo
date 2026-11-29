import { useTranslation } from "react-i18next"
import { Navigate } from "react-router-dom"
import { storedToken } from "../../features/account/session-storage"
import { useGlasses } from "../../platform/even-hub/context"
import { requiresSystemBrowser } from "../../platform/workspace-browser"
import lensView from "./assets/lens-view.webp"
import quotePhoto from "./assets/quote.webp"
import samPortrait from "./assets/sam.webp"
import styles from "./LandingPage.module.css"

const sections = [["context", "How it works"], ["model", "Example"], ["privacy", "Privacy"]] as const

const clashes = [
  { when: "today, 14:12", said: "SSO was always part of phase 1.", verdict: "Contradicts what he wrote", record: "“Ship without SSO, add it in phase 2.”", source: "Telegram, 12 Nov, 18:42" },
  { when: "today, 14:20", said: "Can we do $15k if we drop the reports?", verdict: "Below what was agreed", record: "Phase 1 is $18k, fixed. Reports included.", source: "Call notes, 17 Nov" },
]

const known = [
  { label: "Agreed", value: "Phase 1 budget $18k, fixed", source: "Call 17 Nov, Proposal v2" },
  { label: "Pushes on", value: "SSO timing", source: "4 of 6 conversations" },
  { label: "Decides with", value: "CFO sign-off on price", source: "Call 17 Nov, Telegram 3 Nov" },
]

const behavior = [
  { title: "Opening offer", left: "Fair first offer", right: "Anchors low", position: 80, note: "First offers land about 18% below the final deal.", evidence: "5 deals, Telegram and Drive" },
  { title: "Concessions", left: "Small, slow steps", right: "Big jumps", position: 22, note: "Moves in $1k steps, two or three days apart.", evidence: "Telegram, Oct to Nov" },
  { title: "Near a deadline", left: "Stays firm", right: "Reopens settled points", position: 78, note: "Reopened scope 3 times in the last week before a deadline.", evidence: "3 of 4 deadlines" },
  { title: "Moved by", left: "Urgency", right: "Written proof", position: 88, note: "Changed position both times he was shown a written agreement.", evidence: "Telegram 12 Nov, call 17 Nov" },
]

const playbook = [
  { action: "Open with the 12 Nov message", why: "He tends to reopen SSO near deadlines. Show it before he raises it." },
  { action: "Hold at $18k", why: "He moves in small steps and gave way twice when shown the proposal." },
  { action: "Ask early who signs off", why: "Price decisions usually wait for the CFO." },
]

const stories = [
  { tag: "Contradiction", who: "Maria, procurement lead", said: "We never agreed to net-30.", source: "Google Drive · MSA v3, clause 7", hint: "Signed: payment net-30 from invoice date" },
  { tag: "Manipulation: false deadline", who: "Alex, investor", said: "This offer expires tonight. Two other funds are in.", source: "Telegram · 2, 9 and 16 Oct", hint: "Same “tonight” deadline 3 times before. It moved each time.", warn: true },
  { tag: "Manipulation: anchoring", who: "Dana, landlord", said: "Market rate here is $9k a month.", source: "GBrain · your note, 3 Nov", hint: "Similar units listed at $6.8k to $7.2k", warn: true },
]

const promises = ["Reads only the chats and files you choose", "Never edits your files", "Sends nothing without your Yes", "Disconnect a source and its data is gone"]

function scrollTo(id: string) {
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches
  document.getElementById(id)?.scrollIntoView({ behavior: reduce ? "auto" : "smooth" })
}

function inTelegram() {
  const host = window as Window & { Telegram?: { WebApp?: { initData?: string } } }
  return Boolean(host.Telegram?.WebApp?.initData) || window.location.hash.includes("tgWebAppData")
}

export function LandingPage() {
  const glasses = useGlasses()
  // The landing is for people visiting the site; the Even app, the simulator and Telegram open the workspace directly.
  if (storedToken()) return <Navigate to="/meetings" replace />
  if (requiresSystemBrowser(Boolean(glasses))) return <Navigate to="/app/auth" replace />
  if (inTelegram()) return <Navigate to="/auth" replace />
  return <LandingContent />
}

export function LandingContent() {
  const { t } = useTranslation()
  return <div className={styles.page}>
    <header className={styles.header}>
      <div className={styles.headerInner}>
        <a href="/" className={styles.brand}>Bullshift</a>
        <nav aria-label={t("Sections")} className={styles.sections}>
          {sections.map(([id, label]) => <a key={id} href={`#${id}`} onClick={event => {
            event.preventDefault()
            scrollTo(id)
          }}>{t(label)}</a>)}
        </nav>
        <a href="/auth" className={styles.signIn}>{t("Sign in")}</a>
      </div>
    </header>

    <main>
      <section aria-label={t("What negotiation is")} className={styles.quote}>
        <img src={quotePhoto} alt={t("Two people negotiate at a table in a bright meeting room, one wears smart glasses")} />
        <div className={styles.quoteInner}>
          <figure>
            <svg aria-hidden="true" width="28" height="28" viewBox="0 0 24 24" fill="currentColor"><path d="M9.5 6C6.5 7.2 4.5 9.9 4.5 13.3V18h5.6v-5.6H7.4c0-2 1.2-3.7 3-4.6L9.5 6zm9 0c-3 1.2-5 3.9-5 7.3V18h5.6v-5.6h-2.7c0-2 1.2-3.7 3-4.6L18.5 6z" /></svg>
            <blockquote>{t("Negotiation is a basic means of getting what you want from others.")}</blockquote>
            <figcaption>Roger Fisher {t("and")} William Ury, <cite>Getting to Yes</cite></figcaption>
          </figure>
        </div>
      </section>

      <section className={styles.hero}>
        <div className={styles.heroInner}>
          <div className={styles.heroText}>
            <h1>{t("Know who you’re negotiating with.")}</h1>
            <p className={styles.heroLead}>{t("A model of the other side, built from your chats, calls and files. During the talk your Even G2 lens shows a quiet hint, always with the source.")}</p>
            <div className={styles.actions}>
              <a href="/auth" className={styles.ctaLight}>{t("Get started with Google")}</a>
              {/* the 3D pitch is a static page served next to the app, so a plain link, not a router Link */}
              <a href="/thequietlens/" className={styles.ctaGhost}>{t("Watch the pitch")}</a>
            </div>
            <p className={styles.note}><strong>{t("No source, no hint.")}</strong> {t("Free during beta.")}</p>
          </div>
          <figure className={styles.lensView} aria-label={t("What you see through the glasses")}>
            <img src={lensView} alt={t("Your view across a boardroom table: Sam Lee gestures at the far end, your hands rest on a contract")} />
            <div className={styles.hud}>
              <span className={styles.hudMeta}><span>{t("Listening")} 06:40</span><span>Sam Lee</span></span>
              <span>{t("Agreed 12 Nov, Telegram")}</span>
              <span>Sam: “{t("Ship without SSO, add it in phase 2")}”</span>
            </div>
            <figcaption>{t("What only you see, on the lens")}</figcaption>
          </figure>
        </div>
      </section>

      <section id="context" className={`${styles.section} ${styles.contextSection}`}>
        <div className={styles.container}>
          <div className={styles.sectionHead}>
            <h2>{t("Your tools already know them.")}</h2>
            <p>{t("Chats, meetings, documents and notes already say who agreed to what. Bullshift links it to each person and brings the right fact to your lens.")}</p>
          </div>
          <div className={styles.workspace}>
            <div className={styles.stage} aria-label={t("Fragments from your workspace, linked to one person")}>
              <div className={`${styles.fragment} ${styles.fTg}`}>
                <span className={styles.fragmentMeta}><span className={styles.tgMark} aria-hidden="true">TG</span>Telegram · Sam Lee</span>
                <span className={styles.bubble}>{t("Ship without SSO,")} <mark>{t("add it in phase 2")}</mark>. {t("Fine by me.")}<span className={styles.bubbleTime}>18:42</span></span>
              </div>
              <div className={`${styles.fragment} ${styles.fCal}`}>
                <span className={styles.calBar} aria-hidden="true" />
                <span className={styles.fragmentBody}>
                  <span className={styles.fragmentMeta}>Google Calendar · {t("Thu 27 Nov, 14:00")}</span>
                  <strong>{t("Phase 2 scope call")}</strong>
                  <span className={styles.fragmentSmall}><mark>Sam Lee</mark>, {t("you")}</span>
                </span>
              </div>
              <div className={`${styles.fragment} ${styles.fDrive}`}>
                <span className={styles.fragmentMeta}><span className={styles.docMark} aria-hidden="true" />Google Drive · Proposal v2</span>
                <strong>5. {t("Budget")}</strong>
                <span>{t("Phase 1:")} <mark>{t("$18,000, fixed price")}</mark>, {t("reports included.")}</span>
                <span className={styles.docLine} aria-hidden="true" /><span className={styles.docLineShort} aria-hidden="true" />
              </div>
              <div className={`${styles.fragment} ${styles.fNote}`}>
                <span className={styles.noteMeta}>GBrain · {t("page “Sam Lee”")}</span>
                <span><mark>{t("Needs CFO sign-off")}</mark> {t("on any price change.")}</span>
                <span className={styles.fragmentSmall}>{t("Prefers it in writing.")}</span>
              </div>
              <div className={`${styles.fragment} ${styles.fCall}`}>
                <span className={styles.fragmentMeta}><span className={styles.recDot} aria-hidden="true" />{t("Call notes")} · Even G2 · 17 Nov</span>
                <span><strong>Sam:</strong> {t("Okay,")} <mark>{t("eighteen for phase one, fixed")}</mark>.</span>
              </div>
              <span className={styles.fLink}>{t("Bullshift links it all to Sam Lee")}</span>
              <div className={`${styles.lensHint} ${styles.fLens}`} aria-label={t("Hint on the lens")}>
                <span className={styles.lensHintMeta}><span>{t("On your lens, today 14:12")}</span><span>Sam Lee</span></span>
                <span className={styles.lensHintText}>{t("Contradicts Telegram, 12 Nov: “add it in phase 2”")}</span>
              </div>
            </div>
            <p className={styles.worksWith}>{t("Works with Telegram, Gmail, Google Calendar, Google Drive, Notion, GBrain and Even G2.")}</p>
          </div>
        </div>
      </section>

      <section id="model" className={styles.section}>
        <div className={styles.container}>
          <div className={styles.sectionHead}>
            <h2>{t("One person.")}<br />{t("Everything they said.")}</h2>
            <p>{t("Agreements, pressure points and habits, each with its source. Here is Sam, a client.")}</p>
          </div>
          <div className={styles.modelGrid}>
            <figure className={styles.portrait}>
              <div className={styles.portraitImage}><img src={samPortrait} alt={t("Portrait of Sam Lee, the client in the example")} loading="lazy" /></div>
              <figcaption><strong>{t("Sam Lee, client")}</strong><span>{t("Model built from 212 messages, 3 files and GBrain")}</span></figcaption>
            </figure>
            <div className={styles.modelColumn}>
              <div>
                <h3 className={styles.listTitle}>{t("Today on the call")}</h3>
                {clashes.map(clash => <div key={clash.said} className={styles.clash}>
                  <div className={styles.clashSaid}><span className={styles.small}>Sam, {t(clash.when)}</span><span className={styles.saidText}>“{t(clash.said)}”</span></div>
                  <div className={styles.clashRecord}><span className={styles.verdict}>{t(clash.verdict)}</span><span>{t(clash.record)}</span><span className={styles.small}>{t(clash.source)}</span></div>
                </div>)}
              </div>
              <div className={styles.record}>
                <h3 className={styles.listTitle}>{t("On record")}</h3>
                <dl>
                  {known.map(item => <div key={item.label} className={styles.known}>
                    <dt>{t(item.label)}</dt><dd className={styles.knownValue}>{t(item.value)}</dd><dd className={styles.small}>{t(item.source)}</dd>
                  </div>)}
                </dl>
              </div>
            </div>
          </div>
          <div className={styles.behavior} aria-label={t("Behavior model of Sam Lee")}>
            <h3>{t("How Sam negotiates")}</h3>
            <div className={styles.traits}>
              {behavior.map(trait => <div key={trait.title} className={styles.trait}>
                <div className={styles.traitHead}><strong>{t(trait.title)}</strong><span>{t(trait.evidence)}</span></div>
                <div className={styles.scale} aria-hidden="true"><span style={{ left: `${trait.position}%` }} /></div>
                <div className={styles.traitEnds}><span>{t(trait.left)}</span><span>{t(trait.right)}</span></div>
                <p>{t(trait.note)}</p>
              </div>)}
            </div>
            <div className={styles.playbook}>
              <div><p className={styles.playbookTitle}>{t("Before today’s call")}</p><p className={styles.playbookSub}>{t("Suggested by the model. You decide.")}</p></div>
              <ol>
                {playbook.map((item, index) => <li key={item.action}><span className={styles.step} aria-hidden="true">{index + 1}</span><span><strong>{t(item.action)}</strong><span>{t(item.why)}</span></span></li>)}
              </ol>
            </div>
          </div>
        </div>
      </section>

      <section id="hints" className={styles.section}>
        <div className={`${styles.container} ${styles.hintsContainer}`}>
          <div className={styles.sectionHead}>
            <h2>{t("Catch the pressure as it happens.")}</h2>
            <p>{t("Contradictions, false deadlines, anchored prices. The lens flags them in the moment, with the receipt.")}</p>
          </div>
          <div className={styles.stories} aria-label={t("Three examples")}>
            {stories.map(story => <div key={story.tag} className={styles.story}>
              <span className={story.warn ? styles.tagWarn : styles.tag}>{t(story.tag)}</span>
              <span className={styles.who}>{t(story.who)}</span>
              <span className={styles.saidText}>“{t(story.said)}”</span>
              <div className={`${styles.lensHint} ${styles.storyHint}`} aria-label={t("Hint on the lens")}>
                <span className={styles.lensHintMeta}>{t(story.source)}</span>
                <span>{t(story.hint)}</span>
              </div>
            </div>)}
          </div>
        </div>
      </section>

      <section id="privacy" className={styles.privacy}>
        <div className={styles.privacyInner}><div className={styles.privacyBody}>
          <div className={styles.privacyText}>
            <h2>{t("Your data")}<br />{t("stays yours.")}</h2>
            <p>{t("A wrong quote is worse than silence, so the lens stays quiet without a source. What it reads is up to you.")}</p>
          </div>
          <ul>{promises.map(promise => <li key={promise}>{t(promise)}</li>)}</ul>
        </div></div>
      </section>

      <section className={styles.finale}>
        <div className={styles.finaleInner}>
          <h2>{t("Walk in prepared.")}</h2>
          <a href="/auth" className={styles.ctaAccent}>{t("Get started with Google")}</a>
        </div>
      </section>
    </main>

    <footer className={styles.footer}><div className={styles.footerInner}><span>{t("Bullshift, a hackathon project. Not affiliated with Even Realities.")}</span><a href="/privacy">{t("Privacy Policy")}</a></div></footer>
  </div>
}
