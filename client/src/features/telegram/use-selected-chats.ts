import { useApiResource } from "../account/use-api-resource"
import type { Chat } from "./ChatPicker"

export function useSelectedChats() {
  const status = useApiResource<{ status: string }>("/api/integrations/telegram")
  const chats = useApiResource<Chat[]>(status.value?.status === "connected" ? "/api/integrations/telegram/selected-chats" : undefined)
  return { value: status.value?.status === "connected" ? chats.value : undefined, error: status.error || chats.error,
    reload: status.error ? status.reload : chats.reload }
}

export function chatLabel(chat: Chat) {
  return chat.username ? `${chat.title} (@${chat.username})` : chat.title
}
