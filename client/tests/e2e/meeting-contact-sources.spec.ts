import { expect, test } from "@playwright/test"
import { mockWorkspace } from "./workspace-mock"

test("contact correspondence follows the participant and explicit group choices survive reopening", async ({page}) => {
  const person = {id:"ada",name:"Ada",notes:"",emails:["ada@example.test"],telegram_chat_id:"42"}
  const meeting = {id:"review", title:"Delivery",instructions:"",type:"negotiation",status:"draft",
    goals:[{text:"Confirm delivery"}],person_ids:[person.id],scheduled_at:null}
  let selected: string[] = []
  await mockWorkspace(page,(path,route) => {
    if (path === "/api/people") return route.fulfill({json:[person]})
    if (path === "/api/people/ada") return route.fulfill({json:{...person,recent_reports:[],open_commitments:[]}})
    if (path === "/api/meetings") return route.fulfill({json:[meeting]})
    if (path === "/api/meetings/review") return route.fulfill({json:meeting})
    if (path === "/api/integrations/telegram") return route.fulfill({json:{status:"connected"}})
    if (path.endsWith("/selected-chats")) return route.fulfill({json:[{id:"42",title:"Ada",username:"ada"},{id:"-87",title:"Project team"}]})
    if (path.endsWith("/telegram-chats")) {
      if (route.request().method() === "PUT") selected = route.request().postDataJSON().chat_ids
      return route.fulfill({json:selected})
    }
  })
  await page.goto("/#/people/ada")
  await page.getByRole("button",{name:"Edit contact"}).click()
  await expect(page.getByLabel("Email addresses")).toHaveValue("ada@example.test")
  await expect(page.getByLabel("Telegram direct chat")).toHaveValue("42")
  await expect(page.getByLabel("Telegram direct chat").getByText("Project team")).toHaveCount(0)
  await page.goto("/#/meetings/review/edit")
  await expect(page.getByText(/Ada · ada@example.test, Ada/)).toBeVisible()
  await page.getByRole("checkbox",{name:"Project team"}).check()
  await page.getByRole("button",{name:"Save draft"}).click()
  await expect(page).toHaveURL(/review$/)
  await page.goto("/#/meetings/review/edit")
  await expect(page.getByRole("checkbox",{name:"Project team"})).toBeChecked()
})
