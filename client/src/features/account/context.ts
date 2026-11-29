import { createContext, useContext } from "react"

export type Preferences = {
  language: "en" | "ru"
  assistant_language?: "en" | "ru" | null
  hint_frequency: "rare" | "normal" | "on_demand"
  hint_types: string[]
  retain_transcript: boolean
}
export type Account = { id: string; name: string; email: string | null; preferences: Preferences }
export type Session = { access_token: string; user: Account }

export type AccountContextValue = {
  token: string
  account: Account
  preferences: Preferences
  api: <T>(path: string, init?: RequestInit) => Promise<T>
  savePreferences: (value: Partial<Preferences>) => Promise<void>
  logout: () => Promise<void>
}
export const AccountContext = createContext<AccountContextValue | null>(null)
export function useAccount() {
  const value = useContext(AccountContext)
  if (!value) throw new Error("AccountProvider is required")
  return value
}
