import { ReceiveError } from "../types.ts";

/**
 * OTLP metrics requests (ExportMetricsServiceRequest, opentelemetry-proto v1) in either OTLP/HTTP encoding, read into one
 * shape: http/json (the proto3 JSON mapping, lowerCamelCase keys, 64-bit integers as strings) and http/protobuf (the
 * binary wire format, read here field by field; no generated code). Pure: no I/O. Only sum and gauge number points are
 * kept; histogram and summary metrics are named with no points (Claude Code sends none).
 */

/** Attribute values as stored: arrays and key-value lists become their JSON text, bytes become base64. */
export type AttrValue = string | number | boolean | null;
export type Attrs = Record<string, AttrValue>;

export type Temporality = "delta" | "cumulative" | "unspecified";

export interface NumberPoint {
  attrs: Attrs;
  /** Nanoseconds since the epoch, as decimal text (64-bit). "0" when the sender left it unset. */
  startNs: string;
  timeNs: string;
  value: number;
  /** A cumulative point turned into its increment (usage.ts toDelta): the running total it was sent as. */
  cumulative?: number;
}

export interface OtlpMetric {
  name: string;
  unit: string;
  kind: "sum" | "gauge" | "other";
  temporality: Temporality;
  monotonic: boolean;
  points: NumberPoint[];
}

export interface OtlpScope {
  name: string;
  version: string;
  metrics: OtlpMetric[];
}

export interface OtlpResource {
  attrs: Attrs;
  scopes: OtlpScope[];
}

export interface MetricsRequest {
  resources: OtlpResource[];
}

/** A body that is not an OTLP metrics request: the message says where, never what the body held. */
export class OtlpDecodeError extends ReceiveError {}

const TEMPORALITY: Record<number, Temporality> = { 0: "unspecified", 1: "delta", 2: "cumulative" };

// ---- http/json ----

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
/** A 64-bit integer the JSON mapping may send as a string or a number. */
const int64 = (v: unknown): string => (typeof v === "string" && /^\d+$/.test(v) ? v : typeof v === "number" && Number.isFinite(v) ? String(Math.trunc(v)) : "0");

function jsonAnyValue(v: unknown): AttrValue {
  const a = obj(v);
  if ("stringValue" in a) return str(a.stringValue);
  if ("boolValue" in a) return a.boolValue === true;
  if ("intValue" in a) return Number(a.intValue);
  if ("doubleValue" in a) return Number(a.doubleValue);
  if ("bytesValue" in a) return str(a.bytesValue);
  if ("arrayValue" in a) return JSON.stringify(arr(obj(a.arrayValue).values).map(jsonAnyValue));
  if ("kvlistValue" in a) return JSON.stringify(jsonAttrs(obj(a.kvlistValue).values));
  return null;
}

function jsonAttrs(v: unknown): Attrs {
  const out: Attrs = {};
  for (const kv of arr(v)) {
    const k = obj(kv);
    if (typeof k.key === "string") out[k.key] = jsonAnyValue(k.value);
  }
  return out;
}

function jsonPoint(v: unknown): NumberPoint {
  const p = obj(v);
  const value = "asDouble" in p ? Number(p.asDouble) : "asInt" in p ? Number(p.asInt) : 0;
  return { attrs: jsonAttrs(p.attributes), startNs: int64(p.startTimeUnixNano), timeNs: int64(p.timeUnixNano), value: Number.isFinite(value) ? value : 0 };
}

function jsonMetric(v: unknown): OtlpMetric {
  const m = obj(v);
  const base = { name: str(m.name), unit: str(m.unit) };
  if (m.sum) {
    const s = obj(m.sum);
    const t = typeof s.aggregationTemporality === "number" ? s.aggregationTemporality : s.aggregationTemporality === "AGGREGATION_TEMPORALITY_DELTA" ? 1 : s.aggregationTemporality === "AGGREGATION_TEMPORALITY_CUMULATIVE" ? 2 : 0;
    return { ...base, kind: "sum", temporality: TEMPORALITY[t] ?? "unspecified", monotonic: s.isMonotonic === true, points: arr(s.dataPoints).map(jsonPoint) };
  }
  if (m.gauge) return { ...base, kind: "gauge", temporality: "unspecified", monotonic: false, points: arr(obj(m.gauge).dataPoints).map(jsonPoint) };
  return { ...base, kind: "other", temporality: "unspecified", monotonic: false, points: [] };
}

