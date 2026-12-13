/**
 * Dashboard helpers, and the page wrapper behind the real login gate (fake OpenID Connect issuer). The pages
 * themselves are in dashboard-v2.test.ts.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { escapeHtml, html } from "../src/dashboard/html.ts";
import { weekStart } from "../src/dashboard/model.ts";
import { DASH_YAML } from "./dashboard-seed.ts";
import { app, cookieHeader, cookiesOf, fakeIssuer, get, login, SESSION, type FakeIssuer } from "./web-helpers.ts";

async function signIn(a: { url: string }): Promise<string> {
  const { res } = await login(a);
  const session = cookiesOf(res)[SESSION];
  assert.ok(session, "signed in");
  return cookieHeader({ [SESSION]: session });
}

describe("dashboard helpers", () => {
  it("D0: escaping and weeks", () => {
    assert.equal(escapeHtml(`<a href="x">'&'</a>`), "&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;");
    assert.equal(html`<b>${"<i>"}</b>${html`<u>ok</u>`}`.value, "<b>&lt;i&gt;</b><u>ok</u>");
    assert.equal(weekStart("2026-12-13"), "2026-12-07"); // Sunday -> Monday before
    assert.equal(weekStart("2026-12-07"), "2026-12-07");
  });
});

describe("dashboard pages behind the login", () => {
  let issuer: FakeIssuer;
  let a: Awaited<ReturnType<typeof app>>;
  before(async () => {
    issuer = await fakeIssuer();
    a = await app(issuer, { yaml: DASH_YAML });
  });
  after(async () => {
    await a.close();
    issuer.server.close();
  });

  it("D2: with a session but no database, a page answers 503 and logs why (no stack trace in the page)", async () => {
    const cookie = await signIn(a);
    a.logs.length = 0;
    const res = await get(`${a.url}/`, cookie);
    assert.equal(res.status, 503);
    assert.match(await res.text(), /Data unavailable/);
    assert.ok(a.logs.some((l) => l.event === "web_page_failed" && l.path === "/" && l.code === "ECONNREFUSED"), JSON.stringify(a.logs));
    assert.ok(a.logs.some((l) => l.event === "web_page" && l.path === "/" && l.status === 503));
  });
});
