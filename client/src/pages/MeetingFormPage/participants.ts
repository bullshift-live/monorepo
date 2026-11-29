import type { Contact } from "../../features/meetings/mapping"

export type ParticipantRow = { id: number; name: string; contactId?: string; email?: string }

export const MAX_PARTICIPANTS = 20

const normalizedName = (name: string) => name.trim().replace(/\s+/g, " ")

export function matchingContacts(contacts: Contact[], name: string) {
  const key = normalizedName(name).toLowerCase()
  return contacts.filter(contact => normalizedName(contact.name).toLowerCase() === key)
}

export async function saveParticipants(
  rows: ParticipantRow[],
  contacts: Contact[],
  created: Map<string, Contact>,
  create: (name: string) => Promise<Contact>,
  choiceRequired: (name: string) => string,
  limitMessage: string,
) {
  const plans = rows.flatMap(row => {
    const name = normalizedName(row.name)
    if (!name) return []
    const matches = matchingContacts(contacts, name)
    if (!row.contactId && (matches.length > 1 || (row.email && matches.length))) {
      throw new Error(choiceRequired(name))
    }
    const existing = row.contactId === "new" ? undefined : row.contactId ?? matches[0]?.id
    const key = JSON.stringify([row.email?.toLowerCase() ?? null, name.toLowerCase()])
    return [{ name, existing, key }]
  })
  const identities = new Set(plans.map(plan => plan.existing ?? created.get(plan.key)?.id ?? plan.key))
  if (identities.size > MAX_PARTICIPANTS) throw new Error(limitMessage)
  const ids = new Set<string>()
  for (const { name, existing, key } of plans) {
    if (existing) {
      ids.add(existing)
      continue
    }
    let person = created.get(key)
    if (!person) {
      person = await create(name)
      created.set(key, person)
    }
    ids.add(person.id)
  }
  return [...ids]
}
