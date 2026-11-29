import {
  CreateStartUpPageContainer, ListContainerProperty, ListItemContainerProperty,
  TextContainerProperty, TextContainerUpgrade, type EvenAppBridge,
} from "@evenrealities/even_hub_sdk"
import { fitLensLine, hintTextWidth, homeNoticeWidth } from "./layout.ts"

export interface NativeListModel {
  name: "meetings" | "integrations" | "telegram" | "gmail" | "actions" | "pause" | "confirm" | "mail-actions" | "reply-options" | "hint-history"
  preview?: string
  title: string
  rows: { id: string; label: string }[]
}

const listID = 10
export type NativeSelection = { list: NativeListModel["name"]; id: string }

export class NativeListRenderer {
  private key = ""
  private name?: NativeListModel["name"]
  private labels: string[] = []
  private ids: string[] = []
  private notice = ""
  private disabled = false

  private bridge: EvenAppBridge

  constructor(bridge: EvenAppBridge) { this.bridge = bridge }

  clear() {
    this.key = ""
    this.name = undefined
    this.ids = []
    this.labels = []
  }

  get active() { return this.key !== "" }

  selection(event: { containerID?: number; containerName?: string; currentSelectItemIndex?: number; currentSelectItemName?: string }) {
    if (!this.name || (event.containerID !== undefined && event.containerID !== listID) ||
      (event.containerName && event.containerName !== this.name)) return
    const name = event.currentSelectItemName
    const index = event.currentSelectItemIndex ?? (name ? this.labels.indexOf(name) : 0)
    if (name && (this.labels[index] !== name ||
      (event.currentSelectItemIndex === undefined && this.labels.lastIndexOf(name) !== index))) return
    const id = this.ids[index]
    if (id !== undefined) return { list: this.name, id }
  }

  async render(model: NativeListModel, notice: string, footer: string, force: boolean) {
    if (this.disabled) return false
    const key = JSON.stringify([model, footer])
    const badgeWidth = model.name === "meetings" ? homeNoticeWidth : 270
    const badge = fitLensLine(notice, badgeWidth, hintTextWidth)
    if (this.key === key && !force) {
      if (this.notice === badge) return true
      if (await this.bridge.textContainerUpgrade(new TextContainerUpgrade({
        containerID: 2, containerName: "arrival", content: badge,
      }))) {
        this.notice = badge
        return true
      }
    }
    this.clear()
    const labels = model.rows.map(row => fitLensLine(row.label, 500))
    const text = (id: number, name: string, x: number, y: number, width: number, height: number, content: string) =>
      new TextContainerProperty({ containerID: id, containerName: name, xPosition: x, yPosition: y,
        width, height, content, isEventCapture: 0 })
    const wide = ["confirm", "mail-actions", "reply-options", "hint-history"].includes(model.name)
    const headingWidth = wide ? 528 : 528 - badgeWidth - 8
    const header = [text(1, "heading", 24, 20, headingWidth, 30, fitLensLine(model.title, headingWidth, model.name === "meetings" ? hintTextWidth : undefined))]
    if (!wide) header.push(text(2, "arrival", 552 - badgeWidth, 20, badgeWidth, 30, badge))
    if (model.preview) header.push(text(4, "preview", 24, 53, 528, 30, fitLensLine(model.preview.replace(/\s+/g, " "), 520)))
    const top = model.preview ? 90 : 62
    const ok = await this.bridge.rebuildPageContainer(new CreateStartUpPageContainer({
      containerTotalNum: header.length + 2,
      textObject: [...header, text(3, "footer", 24, 230, 528, 55, footer)],
      listObject: [new ListContainerProperty({ containerID: listID, containerName: model.name,
        xPosition: 24, yPosition: top, width: 528, height: 224 - top, isEventCapture: 1,
        itemContainer: new ListItemContainerProperty({ itemCount: labels.length, itemName: labels,
          itemWidth: 508, isItemSelectBorderEn: 1 }) })],
    }))
    if (!ok) {
      this.disabled = true
      return false
    }
    this.name = model.name
    this.ids = model.rows.map(row => row.id)
    this.labels = labels
    this.key = key
    this.notice = badge
    return true
  }
}
