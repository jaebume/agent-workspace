// Nicknames are untrusted, including legacy values that predate profile validation.
// Keep plain text and emoji, without Discord markup, URLs, mentions or line breaks.
export function notificationName(value: unknown) {
  if (typeof value !== 'string') return ''
  const plain = value.normalize('NFKC')
    .replace(/\p{Default_Ignorable_Code_Point}/gu, '')
    .replace(/[^\p{L}\p{M}\p{N}\p{So}\p{Emoji_Modifier}-]+/gu, ' ')
  return Array.from(plain.trim()).slice(0, 100).join('').trimEnd()
}
