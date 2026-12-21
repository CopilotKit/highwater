/**
 * The review login (docs/deploy.md "Database logins": highwater_review) stores the finance reviewers' digest decisions
 * in flag_review (migration 012). Where that role exists, migrate grants it flag_review, so a deployment needs no
 * hand-run grant; where it does not, migrate still succeeds and grants nothing.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { connect, migrate, type Db } from "../src/db.ts";
import { refuseUnlessTestDatabase } from "./helpers.ts";

const URL_ = process.env.TEST_DATABASE_URL;
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

describe("flag_review grant to the review login, on Postgres", { skip: !URL_ ? "TEST_DATABASE_URL not set" : false }, () => {
  let db: Db;
  before(() => {
    refuseUnlessTestDatabase(URL_!);
    db = connect(URL_!);
  });
  after(async () => {
    await db?.query("drop schema if exists public cascade; create schema public");
    await db?.query("drop role if exists highwater_review");
    await db?.end();
  });

  const fresh = async () => {
    await db.query("drop schema if exists public cascade; create schema public");
    await db.query("drop role if exists highwater_review");
  };
  const can = async (priv: string) =>
    (await db.query<{ ok: boolean }>("select has_table_privilege('highwater_review', 'flag_review', $1) as ok", [priv])).rows[0].ok;

  it("G1: with the review login, migrate grants it select, insert and update on flag_review, and nothing more", async () => {
    await fresh();
    await db.query("create role highwater_review nologin");
    await migrate(db, MIGRATIONS);
    assert.deepEqual([await can("select"), await can("insert"), await can("update"), await can("delete")], [true, true, true, false]);
  });

  it("G2: without the review login, migrate succeeds and grants nothing", async () => {
    await fresh();
    await migrate(db, MIGRATIONS);
    const t = await db.query("select 1 from information_schema.tables where table_name = 'flag_review'");
    assert.equal(t.rowCount, 1, "flag_review exists");
  });
});
