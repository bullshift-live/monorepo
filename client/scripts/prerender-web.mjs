import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { build } from "vite"

const dist = resolve("dist")
const shell = await readFile(resolve(dist, "index.html"), "utf8")
const root = '<div id="root"></div>'
if (!shell.includes(root) || !shell.includes("<title>Bullshift</title>")) {
  throw new Error("The web build is missing its shell template")
}

const renderDir = await mkdtemp(resolve(".prerender-"))
try {
  await build({
    mode: "web",
    build: { ssr: "src/public-pages.tsx", outDir: renderDir, copyPublicDir: false },
  })
  const { renderPublicPages } = await import(pathToFileURL(resolve(renderDir, "public-pages.js")).href)
  const pages = await renderPublicPages()
  await writeFile(resolve(dist, "app-shell.html"), shell.replace("</head>", '  <meta name="robots" content="noindex">\n  </head>'))
  for (const { path, title, description, html } of pages) {
    const folder = resolve(dist, "." + path)
    await mkdir(folder, { recursive: true })
    const origin = "https://bullshift.live"
    const metadata = [
      `<title>${title}</title>`,
      `<meta name="description" content="${description}">`,
      `<link rel="canonical" href="${origin}${path}">`,
    ].join("\n    ")
    const page = shell.replace("<title>Bullshift</title>", () => metadata)
      .replace(root, () => `<div id="root">${html}</div>`)
    await writeFile(resolve(folder, "index.html"), page)
  }
} finally {
  await rm(renderDir, { recursive: true, force: true })
}
