import { useEffect, useState } from "react"

// The server delivers complete hints. Only the lens presentation is progressive.
export function useLensHint(text: string, eventId: number | undefined) {
  const [frame, setFrame] = useState({ text: "", eventId: undefined as number | undefined, end: 0 })
  const firstWord = /^\s*\S+/.exec(text)?.[0] ?? ""
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches
  useEffect(() => {
    if (!text || reducedMotion) return
    const words = [...text.matchAll(/\S+/gu)]
    if (words.length < 2) return
    const start = performance.now()
    const interval = 95
    // Longer advice still reaches its complete frame within a few seconds.
    const perWord = Math.min(interval, 2400 / (words.length - 1))
    const timer = window.setInterval(() => {
      const index = Math.min(words.length - 1, Math.floor((performance.now() - start) / perWord))
      const word = words[index]
      setFrame({ text, eventId, end: word.index + word[0].length })
      if (index === words.length - 1) window.clearInterval(timer)
    }, interval)
    return () => window.clearInterval(timer)
  }, [eventId, text, reducedMotion])
  if (reducedMotion) return text
  return frame.text === text && frame.eventId === eventId ? text.slice(0, frame.end) : firstWord
}
