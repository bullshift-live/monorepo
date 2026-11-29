export const dialogueMessages = {
  en: {
    profileLimit: "I couldn’t establish how this person behaves in that situation. Their portrait includes the following observation in a different context.",
    unknownContact: "How is this person listed in your contacts? A name or handle would help me find them.",
    missingSubject: "What would you like to know more about? A person, meeting or project name would help.",
    whichContact: (choices: string) => `Which contact do you mean: ${choices}?`,
  },
  ru: {
    profileLimit: "По доступным материалам я не могу сказать, как человек ведёт себя именно в этой ситуации. В его портрете есть наблюдение из другого контекста.",
    unknownContact: "Как этот человек записан в твоих контактах? Подскажи имя или ник, чтобы я мог найти его карточку.",
    missingSubject: "О ком или о чём ты спрашиваешь? Подскажи имя, название встречи или проекта.",
    whichContact: (choices: string) => `Кого из контактов ты имеешь в виду: ${choices}?`,
  },
};
