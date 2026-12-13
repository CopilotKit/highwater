/**
 * SYNTHETIC OTLP metrics requests for the tests, written the way an OpenTelemetry SDK sends them: http/json (proto3 JSON
 * mapping) and http/protobuf (wire format, encoded here by hand), plus a builder for Claude Code's two usage metrics.
 */
import type { AttrValue, Attrs, MetricsRequest, NumberPoint, OtlpMetric } from "../src/connectors/claude-code/otlp.ts";

// ---- protobuf ----

const enc = new TextEncoder();
const cat = (parts: Uint8Array[]): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) {
    out.set(p, i);
    i += p.length;
  }
  return out;
};
function varint(v: bigint): Uint8Array {
  const out: number[] = [];
  let x = BigInt.asUintN(64, v);
  do {
    let b = Number(x & 0x7fn);
    x >>= 7n;
    if (x) b |= 0x80;
    out.push(b);
  } while (x);
  return Uint8Array.from(out);
}
const tag = (no: number, wire: number) => varint(BigInt((no << 3) | wire));
const ld = (no: number, b: Uint8Array) => cat([tag(no, 2), varint(BigInt(b.length)), b]);
const str = (no: number, s: string) => ld(no, enc.encode(s));
const vint = (no: number, v: bigint) => cat([tag(no, 0), varint(v)]);
function fixed64(no: number, v: bigint, signed = false): Uint8Array {
  const b = new Uint8Array(8);
  const dv = new DataView(b.buffer);
  if (signed) dv.setBigInt64(0, v, true);
  else dv.setBigUint64(0, v, true);
  return cat([tag(no, 1), b]);
}
function dbl(no: number, x: number): Uint8Array {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setFloat64(0, x, true);
  return cat([tag(no, 1), b]);
}

function pbAny(v: AttrValue): Uint8Array {
  if (typeof v === "string") return str(1, v);
  if (typeof v === "boolean") return vint(2, v ? 1n : 0n);
  if (typeof v === "number") return Number.isInteger(v) ? vint(3, BigInt(v)) : dbl(4, v);
  return new Uint8Array();
}
const pbAttrs = (no: number, a: Attrs) => cat(Object.entries(a).map(([k, v]) => ld(no, cat([str(1, k), ld(2, pbAny(v))]))));
const TEMP = { unspecified: 0n, delta: 1n, cumulative: 2n } as const;

function pbPoint(p: NumberPoint, asInt: boolean): Uint8Array {
  return cat([pbAttrs(7, p.attrs), fixed64(2, BigInt(p.startNs)), fixed64(3, BigInt(p.timeNs)), asInt ? fixed64(6, BigInt(Math.round(p.value)), true) : dbl(4, p.value)]);
}
function pbMetric(m: OtlpMetric): Uint8Array {
  const asInt = m.unit === "tokens";
  const points = cat(m.points.map((p) => ld(1, pbPoint(p, asInt))));
  const data = m.kind === "sum" ? ld(7, cat([points, vint(2, TEMP[m.temporality]), vint(3, m.monotonic ? 1n : 0n)])) : m.kind === "gauge" ? ld(5, points) : new Uint8Array();
  return cat([str(1, m.name), str(2, "synthetic"), str(3, m.unit), data]);
}

/** The request as an http/protobuf body. */
export function toProtobuf(r: MetricsRequest): Uint8Array<ArrayBuffer> {
  return cat(
    r.resources.map((res) =>
      ld(1, cat([ld(1, pbAttrs(1, res.attrs)), ...res.scopes.map((s) => ld(2, cat([ld(1, cat([str(1, s.name), str(2, s.version)])), ...s.metrics.map((m) => ld(2, pbMetric(m)))])))])),
    ),
  );
}

// ---- json ----

function jsonAny(v: AttrValue): Record<string, unknown> {
  if (typeof v === "string") return { stringValue: v };
  if (typeof v === "boolean") return { boolValue: v };
  if (typeof v === "number") return Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v };
  return {};
}
const jsonAttrs = (a: Attrs) => Object.entries(a).map(([key, v]) => ({ key, value: jsonAny(v) }));

/** The request as an http/json body (int64 as strings, as the OpenTelemetry JS exporter sends them). */
export function toJson(r: MetricsRequest): string {
  return JSON.stringify({
    resourceMetrics: r.resources.map((res) => ({
      resource: { attributes: jsonAttrs(res.attrs) },
      scopeMetrics: res.scopes.map((s) => ({
        scope: { name: s.name, version: s.version },
        metrics: s.metrics.map((m) => {
          const asInt = m.unit === "tokens";
          const dataPoints = m.points.map((p) => ({ attributes: jsonAttrs(p.attrs), startTimeUnixNano: p.startNs, timeUnixNano: p.timeNs, ...(asInt ? { asInt: String(Math.round(p.value)) } : { asDouble: p.value }) }));
          const base = { name: m.name, description: "synthetic", unit: m.unit };
          return m.kind === "sum" ? { ...base, sum: { aggregationTemporality: Number(TEMP[m.temporality]), isMonotonic: m.monotonic, dataPoints } } : { ...base, gauge: { dataPoints } };
        }),
      })),
    })),
  });
}

// ---- Claude Code ----

/** Nanoseconds for an ISO time. */
export const ns = (iso: string) => (BigInt(Date.parse(iso)) * 1_000_000n).toString();

export interface UsagePoint {
  email?: string;
  session: string;
  model: string;
  /** USD so far (cumulative) or since the last export (delta). */
  cost: number;
  /** Tokens by type, the same way. */
  tokens: Record<string, number>;
}

/** One Claude Code export: claude_code.cost.usage and claude_code.token.usage for each point, at `at`, started at `start`. */
export function claudeCodeExport(o: { temporality: "delta" | "cumulative"; start: string; at: string; points: UsagePoint[] }): MetricsRequest {
  const base = (p: UsagePoint): Attrs => ({ ...(p.email ? { "user.email": p.email } : {}), "user.account_uuid": `acct-${p.session}`, "organization.id": "org-synthetic", "session.id": p.session, "terminal.type": "test", model: p.model });
  const pt = (attrs: Attrs, value: number): NumberPoint => ({ attrs, startNs: ns(o.start), timeNs: ns(o.at), value });
  const metric = (name: string, unit: string, points: NumberPoint[]): OtlpMetric => ({ name, unit, kind: "sum", temporality: o.temporality, monotonic: true, points });
  return {
    resources: [
      {
        attrs: { "service.name": "claude-code", "service.version": "2.1.400", "os.type": "darwin" },
        scopes: [
          {
            name: "com.anthropic.claude_code",
            version: "2.1.400",
            metrics: [
              metric("claude_code.session.count", "", o.points.map((p) => pt({ "session.id": p.session }, 1))),
              metric("claude_code.cost.usage", "USD", o.points.map((p) => pt(base(p), p.cost))),
              metric("claude_code.token.usage", "tokens", o.points.flatMap((p) => Object.entries(p.tokens).map(([type, n]) => pt({ ...base(p), type }, n)))),
            ],
          },
        ],
      },
    ],
  };
}
