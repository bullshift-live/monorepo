import { createServer } from "node:http"

function completion(prompt) {
  if (prompt.includes("Prepare a practical meeting briefing")) {
    return { key_arguments: [{ text: "Review the deadline.", source_ids: [] }], expected_objections: [], questions: [], red_lines: [] }
  }
  if (prompt.includes("Draft a factual post-meeting report")) {
    return { summary: "The deadline was discussed.", commitments: [], disputed_points: [], goal_statuses: [], follow_up_draft: "Confirm the date." }
  }
  return { hint: null }
}

function structuredCompletion(body) {
  switch (body.response_format?.json_schema?.name) {
    case "memory_query": {
      const { question } = JSON.parse(body.messages.at(-1).content)
      return { local: question, external: "", intent: "workspace", contact: "", variants: [], focus: "overview" }
    }
    case "memory_answer":
      return { mode: "answer", claims: [] }
  }
}

createServer(async (req, res) => {
  try {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString())
    if (req.url === "/v1/chat/completions") {
      if (body.stream === false) {
        const result = structuredCompletion(body)
        if (!result) return res.writeHead(400).end()
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(result) } }] }))
        return
      }
      const content = JSON.stringify(completion(body.messages[0].content))
      res.writeHead(200, { "Content-Type": "text/event-stream" })
      res.end(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`)
    } else if (req.url === "/v1/audio/transcriptions") {
      const wav = Buffer.from(body.input_audio.data, "base64")
      if (wav.toString("ascii", 0, 4) !== "RIFF" || wav.readUInt32LE(24) !== 16000 || wav.length <= 44) throw new Error("Invalid audio")
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ text: "Confirm the delivery date." }))
    } else if (req.url === "/v1/embeddings") {
      const embedding = Array(body.dimensions).fill(0)
      embedding[0] = 1
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ data: body.input.map((_, index) => ({ index, embedding })) }))
    } else {
      res.writeHead(404).end()
    }
  } catch {
    res.writeHead(400).end()
  }
}).listen(8080)
