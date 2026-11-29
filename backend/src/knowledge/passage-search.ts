const stopWords = new Set("the and for with are you have how what about this that can why our your will это как что для нам вам или есть про какой какие когда если".split(" "));

export function searchTerms(text: string) {
  const words = text.slice(0, 2400).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return [...new Set(words.filter(word => !stopWords.has(word) && (word.length >= 3 || /\d/.test(word))))].slice(0, 48);
}

export function excerptAroundMatch(text: string, terms: string[]) {
  const lower = text.toLowerCase();
  const matches = terms.map(term => lower.indexOf(term)).filter(at => at >= 0);
  if (!matches.length) return null;
  const start = Math.max(0, Math.min(...matches) - 160);
  return text.slice(start, start + 700).trim();
}
