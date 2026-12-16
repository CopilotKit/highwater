/**
 * The one-time scrub of Notion Alerts rows written before redaction (outputs/notion.ts scrubAlertRows, the CLI's
 * `notion scrub-alerts`): it finds each card alert's rows (stored page id, card-free Alert ID, old Alert ID) and, only
 * with apply, rewrites them card-free without touching State. A Notion client that sends nothing. Synthetic data only.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { NotionApi } from "../src/notion-http.ts";
import { scrubAlertRows } from "../src/outputs/notion.ts";
import type { AlertRow } from "../src/spend/alerts.ts";
import { alertSummary } from "../src/spend/messages.ts";
import { Level } from "../src/types.ts";

const SECRETS = ["0000", "Synthetic Card", "Sam Synthetic"];
const LINK = "https://spend.example.com/alerts#unseen";

const unseen: AlertRow = {
  id: 7, alertKey: "unseen_account|unseen:openrouter:0000|2026-10-30", check: "unseen_account", scopeKey: "unseen:openrouter:0000", scopeLabel: "OpenRouter · card ••0000",
  level: Level.WARN, peakLevel: Level.WARN, sentLevel: Level.WARN, state: "closed", openedOn: "2026-10-30", lastFlaggedOn: "2026-11-02", closedOn: "2026-11-02", closeReason: "resolved",
  actionOn: null, actionBy: null, owner: null, notionPageId: null, lastSentDay: null,
  evidence: { text: 'Card ••0000 ("Synthetic Card", Sam Synthetic) bought $5.00 of OpenRouter credits', vendor: "OpenRouter", service: "openrouter", card: "Synthetic Card", cardLast4: "0000", cardholder: "Sam Synthetic", total: 5, since: "2026-10-30", charges: [] },
};

/** Two rows for the alert: the old one under the card's Alert ID, and a duplicate under the card-free one. */
function fakeNotion(): NotionApi & { calls: { op: string; path: string; body: unknown }[] } {
  const calls: { op: string; path: string; body: unknown }[] = [];
  return {
    calls,
    async call(op, _method, path, body) {
      calls.push({ op, path, body });
      const filter = (body as { filter?: { and?: unknown[]; rich_text?: { equals?: string } } } | undefined)?.filter;
      const idCell = (id: string) => ({ "Alert ID": { rich_text: [{ plain_text: id }] } });
      if (op === "query" && filter?.and) return { results: [{ id: "page-old", properties: idCell(unseen.alertKey) }, { id: "page-other", properties: idCell("unseen_account|unseen:openrouter:9999|2026-10-30") }] };
      if (op === "query") return { results: filter?.rich_text?.equals === "unseen_account|unseen:openrouter:alert-7|2026-10-30" ? [{ id: "page-dup" }] : [] };
      return {};
    },
  };
}

describe("notion scrub of rows written before redaction", () => {
  const rows = [{ alert: unseen, summary: alertSummary(unseen), link: LINK }];

  it("dry run (the default): finds the rows, writes nothing", async () => {
    const api = fakeNotion();
    const logs: Record<string, unknown>[] = [];
    const res = await scrubAlertRows(api, "db", rows, false, (d) => d, (m) => logs.push(m));
    assert.deepEqual(res, { rows: 1, pages: 2, rewritten: 0 });
    assert.deepEqual(api.calls.filter((c) => c.op !== "query"), []);
    // The queries never send the card: the old Alert ID is matched here, from the key's card-free ends.
    for (const c of api.calls) assert.ok(!JSON.stringify(c.body).includes("0000"), JSON.stringify(c.body));
    // Its log names the alert by id, never by its key (which holds the last four).
    for (const m of logs) assert.ok(!JSON.stringify(m).includes("0000"), JSON.stringify(m));
  });

  it("with apply: rewrites every row of the alert card-free, the Alert ID included, and leaves State alone", async () => {
    const api = fakeNotion();
    const res = await scrubAlertRows(api, "db", rows, true, (d) => d);
    assert.deepEqual(res, { rows: 1, pages: 2, rewritten: 2 });
    const updates = api.calls.filter((c) => c.op === "update");
    assert.deepEqual(updates.map((u) => u.path).sort(), ["/pages/page-dup", "/pages/page-old"]);
    for (const u of updates) {
      const body = JSON.stringify(u.body);
      for (const s of SECRETS) assert.ok(!body.includes(s), `${s} in ${body}`);
      assert.ok(!body.includes('"State"'), "State is a person's: not written");
      assert.ok(body.includes("unseen_account|unseen:openrouter:alert-7|2026-10-30"));
    }
  });
});
