export const chatEmoji = ['👍', '❤️', '😂', '🎉', '👀', '✅'] as const
export type ChatEmoji = (typeof chatEmoji)[number]
export type Reaction = { emoji: ChatEmoji; count: number; mine: boolean }
export type ReplySource = { id: string; senderName: string; body: string; deleted: boolean }

export function isChatImage(mime: string) {
  return mime === 'image/png' || mime === 'image/jpeg'
}
