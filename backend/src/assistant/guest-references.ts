import type { SpeakerTurn } from "./speaker-segments";

export type GuestReference = { tag?: number; pcm: Buffer };
export type GuestMatch = ReadonlyMap<number, GuestReference>;

// Numberless samples remain separate until the same voice is heard together with its
// reference in a later request. Packet speaker numbers never leave this function as keys.
export function collectGuestReferences(audio: Buffer, rate: number, turns: SpeakerTurn[],
  matches: GuestMatch, existing: readonly GuestReference[]) {
  const next = [...existing];
  const labels = new Set(turns.map(t=>t.packet_speaker));
  for (const label of labels) {
    if (label === undefined) continue;
    const group = turns.filter(t=>t.packet_speaker === label);
    if (group.some(t=>t.speaker !== "other" || t.person_id)) continue;
    const tags = new Set(group.flatMap(t=>t.guest_tag ? [t.guest_tag] : []));
    if (tags.size > 1) continue;
    const tag = [...tags][0];
    const matched = matches.get(label);
    if (matched?.tag && tag && matched.tag !== tag) continue;
    const stable = tag ? next.find(r=>r.tag === tag) : undefined;
    if (stable && matched && matched !== stable) {
      const duplicate = next.indexOf(matched);
      if (duplicate >= 0) next.splice(duplicate,1);
    }
    const prior = stable ?? matched;
    if (prior?.tag) continue; // Keep an independent anchor instead of learning from its own predictions.
    const parts: Buffer[] = prior ? [prior.pcm] : [];
    let available = 3 * rate * 2 - (prior?.pcm.length ?? 0);
    const gap = Buffer.alloc(Math.round(rate / 10) * 2);
    for (const t of group) {
      if (turns.some(s=>s !== t && s.start_ms < t.end_ms && s.end_ms > t.start_ms)) continue;
      const start = Math.round(rate * t.start_ms / 1000) * 2;
      const end = Math.min(audio.length, Math.round(rate * t.end_ms / 1000)*2, start + available - (parts.length ? gap.length : 0));
      if (end - start < rate * .3) continue;
      const excerpt = audio.subarray(start,end);
      let sum=0, energy=0, clipped=0;
      for (let i=0;i<excerpt.length;i+=2) {
        const x=excerpt.readInt16LE(i);
        sum+=x; energy+=x*x;
        if (Math.abs(x)>=32760) clipped++;
      }
      const count=excerpt.length/2;
      if (clipped/count>.01 || energy/count-(sum/count)**2 < 58**2) continue;
      if (parts.length) { parts.push(gap); available-=gap.length; }
      parts.push(excerpt);
      available-=excerpt.length;
    }
    if (!parts.length || (!prior && parts.reduce((sum,p)=>sum+p.length,0) < .35*2*rate)) continue;
    const result = {tag:tag ?? prior?.tag,pcm:Buffer.concat(parts)};
    const old = next.findIndex(r=>r===prior || (tag!==undefined && r.tag===tag));
    if (old>=0) next.splice(old,1);
    next.push(result);
  }
  return next.slice(-3);
}
