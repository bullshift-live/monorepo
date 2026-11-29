# Live assistant architecture

See the [full design document](negotiation-assistant-design.md).

## Data flows

```mermaid
sequenceDiagram
  actor U as User
  participant G as Glasses
  participant W as WebApp
  participant A as Backend API · NestJS
  participant S as Whisper · STT
  participant C as Context Builder
  participant D as Meeting context
  participant O as OpenRouter

  U->>W: Set the meeting goal and upload documents
  W->>A: Save the meeting context
  A->>D: Save the goal and documents

  G->>W: Send audio
  W->>A: Stream audio over WebSocket
  A->>S: Send audio for transcription
  S-->>A: Return transcribed text
  A->>C: Send the turn and conversation history
  C->>D: Retrieve the relevant context
  D-->>C: Return the goal and relevant materials
  C->>O: Send the turn text and context
  O-->>C: Return a text hint
  C-->>A: Return the finished hint
  A-->>W: Deliver the hint over WebSocket
  W-->>G: Display text on the glasses
```

## Component responsibilities

- **Glasses** send audio, receive gestures, and display short hints. Longer responses stay in the WebApp.
- **WebApp** creates meetings, uploads documents and goals, starts the live session, and displays the conversation as it progresses.
- **NestJS API** accepts files and WebSocket events, combines transcription with context, and returns events to the client.
- **Whisper** transcribes audio locally. OpenRouter receives only the transcribed text.
- **Context Builder** gathers the meeting goal, recent turns, and relevant document excerpts.
- **OpenRouter** analyzes turns in the context of the meeting and generates a short text hint.

## Live-mode requirements

1. Wait for Whisper to identify a completed turn or a coherent segment before requesting model output. Individual audio frames do not trigger model requests.
2. Include only the documents needed for each request. Small contexts can be sent directly. Use RAG when there are many documents or the query needs to find a specific fact.
3. Keep hints short and relevant. A voice alone cannot establish whether someone is telling the truth or what they intend.
4. Require gesture confirmation before an action sends or changes anything. Analytical hints should only suggest actions.

## Implementation phases

- **MVP** — Upload goal text and documents. Process live audio through Whisper, combine the transcript with meeting context, send it to OpenRouter, and return short text advice.
- **Next phase** — Support PDF and DOCX uploads, text extraction, document storage, and RAG retrieval of relevant excerpts.
- **Client phase** — Choose gestures and design a compact layout for text hints on the glasses.
