# Send G2 audio to a live meeting session

## Goal

Deliver every PCM byte that the Even Hub SDK passes to the WebView to the backend. The first version uses a binary WebSocket and raw mono PCM16 little-endian audio at 16 kHz. This is 32,000 audio bytes per second before frame headers. Codec support is outside the scope of this version. Measure buffering, delivery, and acknowledgment latency separately from model processing time.

## Start and stop

The client accepts the meeting ID and the current user's token. For simulator testing, let users enter both in the WebView before starting. Keep the token in memory. The client creates a session with POST /api/meetings/:meetingId/live-sessions, opens /api/meetings/:meetingId/live, sends session.start, and waits for session.resumed. After successfully creating the G2 page, the client responds to a user action by subscribing to onEvenHubEvent and enabling the microphone with audioControl(true). Show an error if the SDK rejects the request. Display an indicator on the glasses during capture. Declare permissions for the glasses microphone and network access to the backend.

Each start creates one turn in this first phase. Repeated taps during startup or shutdown are idempotent. When stopping, turn off the microphone, send any remaining audio, wait for audio.accepted for every frame, and send input_audio_buffer.commit with the actual frame_count. Show delivery to the server and admission for processing separately. Skip the commit when the recording is empty. Continuous meetings will require segmentation in a later phase. In this phase, automatically finish the turn before it exceeds the server's 1 MiB limit and inform the user.

## Wire format

Control and acknowledgment messages use existing JSON messages. In an authenticated session, a binary message contains the protocol version (one byte with value 1), the turn UUID (16 bytes), seq (zero-based uint16 big-endian), and the raw PCM bytes. Version 1 fixes the audio format. Each nonempty audioEvent already contains a PCM block. Send it immediately when the acknowledgment window and send budget allow. Event sizes and intervals vary. Account for the server limit of 1,200 audio frames per user per minute. When the budget or window is exhausted, concatenate buffered bytes in order before the next send, within the turn limits. On stop, send the remainder through the same queue. In the simulator, measure byteLength, intervals between events, and the time from callback to send. On the server, validate version, length, two-byte alignment, and seq. Reuse the same ownership checks, limits, appendFrame, acknowledgments, and deduplication rules as for JSON. Convert to the existing storage format only after the server receives the frame. Existing JSON clients continue to work.

## Errors and recovery

Keep unacknowledged frames in memory only. Allow up to four sent frames without an ACK. On disconnection or acknowledgment timeout, stop the microphone and offer to redeliver to the same session with the same request_id and seq. If the commit ACK is lost, repeat the idempotent commit. Limit the queue to one turn. Show the precise state on overflow, exit, microphone rejection, or a processing error. Release subscriptions and the microphone on completion. Keep audio and tokens out of logs.

## Verification

- Use the simulator to verify explicit start, the visible indicator, stop, SDK rejection, and disconnection. Test the physical G2 microphone separately when a device is available.
- Automatically send a known PCM stream through client framing, a real backend WebSocket, and turn assembly. Compare byte length and SHA-256 before sending and after assembly. Use a local audio provider stub.
- Verify a short final block, an empty recording, replaying a frame after a lost ACK, a gap in seq, an invalid version, an odd PCM byte length, a binary packet before authentication, and continued support for the JSON protocol.
- Configure TypeScript ESLint rules for unhandled promises in the client. Linting, type checking, tests, and the build must be reproducible through pnpm.
