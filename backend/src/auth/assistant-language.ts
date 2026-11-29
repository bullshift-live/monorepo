export function isSupportedLanguage(value: unknown): value is "en" | "ru" {
  return value === "en" || value === "ru";
}

export function assistantLanguage(preferences: unknown): "en" | "ru" {
  if (preferences && typeof preferences === "object" && !Array.isArray(preferences)) {
    if ("assistant_language" in preferences && isSupportedLanguage(preferences.assistant_language))
      return preferences.assistant_language;
    if ("language" in preferences && isSupportedLanguage(preferences.language))
      return preferences.language;
  }
  return "ru";
}
