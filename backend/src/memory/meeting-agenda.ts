import { DatabaseService } from "../database/database.service";
import { scope } from "./memory-local-catalog";
import { evidenceFingerprint, type Evidence } from "./memory.types";

export async function readAgenda(db: DatabaseService, owner: string, person: string | null): Promise<Evidence> {
  const { rows } = await db.query<{title: string; scheduled_at: Date}>(`${scope}
    SELECT title, scheduled_at FROM roster
    WHERE status='draft' AND scheduled_at >= statement_timestamp()
    ORDER BY scheduled_at, id LIMIT 5`, [owner,person]);
  const source = {
    id: "agenda", kind: "meeting", title: "Bullshift meeting schedule", href: "/meetings",
    quote: rows.length ? rows.map(row => row.scheduled_at.toISOString() + " · " + row.title).join("\n")
      : "There are no upcoming scheduled meetings in this Bullshift meeting list.",
  };
  return {...source, id: "agenda:" + evidenceFingerprint(source)};
}
