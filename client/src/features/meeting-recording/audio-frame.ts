const HEADER_BYTES = 19
export const MAX_BYTES = 1024 * 1024
export const MAX_FRAMES = 1000
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function encodeFrame(requestId: string, seq: number, pcm: Uint8Array): Uint8Array<ArrayBuffer> {
  if (!UUID.test(requestId) || !Number.isInteger(seq) || seq < 0 || seq >= MAX_FRAMES) {
    throw new Error('Invalid audio frame identifier.')
  }
  if (!pcm.length || pcm.length % 2 || pcm.length > MAX_BYTES) {
    throw new Error('Invalid PCM16 buffer size.')
  }
  const frame = new Uint8Array(HEADER_BYTES + pcm.length)
  frame[0] = 1
  const hex = requestId.replaceAll('-', '')
  for (let i = 0; i < 16; i++) {
    frame[1 + i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  }
  new DataView(frame.buffer).setUint16(17, seq)
  frame.set(pcm, HEADER_BYTES)
  return frame
}
