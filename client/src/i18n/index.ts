import i18n from "i18next"
import { initReactI18next } from "react-i18next"
import { translationOptions } from "./resources"

const storageKey = "workspace.interface-language"
export type InterfaceLanguage = "en" | "ru"

function initialLanguage(): InterfaceLanguage {
  try {
    const saved = localStorage.getItem(storageKey)
    if (saved === "en" || saved === "ru") return saved
  } catch { /* Storage can be unavailable in a WebView. */ }
  return navigator.language.split("-")[0] === "ru" ? "ru" : "en"
}

i18n.on("languageChanged", language => { document.documentElement.lang = language })
void i18n.use(initReactI18next).init({
  lng: initialLanguage(),
  ...translationOptions,
})

export function setInterfaceLanguage(language: InterfaceLanguage) {
  void i18n.changeLanguage(language)
  try { localStorage.setItem(storageKey, language) } catch { /* Keep the in-memory choice. */ }
}

// Status fields can also contain arbitrary service messages.
export function translateStatus(text: string) {
  return i18n.exists(text) ? i18n.t(text) : text
}

export default i18n
