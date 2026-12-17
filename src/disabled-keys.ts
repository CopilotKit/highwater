import type { StateStore, Watch } from "./types.ts";

/**
 * Give each disabled key watch a disabled time, so the disabled-key rule (levels.ts) counts only spend after it.
 * The provider's own time (a monitor sets `disabledAt`, e.g. an expiry) wins. Else the time highwater first saw the key
 * disabled, kept in the state store across runs: the first sighting stores now (and the usage counter, if the watch has
 * one), and later runs read it back. A key seen enabled again loses its stored time, so a later disable starts afresh.
 * On a read-only store (dry run, digest) nothing persists: each run is a first sighting, which never alerts.
 */
export async function withDisabledSince(watches: Watch[], state: StateStore, now: Date): Promise<Watch[]> {
  const out: Watch[] = [];
  for (const w of watches) {
    if (w.kind !== "key") {
      out.push(w);
      continue;
    }
    const stored = await state.getDisabledSince(w.id);
    if (!w.disabled) {
      if (stored) await state.putDisabledSince(w.id, null);
      out.push(w);
      continue;
    }
    if (w.disabledAt) {
      out.push(w);
      continue;
    }
    const storedAt = stored ? Date.parse(stored.at) : NaN;
    const since = stored && Number.isFinite(storedAt) ? stored : { at: now.toISOString(), usageUsd: w.usageUsd ?? null };
    if (since !== stored) await state.putDisabledSince(w.id, since);
    out.push({
      ...w,
      disabledAt: new Date(since.at),
      disabledAtFrom: "first_seen",
      ...(since.usageUsd != null ? { usageAtDisabledUsd: since.usageUsd } : {}),
    });
  }
  return out;
}