/** An http/json body, already parsed. Throws OtlpDecodeError when it is not an object with resourceMetrics. */
export function decodeJson(body: unknown): MetricsRequest {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new OtlpDecodeError("json: not an object");
  const rm = (body as Json).resourceMetrics;
  if (rm != null && !Array.isArray(rm)) throw new OtlpDecodeError("json: resourceMetrics is not a list");
  return {
    resources: arr(rm).map((r) => {
      const o = obj(r);
      return {
        attrs: jsonAttrs(obj(o.resource).attributes),
        scopes: arr(o.scopeMetrics).map((s) => {
          const sc = obj(s);
          const scope = obj(sc.scope);
          return { name: str(scope.name), version: str(scope.version), metrics: arr(sc.metrics).map(jsonMetric) };
        }),
      };
    }),
  };
}

// ---- http/protobuf ----

/** One field of a protobuf message: its number, and its value (varint and fixed as raw bytes or bigint). */
type Field = { no: number; wire: 0; v: bigint } | { no: number; wire: 1 | 5; b: Uint8Array } | { no: number; wire: 2; b: Uint8Array };

/** The fields of one message, in order. Throws OtlpDecodeError on a truncated or malformed buffer. */
function fields(buf: Uint8Array, where: string): Field[] {
  const out: Field[] = [];
  let i = 0;
  const varint = (): bigint => {
    let r = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      if (i >= buf.length) throw new OtlpDecodeError(`protobuf: truncated varint in ${where}`);
      const b = buf[i++];
      r |= BigInt(b & 0x7f) << shift;
      if (!(b & 0x80)) return r;
    }
    throw new OtlpDecodeError(`protobuf: varint too long in ${where}`);
  };
  const take = (n: number): Uint8Array => {
    if (n < 0 || i + n > buf.length) throw new OtlpDecodeError(`protobuf: truncated field in ${where}`);
    const b = buf.subarray(i, i + n);
    i += n;
    return b;
  };
  while (i < buf.length) {
    const tag = varint();
    const no = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (no === 0) throw new OtlpDecodeError(`protobuf: field 0 in ${where}`);
    if (wire === 0) out.push({ no, wire, v: varint() });
    else if (wire === 1) out.push({ no, wire, b: take(8) });
    else if (wire === 5) out.push({ no, wire, b: take(4) });
    else if (wire === 2) out.push({ no, wire, b: take(Number(varint())) });
    else throw new OtlpDecodeError(`protobuf: unsupported wire type ${wire} in ${where}`);
  }
  return out;
}

const utf8 = new TextDecoder("utf-8");
const bytesOf = (f: Field): Uint8Array => (f.wire === 2 ? f.b : new Uint8Array());
const text = (f: Field): string => utf8.decode(bytesOf(f));
const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);
const fixed64 = (f: Field): bigint => (f.wire === 1 ? view(f.b).getBigUint64(0, true) : 0n);
const double = (f: Field): number => (f.wire === 1 ? view(f.b).getFloat64(0, true) : 0);
const varintOf = (f: Field): bigint => (f.wire === 0 ? f.v : 0n);
/** An int64 varint (two's complement in 64 bits). */
const int64Of = (f: Field): number => Number(BigInt.asIntN(64, varintOf(f)));
const each = (msg: Uint8Array, where: string, no: number) => fields(msg, where).filter((f) => f.no === no);

function pbAnyValue(b: Uint8Array): AttrValue {
  for (const f of fields(b, "AnyValue")) {
    if (f.no === 1) return text(f);
    if (f.no === 2) return varintOf(f) !== 0n;
    if (f.no === 3) return int64Of(f);
    if (f.no === 4) return double(f);
    if (f.no === 5) return JSON.stringify(each(bytesOf(f), "ArrayValue", 1).map((x) => pbAnyValue(bytesOf(x))));
    if (f.no === 6) return JSON.stringify(pbAttrs(bytesOf(f), 1));
    if (f.no === 7) return Buffer.from(bytesOf(f)).toString("base64");
  }
  return null;
}

