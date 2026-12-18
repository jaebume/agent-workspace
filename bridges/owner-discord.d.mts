export function sendOwnerDiscord(options: {
  botToken: string
  recipient: string
  workspaceOrigin: string
  notification: { messageId: string; link: string; senderId?: string; senderName?: string }
  deadline: number
  signal: AbortSignal
  fetcher?: (url: string, init: RequestInit) => Promise<Response>
}, beforeSend?: () => Promise<void>): Promise<string>

export function processOwnerPending(
  path: string, pending: { messageId: string; deliveryId: string; phase?: string; receipt?: string },
  request: (suffix: string, method: string, input: object) => Promise<unknown>,
  send: (notice: unknown, deadline: number, beforeSend: () => Promise<void>) => Promise<string>
): Promise<void>
