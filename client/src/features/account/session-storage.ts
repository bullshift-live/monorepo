const storageKey = "workspace.account.session"

export function storedToken() {
  try {
    const durable = localStorage.getItem(storageKey)
    if (durable) return durable
    const legacy = sessionStorage.getItem(storageKey) || ""
    if (legacy) persistToken(legacy)
    return legacy
  } catch {
    try { return sessionStorage.getItem(storageKey) || "" } catch { return "" }
  }
}

export function persistToken(token: string) {
  try {
    if (token) localStorage.setItem(storageKey, token)
    else localStorage.removeItem(storageKey)
  } catch {
    if (token) {
      try { sessionStorage.setItem(storageKey, token) } catch { /* The session can still run in memory. */ }
      return
    }
  }
  try { sessionStorage.removeItem(storageKey) } catch { /* Some WebViews disable session storage. */ }
}

export function onAccountChange(notify: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.storageArea === localStorage && (event.key === storageKey || event.key === null)) notify()
  }
  window.addEventListener("storage", onStorage)
  return () => window.removeEventListener("storage", onStorage)
}
