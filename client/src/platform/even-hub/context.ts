import type { NativeSelection } from "./native-list"
import { createContext, useContext } from "react"
import type { GlassesInput, openGlassesPage } from "./glasses-page"

export type Glasses = Pick<Awaited<ReturnType<typeof openGlassesPage>>, "microphone" | "updateText"> & {
  startedAt: string
  listen: (handlers: { selectRow?: (row: NativeSelection) => void; audio?: (pcm: Uint8Array) => void; input: (input: GlassesInput) => void }) => () => void
}

export const GlassesContext = createContext<Glasses | undefined>(undefined)
export const useGlasses = () => useContext(GlassesContext)
