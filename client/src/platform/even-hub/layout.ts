// The G2 text container has 8 px padding on all sides and a 27 px line pitch.
export const lensDisplay = { width: 576, height: 288, padding: 8 }
export const homeNoticeWidth = 304
const contentWidth = lensDisplay.width - 2 * lensDisplay.padding
const maxRows = Math.floor((lensDisplay.height - 2 * lensDisplay.padding) / 27)
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" })

// Conservative advance widths measured on the simulator. Budget unknown glyphs
// independently, since firmware can display each member of an emoji sequence.
export function lensTextWidth(text: string) {
  let pixels = 0
  for (const char of text) {
    if (" il!|.:,'".includes(char)) pixels += 6
    else if ("MWmw~@".includes(char)) pixels += 18
    else if (/^[ -~]$/.test(char)) pixels += 16
    else if (/^[А-ЯЁ]$/.test(char)) pixels += 19
    else if (/^[а-яё]$/.test(char)) pixels += 16
    else pixels += 28
  }
  return pixels
}

// Hint cards use the proportional lens face. Leave extra room for wide
// glyphs and retain the conservative fallback for other writing systems.
export function hintTextWidth(text: string) {
  let width = 0
  for (const char of text) {
    if (" il!|.:,'".includes(char)) width += 6
    else if ("ftjr()[]".includes(char)) width += 9
    else if ("mwMW@ЖШЩЮФжшщюф".includes(char)) width += 19
    else if (/[а-яёa-z0-9]/u.test(char)) width += 12
    else if (/[А-ЯЁA-Z]/u.test(char)) width += 16
    else width += lensTextWidth(char)
  }
  return width
}

function* wrap(text: string, availableWidth: number, measure: typeof lensTextWidth) {
  for (const paragraph of text.replace(/\r\n?/g, "\n").split("\n")) {
    let row = ""
    let pixels = 0
    for (const { segment } of graphemes.segment(paragraph.replace(/\s+/g, " ").trim())) {
      const glyph = measure(segment) > availableWidth ? "…" : segment
      const advance = measure(glyph)
      if (pixels + advance > availableWidth) {
        const space = glyph === " " ? -1 : row.lastIndexOf(" ")
        yield (space < 0 ? row : row.slice(0, space)).trimEnd()
        row = space < 0 ? "" : row.slice(space + 1)
        pixels = measure(row)
        if (pixels + advance > availableWidth) {
          yield row
          row = ""
          pixels = 0
        }
      }
      if (glyph === " " && !row) continue
      row += glyph
      pixels += advance
    }
    yield row.trimEnd()
  }
}

function withEllipsis(row: string, availableWidth: number, measure: typeof lensTextWidth) {
  let marked = ""
  let pixels = measure("…")
  for (const { segment } of graphemes.segment(row)) {
    pixels += measure(segment)
    if (pixels > availableWidth) break
    marked += segment
  }
  return marked.trimEnd() + "…"
}

export function fitLensLine(text: string, availableWidth = contentWidth, measure = lensTextWidth) {
  const line = text.replace(/\s+/g, " ").trim()
  return measure(line) > availableWidth ? withEllipsis(line, availableWidth, measure) : line
}

export function readerLines(text: string) {
  return Array.from(wrap(text, 528, hintTextWidth))
}

export const readerPageRows = 6

export function fitLensText(text: string, rowLimit = maxRows, availableWidth = contentWidth, measure = lensTextWidth) {
  const rows: string[] = []
  for (const row of wrap(text, availableWidth, measure)) {
    if (rows.length === rowLimit) {
      rows[rowLimit - 1] = withEllipsis(rows[rowLimit - 1], availableWidth, measure)
      break
    }
    rows.push(row)
  }
  return rows.join("\n")
}

export function formatLensScreen(heading: string, body: string, footer = "") {
  const top = fitLensText(heading, 2)
  const bottom = footer ? fitLensText(footer, 2) : ""
  if (!body) return [top, bottom].filter(Boolean).join("\n\n")
  const bodyRows = maxRows - top.split("\n").length - 1 - (bottom ? bottom.split("\n").length + 1 : 0)
  return [top, fitLensText(body, bodyRows), bottom].filter(Boolean).join("\n\n")
}
