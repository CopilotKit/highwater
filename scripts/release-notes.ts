/**
 * Prints the CHANGELOG.md section for a version, for the GitHub release notes.
 * Fails when the section is missing or empty, so a version cannot be released without its changelog entry.
 *
 *   node scripts/release-notes.ts [<version>]    (default: the version in package.json)
 *
 * A section starts at a "## <version>" heading (anything after the version, such as a date, is ignored)
 * and ends at the next "## " heading.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export function releaseNotes(changelog: string, version: string): string | null {
  const lines = changelog.split("\n");
  const heading = (line: string) => line.startsWith("## ");
  const start = lines.findIndex((line) => heading(line) && line.slice(3).trim().split(/\s/)[0] === version);
  if (start === -1) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex(heading);
  const body = (end === -1 ? rest : rest.slice(0, end)).join("\n").trim();
  return body === "" ? null : body;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string };
  const version = process.argv[2] ?? pkg.version;
  const notes = releaseNotes(readFileSync(join(ROOT, "CHANGELOG.md"), "utf8"), version);
  if (notes === null) {
    console.error(`release-notes: CHANGELOG.md has no "## ${version}" section with text under it`);
    process.exit(1);
  }
  if (version !== pkg.version) console.error(`release-notes: note, package.json is at ${pkg.version}, not ${version}`);
  console.log(notes);
}
