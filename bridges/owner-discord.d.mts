export function sendOwnerDiscord(options: {
  botToken: string
  recipient: string
  workspaceOrigin: string
  notification: { messageId: string; link: string; senderId?: string; senderName?: string }
  deadline: number
  signal: AbortSignal
  fetcher?: (url: string, init: RequestInit) => Promise<Response>
}): Promise<string>
