const FRAME_MS = 40;
const MIN_RMS = 20;      // -64 dBFS. Leave the microphone floor alone.
const TARGET_RMS = 900;  // -31 dBFS. Louder speech keeps its original level.
const MAX_GAIN = 12;

function repeatsAtMainsFrequency(pcm: Buffer, start: number, end: number, rate: number, variance: number) {
  return [50, 60].some(hz => {
    const lag = 2 * Math.round(rate / hz);
    if (end - start <= lag) return false;
    let difference = 0;
    for (let byte = start + lag; byte < end; byte += 2) {
      difference += (pcm.readInt16LE(byte) - pcm.readInt16LE(byte - lag)) ** 2;
    }
    const sampleCount = (end - start - lag) / 2;
    return difference < 0.04 * variance * sampleCount;
  });
}

function frameLevel(pcm: Buffer, start: number, end: number, rate: number) {
  let sum = 0, sumSquares = 0, deltaSquares = 0, variation = 0;
  let min = 32767, max = -32768;
  let previous = pcm.readInt16LE(start);
  for (let byte = start; byte < end; byte += 2) {
    const value = pcm.readInt16LE(byte);
    sum += value;
    sumSquares += value * value;
    const delta = value - previous;
    deltaSquares += delta ** 2;
    variation += Math.abs(delta);
    min = Math.min(min, value);
    max = Math.max(max, value);
    previous = value;
  }
  const count = (end - start) / 2;
  const mean = sum / count;
  const variance = Math.max(0, sumSquares / count - mean * mean);
  // Adjacent samples of broadband hiss are weakly correlated. Avoid raising
  // the noise floor on frames dominated by rapid sample-to-sample changes.
  if (variance < MIN_RMS ** 2 || variance >= TARGET_RMS ** 2 || deltaSquares >= count * variance) {
    return { mean, gain: 1 };
  }
  // A smooth 50–60 Hz hum travels roughly two peak-to-peak ranges per cycle.
  // Check periodicity only in that slow band: a 100 Hz voice also repeats every 20 ms.
  if (variation <= (max - min) * (1 + 2 * 60 * count / rate) &&
      repeatsAtMainsFrequency(pcm, start, end, rate, variance)) return { mean, gain: 1 };
  const headroom = Math.min((32767 - mean) / (max - mean), (mean + 32768) / (mean - min));
  return { mean, gain: Math.min(MAX_GAIN, TARGET_RMS / Math.sqrt(variance), headroom) };
}

/** Raise low-level portions of a mono PCM16 packet while retaining its exact sample positions. */
export function amplifyQuietSpeech(pcm: Buffer, sampleRate: number): Buffer {
  if ((sampleRate !== 16_000 && sampleRate !== 24_000) || pcm.length % 2) return pcm;
  const frameBytes = Math.round(sampleRate * FRAME_MS / 1000) * 2;
  const frames = [];
  for (let start = 0; start < pcm.length; start += frameBytes) {
    frames.push(frameLevel(pcm, start, Math.min(start + frameBytes, pcm.length), sampleRate));
  }
  if (frames.every(frame => frame.gain === 1)) return pcm;

  const result = Buffer.from(pcm);
  for (const [index, { mean, gain }] of frames.entries()) {
    if (gain === 1) continue;
    const start = index * frameBytes;
    const count = Math.min(frameBytes, pcm.length - start) / 2;
    // Ramp inside the quieter frame, so a loud onset in the next frame stays intact.
    const left = Math.min(gain, frames[index - 1]?.gain ?? 1);
    const right = Math.min(gain, frames[index + 1]?.gain ?? 1);
    for (let n = 0; n < count; n++) {
      const position = (n + 0.5) / count;
      const factor = position < 0.5 ? left + (gain - left) * 2 * position
        : gain + (right - gain) * (2 * position - 1);
      const byte = start + 2 * n;
      result.writeInt16LE(Math.round(mean + (pcm.readInt16LE(byte) - mean) * factor), byte);
    }
  }
  return result;
}
