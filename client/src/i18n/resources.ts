import type { InitOptions } from "i18next"
import privacyEn from "./privacy.en.json"
import privacyRu from "./privacy.ru.json"
import en from "./en.json"
import ru from "./ru.json"
import knowledgeEn from "./knowledge.en.json"
import knowledgeRu from "./knowledge.ru.json"
import memoryEn from "./memory.en.json"
import memoryRu from "./memory.ru.json"
import peopleEn from "./people.en.json"
import peopleRu from "./people.ru.json"
import settingsEn from "./settings.en.json"
import settingsRu from "./settings.ru.json"

export const translationOptions = {
  fallbackLng: "en",
  resources: {
    en: { privacy: privacyEn, translation: { ...en, ...memoryEn, ...peopleEn, ...settingsEn, ...knowledgeEn } },
    ru: { privacy: privacyRu, translation: { ...ru, ...memoryRu, ...peopleRu, ...settingsRu, ...knowledgeRu } },
  },
  keySeparator: false,
  nsSeparator: false,
  interpolation: { escapeValue: false },
} satisfies InitOptions
