import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { App } from "./app/App"
import "./i18n"
import "./app/theme.css"

const container = document.getElementById("root")
if (!container) throw new Error("Missing React root")

const root = createRoot(container)
root.render(<StrictMode><App /></StrictMode>)
import.meta.hot?.dispose(() => root.unmount())
