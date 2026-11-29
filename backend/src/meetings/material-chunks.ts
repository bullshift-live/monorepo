const MAX_MATERIAL_LENGTH = 200_000;
const CHUNK_LENGTH = 1_200;
const MIN_BREAK_LENGTH = 900;
const OVERLAP_LENGTH = 160;

type MaterialChunk = {
  ordinal: number;
  content: string;
  startOffset: number;
  endOffset: number;
};

export function chunkMaterial(text: string, maxLength = MAX_MATERIAL_LENGTH): MaterialChunk[] {
  if (text.length > maxLength) {
    throw new RangeError("Material exceeds its text limit");
  }

  const chunks: MaterialChunk[] = [];
  const materialEnd = text.trimEnd().length;
  let start = 0;
  while (start < materialEnd) {
    let end = codePointBoundary(text, Math.min(start + CHUNK_LENGTH, materialEnd));
    if (end < materialEnd) end = preferredEnd(text, start, end);

    const slice = text.slice(start, end);
    const leadingTrimmed = slice.trimStart();
    const content = leadingTrimmed.trimEnd();
    const startOffset = end - leadingTrimmed.length;
    const endOffset = startOffset + content.length;
    const lastEnd = chunks.at(-1)?.endOffset ?? 0;
    if (content.length && endOffset > lastEnd) {
      chunks.push({
        ordinal: chunks.length,
        content,
        startOffset,
        endOffset,
      });
    }

    if (end === materialEnd) break;
    start = codePointBoundary(text, end - OVERLAP_LENGTH);
  }
  return chunks;
}

function preferredEnd(text: string, start: number, end: number): number {
  const searchStart = start + MIN_BREAK_LENGTH;
  const tail = text.slice(searchStart, end);
  let paragraphEnd = 0;
  for (const match of tail.matchAll(/\n[^\S\n]*\n/g)) {
    paragraphEnd = match.index + match[0].length;
  }
  if (paragraphEnd) return searchStart + paragraphEnd;

  for (let i = tail.length - 1; i >= 0; i--) {
    if (/\s/.test(tail[i])) return searchStart + i + 1;
  }
  return end;
}

function codePointBoundary(text: string, offset: number): number {
  const current = text.charCodeAt(offset);
  const previous = text.charCodeAt(offset - 1);
  return current >= 0xdc00 && current <= 0xdfff && previous >= 0xd800 && previous <= 0xdbff
    ? offset - 1
    : offset;
}
