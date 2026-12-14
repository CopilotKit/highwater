import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../scripts/leak-check.ts", import.meta.url));

// Split so this file does not match the leak check itself.
const FAKE_KEY = "sk-" + "FAKEfakeFAKEfake0123456789";

function run(root: string): { status: number | null; out: string } {
  const r = spawnSync(process.execPath, [SCRIPT, "--root", root], { encoding: "utf8" });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

describe("leak-check", () => {
  it("reports a secret by file, line and shape, masked to its first 4 characters", () => {
    const root = mkdtempSync(join(tmpdir(), "leak-check-"));
    try {
      writeFileSync(join(root, ".env"), `# local\nOPENAI_ADMIN_KEY=${FAKE_KEY}\n`);
      const { status, out } = run(root);
      assert.equal(status, 1);
      assert.match(out, /^\.env:2: token: sk-F…$/m);
      assert.ok(!out.includes(FAKE_KEY), "the full value is never printed");
      assert.ok(!out.includes(FAKE_KEY.slice(0, 5)), "no more than the first 4 characters are printed");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("passes a tree with no findings", () => {
    const root = mkdtempSync(join(tmpdir(), "leak-check-"));
    try {
      writeFileSync(join(root, "note.txt"), "nothing to see: alex@example.com\n");
      const { status, out } = run(root);
      assert.equal(status, 0, out);
      assert.match(out, /leak check: clean/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