/** The KeyValue list at field `no` of a message. */
function pbAttrs(msg: Uint8Array, no: number): Attrs {
  const out: Attrs = {};
  for (const kv of each(msg, "attributes", no)) {
    let key: string | null = null;
    let value: AttrValue = null;
    for (const f of fields(bytesOf(kv), "KeyValue")) {
      if (f.no === 1) key = text(f);
      else if (f.no === 2) value = pbAnyValue(bytesOf(f));
    }
    if (key != null) out[key] = value;
  }
  return out;
}

function pbPoint(b: Uint8Array): NumberPoint {
  const p: NumberPoint = { attrs: pbAttrs(b, 7), startNs: "0", timeNs: "0", value: 0 };
  for (const f of fields(b, "NumberDataPoint")) {
    if (f.no === 2) p.startNs = fixed64(f).toString();
    else if (f.no === 3) p.timeNs = fixed64(f).toString();
    else if (f.no === 4) p.value = double(f);
    // as_int is sfixed64.
    else if (f.no === 6 && f.wire === 1) p.value = Number(view(f.b).getBigInt64(0, true));
  }
  if (!Number.isFinite(p.value)) p.value = 0;
  return p;
}

function pbMetric(b: Uint8Array): OtlpMetric {
  const m: OtlpMetric = { name: "", unit: "", kind: "other", temporality: "unspecified", monotonic: false, points: [] };
  for (const f of fields(b, "Metric")) {
    if (f.no === 1) m.name = text(f);
    else if (f.no === 3) m.unit = text(f);
    else if (f.no === 5) {
      m.kind = "gauge";
      m.points = each(bytesOf(f), "Gauge", 1).map((p) => pbPoint(bytesOf(p)));
    } else if (f.no === 7) {
      m.kind = "sum";
      for (const s of fields(bytesOf(f), "Sum")) {
        if (s.no === 1) m.points.push(pbPoint(bytesOf(s)));
        else if (s.no === 2) m.temporality = TEMPORALITY[Number(varintOf(s))] ?? "unspecified";
        else if (s.no === 3) m.monotonic = varintOf(s) !== 0n;
      }
    }
  }
  return m;
}

/** An http/protobuf body. Throws OtlpDecodeError when it is not a well-formed message. */
export function decodeProtobuf(body: Uint8Array): MetricsRequest {
  return {
    resources: each(body, "ExportMetricsServiceRequest", 1).map((rmF) => {
      const rm = bytesOf(rmF);
      const resource = each(rm, "ResourceMetrics", 1)[0];
      return {
        attrs: resource ? pbAttrs(bytesOf(resource), 1) : {},
        scopes: each(rm, "ResourceMetrics", 2).map((smF) => {
          const sm = bytesOf(smF);
          const scope = each(sm, "ScopeMetrics", 1)[0];
          let name = "";
          let version = "";
          if (scope)
            for (const f of fields(bytesOf(scope), "InstrumentationScope")) {
              if (f.no === 1) name = text(f);
              else if (f.no === 2) version = text(f);
            }
          return { name, version, metrics: each(sm, "ScopeMetrics", 2).map((x) => pbMetric(bytesOf(x))) };
        }),
      };
    }),
  };
}

/** Counts for the log: resources, metrics, number points, and metrics with no points we read (histograms and the like). */
export function requestCounts(r: MetricsRequest): { resources: number; metrics: number; points: number; skipped: number } {
  let metrics = 0;
  let points = 0;
  let skipped = 0;
  for (const res of r.resources)
    for (const s of res.scopes)
      for (const m of s.metrics) {
        metrics++;
        points += m.points.length;
        if (m.kind === "other") skipped++;
      }
  return { resources: r.resources.length, metrics, points, skipped };
}
