import { createHash } from "node:crypto";
import { envName, number, object, optional, string } from "../../config/schema.ts";
import { localParts } from "../../time.ts";
import { payloads } from "../raw.ts";
import { emptyOutput, type CollectOutput, type Connector, type DeriveContext, type PushState, type RawRecord, type ReceiveContext } from "../types.ts";
import { decodeJson, decodeProtobuf, OtlpDecodeError, requestCounts, type MetricsRequest } from "./otlp.ts";
import { cumulativeKeys, toDelta, usageOf, type DeltaStats, type SeriesState } from "./usage.ts";
import { historyCap } from "../history.ts";

/**
 * Claude Code usage, pushed by Claude Code itself over OpenTelemetry (OTLP/HTTP metrics, http/json or http/protobuf) to
 * the web service: POST /otlp/v1/metrics with the ingest key. Metrics only: every other /otlp/ path (logs, traces, which
 * carry prompts, tool input and responses) is refused unread. Each push is one raw record (claude-code.otlp_metrics,
 * keyed by the hash of the decoded request, so a resend is stored once); cumulative points are turned into increments on
 * arrival (usage.ts toDelta), and derive sums the increments per day, person and model as reported usage: what Claude
 * Code says it used, never money counted in any total (it is billed as the claude.ai Team plan's extra usage).
 */

export const CLAUDE_CODE_TYPE = "claude-code";
export const KINDS = { metrics: "claude-code.otlp_metrics" } as const;

export interface ClaudeCodeOptions {
  /** Largest request body, before and after gzip. */
  max_body_bytes: number;
  /** Pushes accepted per minute across every sender; more are answered 429. */
  requests_per_minute: number;
  /**
   * Where the billed claude.ai Team extra usage lands (a service and its line item): the Claude Team page shows the part
   * Claude Code does not account for (chat, Cowork) as billed minus Claude Code's reported cost.
   */
  billed: { service: string; item: string } | null;
  auth: { key_env: string; database_url_env: string };
}

/** What a stored push holds: the request, its cumulative points already turned into increments. */
interface StoredPush {
  encoding: "json" | "protobuf";
  bytes: number;
  request: MetricsRequest;
  delta?: DeltaStats;
}

const CONTENT_TYPES: Record<string, "json" | "protobuf"> = { "application/json": "json", "application/x-protobuf": "protobuf" };

function decode(body: Uint8Array, contentType: string, ctx: ReceiveContext<ClaudeCodeOptions>): RawRecord {
  const encoding = CONTENT_TYPES[contentType];
  if (!encoding) throw new OtlpDecodeError(`content type ${contentType} is not OTLP metrics`);
  let request: MetricsRequest;
  if (encoding === "protobuf") request = decodeProtobuf(body);
  else {
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(body).toString("utf8"));
    } catch {
      throw new OtlpDecodeError("json: not valid JSON");
    }
    request = decodeJson(parsed);
  }
  // The key is the decoded request's hash: the same export sent twice (a retry), in either encoding, is one push.
  const key = createHash("sha256").update(JSON.stringify(request)).digest("hex");
  const payload: StoredPush = { encoding, bytes: body.length, request };
  return { kind: KINDS.metrics, key, day: localParts(ctx.now, ctx.timeZone).date, payload };
}

async function prepare(record: RawRecord, state: PushState): Promise<RawRecord> {
  const p = record.payload as StoredPush;
  const prior = (await state.load(cumulativeKeys(p.request))) as Map<string, SeriesState>;
  const d = toDelta(p.request, prior);
  await state.save(d.state);
  return { ...record, payload: { ...p, request: d.request, delta: d.stats } satisfies StoredPush };
}

/** Reported usage from stored pushes: sums of increments, pure (a rederive gives the same). */
function derive(records: RawRecord[], ctx: DeriveContext<ClaudeCodeOptions>): CollectOutput {
  const t0 = Date.now();
  const pushes = payloads<StoredPush>(records, KINDS.metrics);
  const out = emptyOutput();
  out.reported = usageOf(
    pushes.map((p) => p.request),
    ctx.timeZone ?? "UTC",
    ctx.now,
  );
  ctx.log({ event: "claude_code_derived", connector: ctx.id, pushes: pushes.length, rows: out.reported.length, people: new Set(out.reported.map((u) => u.person)).size, models: [...new Set(out.reported.map((u) => u.model))], ms: Date.now() - t0 });
  return out;
}

export const claudeCode: Connector<ClaudeCodeOptions> = {
  describe: {
    type: CLAUDE_CODE_TYPE,
    vendor: "anthropic",
    name: "Claude Code (OpenTelemetry)",
    defaultCategory: "ai-tooling",
    costType: "metered",
    kinds: [],
    credentials: [
      // Read by the web service only (it receives the pushes); the collector never needs them.
      { option: "key_env", what: "ingest key Claude Code presents (Authorization: Bearer)", scope: "push OTLP metrics only", readOnly: false, required: false },
      { option: "database_url_env", what: "database login for the pushes", scope: "read and write this connector's raw records, reported usage and push state only (docs/deploy.md: grants and row-level security)", readOnly: false, required: false },
    ],
    onePerType: true,
    everyHours: 1,
    settleDays: 0,
    rereadDays: 0,
    // https://code.claude.com/docs/en/monitoring-usage : a push source (OTLP); nothing is read back from a vendor.
    history: historyCap("push source: Claude Code sends its usage; there is no history to read", 0),
  },
  options: object({
    max_body_bytes: number({ default: 1_048_576, min: 1024, max: 16_777_216 }),
    requests_per_minute: number({ default: 600, min: 1 }),
    billed: optional(object({ service: string(), item: string() })),
    auth: object({ key_env: envName("HIGHWATER_OTLP_KEY"), database_url_env: envName("OTLP_DATABASE_URL") }),
  }),
  serviceRefs: (o) => (o.billed ? [{ path: "billed.service", id: o.billed.service }] : []),
  derive,
  receive: {
    path: "/otlp/v1/metrics",
    prefix: "/otlp/",
    contentTypes: Object.keys(CONTENT_TYPES),
    keyOption: "key_env",
    databaseOption: "database_url_env",
    limits: (o) => ({ maxBodyBytes: o.max_body_bytes, requestsPerMinute: o.requests_per_minute }),
    decode,
    prepare,
    okBody: (contentType) => (CONTENT_TYPES[contentType] === "json" ? "{}" : ""),
    describeRecord: (r) => {
      const p = r.payload as StoredPush;
      return { encoding: p.encoding, ...requestCounts(p.request), ...(p.delta ? { usage: p.delta } : {}) };
    },
  },
};
