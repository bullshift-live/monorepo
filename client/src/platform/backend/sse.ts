export async function readEvents<T>(body: ReadableStream<Uint8Array>, event: string | readonly string[], apply: (item: T) => void) {
  const names = typeof event === "string" ? [event] : event
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) return
      buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, "\n")
      let end: number
      while ((end = buffer.indexOf("\n\n")) !== -1) {
        const lines = buffer.slice(0, end).split("\n")
        buffer = buffer.slice(end + 2)
        if (!lines.some(line => line.startsWith("event:") && names.includes(line.slice(6).trim()))) continue
        const data = lines.filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n")
        apply(JSON.parse(data) as T)
      }
    }
  } finally { reader.releaseLock() }
}
