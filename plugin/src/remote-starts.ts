export const maxRemoteModelBytes = 512

export function validRemoteModel(value: unknown): value is string {
  if (typeof value !== "string" || Buffer.byteLength(value) > maxRemoteModelBytes ||
      /[\p{White_Space}\p{Cc}]/u.test(value)) return false
  const [name = "", variant, extra] = value.split("#")
  if (extra !== undefined || variant === "" || variant?.includes("/")) return false
  const [providerID, ...model] = name.split("/")
  return !!providerID && model.length > 0 && model.every(Boolean)
}
/** The sender might be on a different OS; the destination checks its own paths again. */
export function validRemoteDirectory(value: unknown): value is string {
  return typeof value === "string" && Buffer.byteLength(value) <= 4096 && !value.includes("\0") &&
    /^(?:\/|~\/|[A-Za-z]:[/\\]|\\\\)/.test(value)
}
