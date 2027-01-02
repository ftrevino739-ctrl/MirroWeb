export function getPrintableText(event) {
  if (!event || event.isComposing || event.key === "Dead" || event.key === "Process") {
    return null;
  }
  if (typeof event.key !== "string" || event.key.length !== 1) return null;
  if (event.metaKey || event.ctrlKey || event.altKey) return null;
  return event.key;
}
