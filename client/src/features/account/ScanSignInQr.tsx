import { waitForEvenAppBridge } from "@evenrealities/even_hub_sdk"
import { useRef, type ChangeEvent } from "react"
import { useTranslation } from "react-i18next"
import ui from "../../components/WorkspaceUI/ui.module.css"
import { readSignInQr, type SignInQr } from "./sign-in-qr"

type Props = {
  mobileBrowser: boolean
  busy: boolean
  run: (action: () => Promise<void>) => Promise<void>
  redeem: (qr: SignInQr) => Promise<void>
}

export function ScanSignInQr({ mobileBrowser, busy, run, redeem }: Props) {
  const { t } = useTranslation()
  const file = useRef<HTMLInputElement>(null)
  const camera = useRef<HTMLInputElement>(null)
  const native = "flutter_inappwebview" in window && !new URLSearchParams(location.search).has("simulator")

  async function scan(camera: boolean) {
    const bridge = await waitForEvenAppBridge()
    const asset = camera ? await bridge.captureImageFromCamera() : await bridge.pickImageFromAlbum()
    if (!asset) return
    if (!asset.base64) throw new Error("Could not read the QR image.")
    const source = asset.base64.startsWith("data:image/") ? asset.base64 : `data:${asset.mimeType};base64,${asset.base64}`
    await redeem(await readSignInQr(source))
  }

  function readFile(event: ChangeEvent<HTMLInputElement>) {
    const image = event.currentTarget.files?.[0]
    event.currentTarget.value = ""
    if (!image) return
    void run(async () => {
      const url = URL.createObjectURL(image)
      try { await redeem(await readSignInQr(url)) } finally { URL.revokeObjectURL(url) }
    })
  }

  function openCamera() {
    if (native) void run(() => scan(true))
    else if (mobileBrowser) camera.current?.click()
    else file.current?.click()
  }

  return <div className={ui.stack}>
    <button className={ui.button} disabled={busy} onClick={openCamera}>
      {t("Scan sign-in QR code")}
    </button>
    {(native || mobileBrowser) && <button className={ui.button} disabled={busy}
      onClick={() => native ? void run(() => scan(false)) : file.current?.click()}>
      {t("Choose QR screenshot")}
    </button>}
    {mobileBrowser && <input ref={camera} hidden type="file" accept="image/*" capture="environment" onChange={readFile} />}
    <input ref={file} hidden type="file" accept="image/*" onChange={readFile} />
  </div>
}
