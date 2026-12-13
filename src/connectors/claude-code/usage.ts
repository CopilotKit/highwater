import { contentHash } from "../../raw-store.ts";
import { localParts } from "../../time.ts";
import type { ReportedUsageInput } from "../types.ts";
import type { Attrs, MetricsRequest, NumberPoint, OtlpMetric } from "./otlp.ts";

/**
 * Claude Code's usage metrics (code.claude.com/docs/en/monitoring-usage), as increments. Pure: no I/O.
 *
 *   claude_code.cost.usage   USD, by model
 *   claude_code.token.usage  tokens, by model and type (input, output, cacheRead, cacheCreation)
 *
 * Both are monotonic sums. Claude Code exports them with delta temporality by default
 * (OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE), so each point is the increment since its previous export. With
 * cumulative temporality each point is the running total since the series started. toDelta turns those into increments
 * as they arrive (the receiver, against each series' last point kept between pushes), so what the raw store holds is
 * increments only and usageOf just sums them, the same on every rederive. A series is its resource attributes, metric
 * and point attributes (session.id among them); a new start time or a smaller value starts it over, and a point no newer
 * than its last one adds nothing, so a resent cumulative export is never counted twice.
 */

export const COST_METRIC = "claude_code.cost.usage";
export const TOKEN_METRIC = "claude_code.token.usage";
const USAGE_METRICS: Record<string, "cost" | "tokens"> = { [COST_METRIC]: "cost", [TOKEN_METRIC]: "tokens" };

/** The last point seen of one cumulative series. Times are nanoseconds as decimal text. */
export interface SeriesState {
  startNs: string;
  timeNs: string;
  value: number;
}

export interface DeltaStats {
  /** Usage points read (cost and token metrics only). */
  points: number;
  delta: number;
  cumulative: number;
  /** Cumulative series seen for the first time, or started over (new start time, or a smaller value). */
  restarted: number;
  /** Cumulative points no newer than the last one seen: counted as nothing. */
  stale: number;
  /** Usage points neither delta nor cumulative (a gauge, or no temporality): not counted. */
  unsupported: number;
  /** Usage points with no user.email: counted under "". */
  noEmail: number;
}

const isUsage = (m: OtlpMetric) => m.name in USAGE_METRICS;
const seriesKey = (resource: Attrs, metric: string, p: NumberPoint) => contentHash({ r: resource, m: metric, p: p.attrs });
const byTime = (a: NumberPoint, b: NumberPoint) => (BigInt(a.timeNs) < BigInt(b.timeNs) ? -1 : BigInt(a.timeNs) > BigInt(b.timeNs) ? 1 : 0);

/** The keys of the cumulative usage series in a request: the state to load before toDelta. */
export function cumulativeKeys(req: MetricsRequest): string[] {
  const out = new Set<string>();
  for (const r of req.resources) for (const s of r.scopes) for (const m of s.metrics) if (isUsage(m) && m.kind === "sum" && m.temporality === "cumulative") for (const p of m.points) out.add(seriesKey(r.attrs, m.name, p));
  return [...out];
}

/**
 * The request with every cumulative usage point turned into its increment (`value`; the running total kept as
 * `cumulative`) and its metric marked delta. `prior`: the stored state of its series (cumulativeKeys); the new state of
 * the series it moved is returned to store. Other metrics are left as they are.
 */
export function toDelta(req: MetricsRequest, prior: Map<string, SeriesState>): { request: MetricsRequest; state: Map<string, SeriesState>; stats: DeltaStats } {
  const stats: DeltaStats = { points: 0, delta: 0, cumulative: 0, restarted: 0, stale: 0, unsupported: 0, noEmail: 0 };
  const state = new Map<string, SeriesState>();
  const resources = req.resources.map((r) => ({
    ...r,
    scopes: r.scopes.map((s) => ({
      ...s,
      metrics: s.metrics.map((m): OtlpMetric => {
        if (!isUsage(m)) return m;
        stats.points += m.points.length;
        stats.noEmail += m.points.filter((p) => (p.attrs["user.email"] ?? r.attrs["user.email"]) == null).length;
        if (m.kind !== "sum" || m.temporality === "unspecified") {
          stats.unsupported += m.points.length;
          return m;
        }
        if (m.temporality === "delta") {
          stats.delta += m.points.length;
          return m;
        }
        stats.cumulative += m.points.length;
        // Oldest first, so two points of one series in one request are taken in order.
        const points = [...m.points].sort(byTime).map((p): NumberPoint => {
          const key = seriesKey(r.attrs, m.name, p);
          const last = state.get(key) ?? prior.get(key);
          const next = { startNs: p.startNs, timeNs: p.timeNs, value: p.value };
          if (last && last.startNs === p.startNs && BigInt(p.timeNs) <= BigInt(last.timeNs)) {
            stats.stale++;
            return { ...p, value: 0, cumulative: p.value };
          }
          state.set(key, next);
          if (!last || last.startNs !== p.startNs || p.value < last.value) {
            stats.restarted++;
            return { ...p, value: p.value, cumulative: p.value };
          }
          return { ...p, value: p.value - last.value, cumulative: p.value };
        });
        return { ...m, temporality: "delta", points };
      }),
    })),
  }));
  return { request: { resources }, state, stats };
}

const attr = (p: NumberPoint, resource: Attrs, key: string): string => {
  const v = p.attrs[key] ?? resource[key];
  return v == null ? "" : String(v);
};

/**
 * The usage in requests whose usage points are increments (toDelta), summed per local day (org time zone), person
 * (user.email, lowercased), model, metric and token type. `now` dates a point sent without a time.
 */
export function usageOf(requests: MetricsRequest[], timeZone: string, now: Date): ReportedUsageInput[] {
  const sums = new Map<string, ReportedUsageInput>();
  for (const req of requests)
    for (const r of req.resources)
      for (const s of r.scopes)
        for (const m of s.metrics) {
          const metric = USAGE_METRICS[m.name];
          if (!metric || m.kind !== "sum" || m.temporality !== "delta") continue;
          for (const p of m.points) {
            if (p.value === 0) continue;
            const ms = Number(BigInt(p.timeNs) / 1_000_000n);
            const u: ReportedUsageInput = {
              date: localParts(ms > 0 ? new Date(ms) : now, timeZone).date,
              person: attr(p, r.attrs, "user.email").trim().toLowerCase(),
              model: attr(p, r.attrs, "model") || "unknown",
              metric,
              type: metric === "tokens" ? attr(p, r.attrs, "type") || "unknown" : "",
              value: p.value,
            };
            const k = `${u.date}\u0000${u.person}\u0000${u.model}\u0000${u.metric}\u0000${u.type}`;
            const had = sums.get(k);
            if (had) had.value += u.value;
            else sums.set(k, u);
          }
        }
  return [...sums.values()];
}
