/**
 * How an API key is named as a line item: its name and the last 4 characters of the vendor's redacted hint,
 * e.g. "ci (…jkl0)". Never more of the secret than the vendor already shows. Shared by the API-key connectors.
 * A hint with an ellipsis ("sk-or-v1-abc...123") shows only its tail after it, which may be 3 characters.
 */
export function last4(hint: string | null | undefined): string | null {
  const h = hint?.trim().replace(/\*+$/, "");
  if (!h) return null;
  const tail = h.split(/\.\.\.|…/);
  if (tail.length > 1) {
    const t = tail[tail.length - 1].slice(-4);
    return t.length >= 3 ? t : null;
  }
  return h.length >= 4 ? h.slice(-4) : null;
}

export function keyLabel(name: string | null | undefined, hint: string | null | undefined, id: string): string {
  const h = last4(hint);
  const n = name?.trim() || id;
  return h ? `${n} (…${h})` : n;
}
