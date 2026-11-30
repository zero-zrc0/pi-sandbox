export function formatPiSandboxError(message: unknown): string {
  const value = message instanceof Error ? message.message : String(message);
  const trimmed = value.trim();
  return trimmed || "Unknown error";
}
