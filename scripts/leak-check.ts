/**
 * Leak guard for the engine. Fails when a file looks like it holds an org's real identifiers or a secret.
 * Shapes only: Slack ids, 12-digit cloud account numbers, Notion ids, Brex expense ids, Gmail message ids, Plaid access
 * tokens, Mercury API tokens, token formats, real email domains.
 * An org can add its own literal deny-list from outside this folder (it must never live in here):
 *
 *   node scripts/leak-check.ts [--deny <file>] [--allow-path <regex>]... [--root <dir>]
 *
 * Deny file: one case-insensitive literal per line; "#" comments. Allowed exceptions per finding:
 * scripts/leak-allow.txt (exact strings that are known fakes).
 *
 * It scans every file under the root (default: this repository) except node_modules, dist, .git, package-lock.json and
 * images, git-ignored files included: a local .env and a real config/highwater.yaml are scanned too. Each finding
 * prints its file, line, shape and the first 4 characters of the match, never the whole value.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = join(dirname(fileURLToPath(import.meta.url)), "..");
// The tree to scan: this repository, or --root <dir>.
const ROOT = arg("--root").at(-1) ?? HERE;
const SKIP_DIRS = new Set(["node_modules", "dist", ".git"]);
const SKIP_FILES = new Set(["package-lock.json"]);
// Binary images: compressed bytes match the id shapes by chance, and they hold no text to leak.
const SKIP_EXT = /\.(png|jpe?g|gif|webp|ico)$/i;

// Token-shaped strings are split so this file does not match itself.
const SHAPES: { name: string; re: RegExp }[] = [
  { name: "Slack member or channel id", re: /\b[UCWGB](?=[A-Z0-9]*\d)[A-Z0-9]{8,11}\b/g },
  { name: "12-digit account number", re: /(?<![\d.])\d{12}(?![\d.])/g },
  { name: "Notion id", re: /\b[0-9a-f]{32}\b|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g },
  // A Brex expense id is "expense_" and 20 or more lowercase letters and digits; fixtures use short made-up ids.
  { name: "Brex expense id", re: /\bexpense_[a-z0-9]{20,}\b/g },
  // A Gmail message id is 16 lowercase hex digits, starting with 1, holding a letter; fixtures use ids like "mail-msg-0001".
  { name: "Gmail message id", re: /\b1(?=[0-9a-f]*[a-f])[0-9a-f]{15}\b/g },
  // A Plaid access token is "access-<environment>-" and a UUID; fixtures use tokens like "access-example-token-a".
  { name: "Plaid access token", re: new RegExp("access-(?:sandbox|development|production)-" + "[0-9a-f]{8}-[0-9a-f]{4}", "g") },
  // A Mercury API token is "secret-token:mercury_<environment>_" and more (docs.mercury.com); the prefix is optional here,
  // so a token pasted without it is caught too. Fixtures use tokens like "secret-token:mercury-example-token".
  { name: "Mercury API token", re: new RegExp("(?:secret-token:)?\\bmercury_" + "(?:production|sandbox)_[A-Za-z0-9_]{8,}", "g") },
  { name: "token", re: new RegExp(["gh[pousr]_[A-Za-z0-9]{20,}", "github_pat_[A-Za-z0-9_]{20,}", "xox[abprs]-[A-Za-z0-9-]{10,}", "AKIA[0-9A-Z]{16}", "sk-[A-Za-z0-9]{20,}", "hooks\\.slack\\.com/services/T", "-----BEGIN [A-Z ]*PRIVATE" + " KEY-----"].join("|"), "g") },
  // Ramp access tokens (ramp_business_tok_..., ramp_user_jwt_...) and client secrets (ramp_sec_...); fixtures use "placeholder-...".
  { name: "Ramp token", re: new RegExp("ramp_(?:(?:business|user)_(?:tok|jwt)|sec|tok)_" + "[A-Za-z0-9_-]{16,}", "g") },
  // A domain is fake only when one of its whole labels is a reserved name (x.example.com, foo.test), so
  // addresses at latest.com or contest.io are still findings.
  { name: "email at a real domain", re: /\b[\w.+-]+@(?!(?:[\w-]+\.)*(?:example|invalid|test|localhost)(?![\w-]))[\w-]+(\.[\w-]+)+\b/g },
];

function files(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...files(p));
    else if (!SKIP_FILES.has(name) && !SKIP_EXT.test(name)) out.push(p);
  }
  return out;
}

function arg(name: string): string[] {
  const out: string[] = [];
  process.argv.forEach((a, i) => a === name && process.argv[i + 1] && out.push(process.argv[i + 1]));
  return out;
}

const allow = new Set(
  readFileSync(join(HERE, "scripts", "leak-allow.txt"), "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#")),
);
const deny = arg("--deny").flatMap((f) =>
  readFileSync(f, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#")),
);
const allowPaths = arg("--allow-path").map((r) => new RegExp(r));

// A finding shows its first 4 characters only: the tree can hold a real secret (.env, a real config), and the output
// goes to terminals, CI logs and agent transcripts. Open the file at the line to see the whole match.
const masked = (s: string): string => `${s.slice(0, 4)}…`;

const findings: string[] = [];
for (const f of files(ROOT)) {
  const rel = relative(ROOT, f);
  const text = readFileSync(f, "utf8");
  text.split("\n").forEach((line, i) => {
    for (const s of SHAPES) {
      for (const m of line.matchAll(s.re)) if (!allow.has(m[0])) findings.push(`${rel}:${i + 1}: ${s.name}: ${masked(m[0])}`);
    }
    if (allowPaths.some((r) => r.test(rel))) return;
    const lower = line.toLowerCase();
    for (const d of deny) if (lower.includes(d.toLowerCase())) findings.push(`${rel}:${i + 1}: deny-listed literal (#${deny.indexOf(d) + 1} in the deny file)`);
  });
}

if (findings.length) {
  console.error(`leak check: ${findings.length} finding(s)\n${findings.join("\n")}`);
  process.exit(1);
}
console.log(`leak check: clean (${deny.length ? `${deny.length} deny-listed literals and ` : ""}${SHAPES.length} shapes)`);
