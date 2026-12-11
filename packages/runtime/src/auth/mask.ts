/**
 * Returns a redacted preview of a secret safe for status UIs and logs.
 * Never returns the full secret value.
 */
export function maskSecret(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) return '';
  if (trimmed.length <= 8) return '••••';
  if (trimmed.length <= 14) {
    return `${trimmed.slice(0, 2)}••••${trimmed.slice(-2)}`;
  }
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
}
