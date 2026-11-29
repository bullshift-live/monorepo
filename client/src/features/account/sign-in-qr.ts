export type SignInQr = { kind: "handoff" | "google"; code: string }

function parsePayload(payload?: string): SignInQr | undefined {
  const match = /^bullshift:(handoff|google):([A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4})$/.exec(payload ?? "")
  if (match) return { kind: match[1] === "google" ? "google" : "handoff", code: match[2] }
}

function* scanRegions(width: number, height: number) {
  const fullImage = { x: 0, y: 0, width, height }
  // Downsampling averages out display scan lines that can split a large finder pattern.
  if (Math.max(width, height) > 224) yield { ...fullImage, maxSize: 224 }
  yield { ...fullImage, maxSize: 1600 }
  if (Math.max(width, height) <= 1600) return

  // Overlap the tiles so a code near a seam is still captured in full.
  const tileWidth = Math.ceil(width * 0.55)
  const tileHeight = Math.ceil(height * 0.55)
  const right = width - tileWidth
  const bottom = height - tileHeight
  for (const [x, y] of [[right / 2, bottom / 2], [0, 0], [right, 0], [0, bottom], [right, bottom]]) {
    yield { x: Math.floor(x), y: Math.floor(y), width: tileWidth, height: tileHeight, maxSize: 1600 }
  }
}

export async function readSignInQr(source: string): Promise<SignInQr> {
  const image = new Image()
  image.src = source
  await image.decode()
  const canvas = document.createElement("canvas")
  const ctx = canvas.getContext("2d", { willReadFrequently: true })
  if (!ctx) throw new Error("Could not read the QR image.")
  const worker = new Worker(new URL("./sign-in-qr.worker.ts", import.meta.url), { type: "module" })
  try {
    for (const region of scanRegions(image.naturalWidth, image.naturalHeight)) {
      const scale = Math.min(1, region.maxSize / Math.max(region.width, region.height))
      canvas.width = Math.max(1, Math.round(region.width * scale))
      canvas.height = Math.max(1, Math.round(region.height * scale))
      ctx.imageSmoothingQuality = "high"
      ctx.drawImage(image, region.x, region.y, region.width, region.height, 0, 0, canvas.width, canvas.height)
      const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height)
      const result = await new Promise<string | undefined>((resolve, reject) => {
        worker.onmessage = (event: MessageEvent<string | undefined>) => resolve(event.data)
        worker.onerror = () => reject(new Error("Could not read the QR image."))
        worker.postMessage(pixels, [pixels.data.buffer])
      })
      const qr = parsePayload(result)
      if (qr) return qr
    }
  } finally { worker.terminate() }
  throw new Error("No Bullshift sign-in QR code found.")
}
