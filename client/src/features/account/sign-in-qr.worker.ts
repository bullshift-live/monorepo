import jsQR from "jsqr"

self.onmessage = ({ data }: MessageEvent<ImageData>) => {
  const qr = jsQR(data.data, data.width, data.height)
  self.postMessage(qr?.data)
}
