import { useLayoutEffect, useRef } from "react"
import { NavigationType, useLocation, useNavigationType } from "react-router-dom"

// Track the document only. Readers and chat history own their inner scroll positions.
export function PageScroll() {
  const { key, pathname } = useLocation()
  const navigation = useNavigationType()
  const positions = useRef(new Map<string, number>())
  const previous = useRef({ pathname, key })

  useLayoutEffect(() => {
    const previous = history.scrollRestoration
    history.scrollRestoration = "manual"
    return () => { history.scrollRestoration = previous }
  }, [])

  useLayoutEffect(() => {
    const saved = positions.current
    const target = navigation === NavigationType.Pop ? saved.get(key) : previous.current.pathname !== pathname ? 0 : undefined
    if (navigation === NavigationType.Replace && key !== previous.current.key) saved.delete(previous.current.key)
    previous.current = { pathname, key }
    let observer: ResizeObserver | undefined
    function stopRestoring() {
      observer?.disconnect()
      observer = undefined
    }
    function restore() {
      if (target === undefined) return
      window.scrollTo({ top: target, behavior: "instant" })
      if (Math.abs(window.scrollY - target) < 1) stopRestoring()
    }
    if (target !== undefined) {
      observer = new ResizeObserver(restore)
      observer.observe(document.body)
      restore()
    }
    function remember() {
      if (!observer) saved.set(key, window.scrollY)
    }
    remember()
    window.addEventListener("scroll", remember, { passive: true })
    window.addEventListener("wheel", stopRestoring, { passive: true })
    window.addEventListener("pointerdown", stopRestoring, { passive: true })
    window.addEventListener("keydown", stopRestoring)
    return () => {
      stopRestoring()
      window.removeEventListener("scroll", remember)
      window.removeEventListener("wheel", stopRestoring)
      window.removeEventListener("pointerdown", stopRestoring)
      window.removeEventListener("keydown", stopRestoring)
    }
  }, [key, navigation, pathname])

  return null
}
