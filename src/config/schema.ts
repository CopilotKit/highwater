/**
 * A small strict schema for the config file. Every check records an issue with its path and keeps
 * going, so `config check` reports every mistake at once. Unknown keys are errors (they are usually typos).
 */
export interface Issue {
  path: string;
  message: string;
}

export type Schema<T> = (value: unknown, path: string, issues: Issue[]) => T;

const at = (path: string, key: string | number) => (typeof key === "number" ? `${path}[${key}]` : path ? `${path}.${key}` : key);

function describeValue(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "a list";
  return typeof v === "object" ? "a map" : JSON.stringify(v);
}

export function string(opts: { default?: string; enum?: readonly string[]; pattern?: RegExp; hint?: string } = {}): Schema<string> {
  return (v, path, issues) => {
    if (v == null) {
      if (opts.default !== undefined) return opts.default;
      issues.push({ path, message: "is required" });
      return "";
    }
    // The yaml package (YAML 1.2 core schema) keeps 2026-10-01 and 07:05 as strings; a bare number becomes its text.
    const s = typeof v === "number" ? String(v) : v;
    if (typeof s !== "string" || s.length === 0) {
      issues.push({ path, message: `must be a non-empty string, got ${describeValue(v)}` });
      return "";
    }
    if (opts.enum && !opts.enum.includes(s)) issues.push({ path, message: `must be one of ${opts.enum.join(", ")}; got "${s}"` });
    if (opts.pattern && !opts.pattern.test(s)) issues.push({ path, message: `must look like ${opts.hint ?? opts.pattern.source}; got "${s}"` });
    return s;
  };
}

export function number(opts: { default?: number; min?: number; max?: number } = {}): Schema<number> {
  return (v, path, issues) => {
    if (v == null) {
      if (opts.default !== undefined) return opts.default;
      issues.push({ path, message: "is required" });
      return 0;
    }
    const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
    if (typeof n !== "number" || !Number.isFinite(n)) {
      issues.push({ path, message: `must be a number, got ${describeValue(v)}` });
      return 0;
    }
    if (opts.min != null && n < opts.min) issues.push({ path, message: `must be >= ${opts.min}` });
    if (opts.max != null && n > opts.max) issues.push({ path, message: `must be <= ${opts.max}` });
    return n;
  };
}

export function boolean(def: boolean): Schema<boolean> {
  return (v, path, issues) => {
    if (v == null) return def;
    if (typeof v !== "boolean") {
      issues.push({ path, message: `must be true or false, got ${describeValue(v)}` });
      return def;
    }
    return v;
  };
}

export function optional<T>(inner: Schema<T>): Schema<T | null> {
  return (v, path, issues) => (v == null ? null : inner(v, path, issues));
}

export function list<T>(item: Schema<T>, opts: { default?: T[] } = {}): Schema<T[]> {
  return (v, path, issues) => {
    if (v == null) return opts.default ? [...opts.default] : [];
    if (!Array.isArray(v)) {
      issues.push({ path, message: `must be a list, got ${describeValue(v)}` });
      return [];
    }
    return v.map((x, i) => item(x, at(path, i), issues));
  };
}

/** A map with free keys (ids) and one schema for every value. */
export function record<T>(value: Schema<T>, opts: { keyPattern?: RegExp } = {}): Schema<Record<string, T>> {
  return (v, path, issues) => {
    if (v == null) return {};
    if (typeof v !== "object" || Array.isArray(v)) {
      issues.push({ path, message: `must be a map, got ${describeValue(v)}` });
      return {};
    }
    const out: Record<string, T> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (opts.keyPattern && !opts.keyPattern.test(k)) issues.push({ path: at(path, k), message: `id must match ${opts.keyPattern.source}` });
      out[k] = value(x, at(path, k), issues);
    }
    return out;
  };
}

type Shape = Record<string, Schema<unknown>>;
type Out<S extends Shape> = { [K in keyof S]: S[K] extends Schema<infer T> ? T : never };

/** A map with fixed keys. Unknown keys are errors. A missing map is read as an empty one, so defaults apply. */
export function object<S extends Shape>(shape: S): Schema<Out<S>> & { shape: S } {
  const fn = ((v: unknown, path: string, issues: Issue[]) => {
    let src: Record<string, unknown> = {};
    if (v != null) {
      if (typeof v !== "object" || Array.isArray(v)) issues.push({ path, message: `must be a map, got ${describeValue(v)}` });
      else src = v as Record<string, unknown>;
    }
    for (const k of Object.keys(src)) {
      if (!(k in shape)) issues.push({ path: at(path, k), message: `unknown key (allowed: ${Object.keys(shape).join(", ")})` });
    }
    const out: Record<string, unknown> = {};
    for (const [k, s] of Object.entries(shape)) out[k] = s(src[k], at(path, k), issues);
    return out as Out<S>;
  }) as Schema<Out<S>> & { shape: S };
  fn.shape = shape;
  return fn;
}

export const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** A day, or an ISO 8601 time with a zone (2026-12-01T00:00:00Z). */
export const DATE_TIME = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?$/;
export const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
export const ID = /^[a-z0-9][a-z0-9_-]*$/;
export const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;

/** Name of an environment variable (never its value). */
export const envName = (def?: string) => string({ default: def, pattern: ENV_NAME, hint: "an env var name such as MY_TOKEN" });

export class ConfigError extends Error {
  readonly issues: Issue[];
  constructor(issues: Issue[]) {
    super(`config is invalid:\n${issues.map((i) => `  ${i.path || "(root)"}: ${i.message}`).join("\n")}`);
    this.issues = issues;
  }
}

/** A string from a fixed list, typed as that list. */
export function oneOf<T extends string>(values: readonly T[], def?: T): Schema<T> {
  const inner = string({ enum: values, default: def });
  return (v, path, issues) => inner(v, path, issues) as T;
}

/** A real calendar day (YYYY-MM-DD), or with `time: true` also an ISO time with a zone. 2026-02-30 is rejected. */
export function isoDate(opts: { time?: boolean } = {}): Schema<string> {
  const hint = opts.time ? "YYYY-MM-DD or an ISO time such as 2026-12-01T00:00:00Z" : "YYYY-MM-DD";
  const inner = string({ pattern: opts.time ? DATE_TIME : DATE, hint });
  return (v, path, issues) => {
    const before = issues.length;
    const s = inner(v, path, issues);
    if (issues.length > before) return s;
    const [y, m, d] = s.slice(0, 10).split("-").map(Number);
    const day = new Date(Date.UTC(y, m - 1, d));
    if (day.getUTCFullYear() !== y || day.getUTCMonth() !== m - 1 || day.getUTCDate() !== d || Number.isNaN(Date.parse(s))) {
      issues.push({ path, message: `is not a real date: "${s}"` });
    }
    return s;
  };
}

/** A case-insensitive regular expression. Compiled here, so a bad pattern fails `config check` instead of never matching. */
export function regex(): Schema<string> {
  const inner = string();
  return (v, path, issues) => {
    const s = inner(v, path, issues);
    try {
      new RegExp(s, "i");
    } catch (e) {
      issues.push({ path, message: `is not a valid regular expression: ${e instanceof Error ? e.message : "parse error"}` });
    }
    return s;
  };
}
