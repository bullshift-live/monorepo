import type { SpeakerCalibration } from "./speaker-calibration";

// At most ten references. Find the unique largest mutually matching set.
export function consensus(samples: SpeakerCalibration[], minimum: number): SpeakerCalibration | undefined {
  if (samples.length < minimum || samples.length > 10 || !samples.length) return;
  const matches = samples.map((a) => samples.map((b) => a.model === b.model
    && a.embedding.length === b.embedding.length
    && a.embedding.reduce((sum, value, i) => sum + value * b.embedding[i], 0) >= 0.65));
  let best: number[] = [];
  let tied = false;
  function search(group: number[], start: number) {
    if (group.length > best.length) { best = group; tied = false; }
    else if (group.length === best.length) tied = true;
    for (let i = start; i < samples.length; i++) {
      if (group.every(j => matches[i][j])) search([...group, i], i + 1);
    }
  }
  search([], 0);
  if (tied || best.length < minimum || best.length * 2 <= samples.length) return;
  const sum = samples[best[0]].embedding.map((_, i) => best.reduce((n, j) => n + samples[j].embedding[i], 0));
  const norm = Math.hypot(...sum);
  if (norm > 0) return {model: samples[best[0]].model, embedding: sum.map(n => n / norm)};
}
