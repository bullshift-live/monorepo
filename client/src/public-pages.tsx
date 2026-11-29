import { createInstance } from "i18next"
import { renderToStaticMarkup } from "react-dom/server"
import { I18nextProvider } from "react-i18next"
import { translationOptions } from "./i18n/resources"
import { LandingContent } from "./pages/LandingPage/LandingPage"
import { PrivacyPage } from "./pages/PrivacyPage/PrivacyPage"

export async function renderPublicPages() {
  const i18n = createInstance()
  await i18n.init({ ...translationOptions, lng: "en" })
  const pages = [
    { path: "/", title: "Bullshift · Negotiation assistant for Even G2",
      description: "Prepare for negotiations with context from your chats, calls and files. Get discreet, sourced hints on your Even G2 glasses.",
      content: <LandingContent /> },
    { path: "/privacy", title: "Privacy Policy · Bullshift",
      description: "Learn what data Bullshift accesses, how it uses Google user data and connected sources, and how you can control and delete your data.",
      content: <PrivacyPage /> },
  ]
  return pages.map(({ content, ...page }) => ({
    ...page,
    html: renderToStaticMarkup(<I18nextProvider i18n={i18n}>{content}</I18nextProvider>),
  }))
}
