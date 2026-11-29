import { displayError } from "../../platform/display-error.ts"
import { apiCredentials, apiPath } from "../../platform/backend/url"

export class ApiNetworkError extends Error {
  constructor() { super("Could not reach Bullshift. Check your connection and try again.") }
}

export class ApiError extends Error {
  readonly status: number
  readonly retryAfterSeconds?: number
  constructor(status: number, message: string, retryAfterSeconds?: number) {
    super(message)
    this.status = status
    this.retryAfterSeconds = retryAfterSeconds
  }
}

export async function request<T>(path: string, init: RequestInit = {}, token?: string): Promise<T> {
  const headers = new Headers(init.headers)
  if (token) headers.set("Authorization", `Bearer ${token}`)
  if (typeof init.body === "string" && !headers.has("Content-Type")) headers.set("Content-Type", "application/json")
  const url = apiPath(path)
  let response: Response
  try {
    response = await fetch(url, { ...init, headers, credentials: apiCredentials(url), cache: "no-store" })
  } catch (cause) {
    if (cause instanceof TypeError && !init.signal?.aborted) throw new ApiNetworkError()
    throw cause
  }
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { message?: unknown; retry_after_seconds?: number } | null
    const message = Array.isArray(body?.message) ? body.message.join(" ") : body?.message
    throw new ApiError(response.status, displayError(message, `Request failed (HTTP ${response.status})`),
      response.status === 429 && Number.isSafeInteger(body?.retry_after_seconds) && Number(body?.retry_after_seconds)>0 ? body?.retry_after_seconds : undefined)
  }
  if (response.status === 204) return undefined as T
  return await response.json() as T
}
