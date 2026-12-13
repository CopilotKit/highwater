import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { releaseNotes } from "../scripts/release-notes.ts";

const changelog = ["# Changelog", "", "## 0.2.0 (2027-01-05)", "", "- New connector.", "", "## 0.1.0", "", "First release.", ""].join("\n");

describe("releaseNotes", () => {
  it("returns the section under the version heading, up to the next heading", () => {
    assert.equal(releaseNotes(changelog, "0.2.0"), "- New connector.");
    assert.equal(releaseNotes(changelog, "0.1.0"), "First release.");
  });

  it("matches the whole version, not a prefix", () => {
    assert.equal(releaseNotes(changelog, "0.2"), null);
    assert.equal(releaseNotes(changelog, "0.1.0.1"), null);
  });

  it("returns null for a missing or empty section", () => {
    assert.equal(releaseNotes(changelog, "9.9.9"), null);
    assert.equal(releaseNotes("## 1.0.0\n\n## 0.9.0\n\ntext\n", "1.0.0"), null);
  });

  it("finds the section for the version in package.json", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    const notes = releaseNotes(readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8"), pkg.version);
    assert.notEqual(notes, null, `CHANGELOG.md needs a "## ${pkg.version}" section`);
  });
});
