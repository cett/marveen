// The cloud-artifact write on PostgreSQL. The SQLite tests cannot catch the PostgreSQL error of the UPSERT (a bare `source`
// in its WHERE clause is ambiguous there: SQLSTATE 42702), so every case here runs the write against the PostgreSQL backend.
// The cases: a first write with a cloud URL inserts (the case that failed on every call), a repeat updates in place, the slug
// matches the artifact under either URL form, a URL held by a row that is not cloud-synced is a conflict and leaves that row
// alone, and a repeat of the same publish does not duplicate.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createPgDbx } from "../../db/pg/index.js";
import { useDbxBackend as setBackend } from "../../db/facade.js";
import {
  ArtifactConflictError,
  createArtifact,
  getArtifact,
} from "../../db/artifacts.js";
import { createPgTestDb, type PgTestDb } from "../helpers/pg-test-db.js";

let db: PgTestDb;

beforeAll(async () => {
  db = await createPgTestDb();
  setBackend(createPgDbx(db.pool), "pg");
});

afterAll(async () => {
  setBackend(null);
  if (db) await db.close();
});

async function countRows(where: string, ...params: unknown[]): Promise<number> {
  const r = await db.pool.query(
    `SELECT count(*)::int AS n FROM artifacts WHERE ${where}`,
    params,
  );
  return Number(r.rows[0]?.n);
}

describe("createArtifact with a cloud URL, on PostgreSQL", () => {
  it("a first write with a cloud URL inserts the row (the UPSERT parses on PostgreSQL)", async () => {
    const url = `https://cloud.example.test/artifact/${randomUUID().slice(0, 8)}`;
    const r = await createArtifact({
      agent_id: "agent-pg",
      title: "First",
      kind: "html",
      content: Buffer.from("<p>1</p>"),
      source: "cloud:artifact",
      cloud_url: url,
    });
    expect(r.updated).toBe(false);
    expect(await countRows("cloud_url = $1", url)).toBe(1);
  });

  it("a repeat with the same cloud URL updates the same row", async () => {
    const url = `https://cloud.example.test/artifact/${randomUUID().slice(0, 8)}`;
    const a = await createArtifact({
      agent_id: "agent-pg",
      title: "Repeat v1",
      kind: "html",
      content: Buffer.from("<p>v1</p>"),
      source: "cloud:artifact",
      cloud_url: url,
    });
    const b = await createArtifact({
      agent_id: "agent-pg",
      title: "Repeat v2",
      kind: "html",
      content: Buffer.from("<p>v2</p>"),
      source: "cloud:artifact",
      cloud_url: url,
    });
    expect(b).toEqual({ id: a.id, updated: true });
    expect(await countRows("cloud_url = $1", url)).toBe(1);
    const full = await getArtifact(a.id);
    expect(full!.content.toString("utf-8")).toBe("<p>v2</p>");
  });

  it("the slug matches the artifact under the other URL form, and the row is updated, not duplicated", async () => {
    const slug = randomUUID();
    const oldUrl = `https://cloud.example.test/code/artifact/${slug}`;
    const newUrl = `https://cloud.example.test/artifact/${slug.slice(0, 8)}`;
    const first = await createArtifact({
      agent_id: "agent-pg",
      title: "Slug v1",
      kind: "html",
      content: Buffer.from("<p>a</p>"),
      source: "cloud:artifact",
      cloud_url: oldUrl,
      cloud_slug: slug,
    });
    const second = await createArtifact({
      agent_id: "agent-pg",
      title: "Slug v2",
      kind: "html",
      content: Buffer.from("<p>b</p>"),
      source: "cloud:artifact",
      cloud_url: newUrl,
      cloud_slug: slug,
    });
    expect(second).toEqual({ id: first.id, updated: true });
    expect(await countRows(`meta::jsonb ->> 'slug' = $1`, slug)).toBe(1);
    expect(await countRows("cloud_url = $1", newUrl)).toBe(1);
    expect(await countRows("cloud_url = $1", oldUrl)).toBe(0);
  });

  it("a row with only the UUID in its old URL, and no meta.slug, is matched by the slug", async () => {
    const slug = randomUUID();
    const oldRow = await createArtifact({
      agent_id: "agent-pg",
      title: "Before slugs",
      kind: "html",
      content: Buffer.from("<p>old</p>"),
      source: "cloud:artifact",
      cloud_url: `https://cloud.example.test/code/artifact/${slug}`,
    });
    const again = await createArtifact({
      agent_id: "agent-pg",
      title: "After slugs",
      kind: "html",
      content: Buffer.from("<p>new</p>"),
      source: "cloud:artifact",
      cloud_url: `https://cloud.example.test/artifact/${slug.slice(0, 8)}`,
      cloud_slug: slug,
    });
    expect(again).toEqual({ id: oldRow.id, updated: true });
  });

  it("a URL held by a row that is not cloud-synced is a conflict, and that row is left alone", async () => {
    const url = `https://cloud.example.test/artifact/${randomUUID().slice(0, 8)}`;
    const local = await createArtifact({
      agent_id: "agent-pg",
      title: "Local keeper",
      kind: "text",
      content: Buffer.from("keep me"),
      source: "manual",
      cloud_url: url,
    });
    await expect(
      createArtifact({
        agent_id: "agent-pg",
        title: "Overwrite",
        kind: "text",
        content: Buffer.from("overwritten"),
        source: "cloud:artifact",
        cloud_url: url,
      }),
    ).rejects.toThrow(ArtifactConflictError);
    const full = await getArtifact(local.id);
    expect(full!.title).toBe("Local keeper");
    expect(full!.content.toString("utf-8")).toBe("keep me");
  });

  it("the same publish twice in a row does not duplicate the artifact", async () => {
    const slug = randomUUID();
    const url = `https://cloud.example.test/artifact/${slug.slice(0, 8)}`;
    const a = await createArtifact({
      agent_id: "agent-pg",
      title: "Twice",
      kind: "html",
      content: Buffer.from("<i/>"),
      source: "cloud:artifact",
      cloud_url: url,
      cloud_slug: slug,
    });
    const b = await createArtifact({
      agent_id: "agent-pg",
      title: "Twice",
      kind: "html",
      content: Buffer.from("<i/>"),
      source: "cloud:artifact",
      cloud_url: url,
      cloud_slug: slug,
    });
    expect(a.updated).toBe(false);
    expect(b).toEqual({ id: a.id, updated: true });
    expect(await countRows(`meta::jsonb ->> 'slug' = $1`, slug)).toBe(1);
  });
});

describe("the backfill marker, on PostgreSQL", () => {
  it("a backfill row, then a live write without the marker, leaves no marker, so the loader re-run skips it", async () => {
    const slug = randomUUID();
    const url = `https://cloud.example.test/artifact/${slug.slice(0, 8)}`;
    const base = { agent_id: "agent-pg", kind: "html" as const, source: "cloud:artifact", cloud_url: url, cloud_slug: slug };
    const loaded = await createArtifact({
      ...base, title: "Read back", content: Buffer.from("<p>old reading</p>"),
      meta: { version: 1, sha256: "a".repeat(64), backfill: true },
    });
    const marked = await db.pool.query(`SELECT meta::jsonb ->> 'backfill' AS b FROM artifacts WHERE id = $1`, [loaded.id]);
    expect(marked.rows[0]?.b).toBe("true");

    const live = await createArtifact({ ...base, title: "Live", content: Buffer.from("<p>live page</p>") });
    expect(live).toEqual({ id: loaded.id, updated: true });
    const after = await db.pool.query(
      `SELECT meta::jsonb ? 'backfill' AS has_marker, meta::jsonb ->> 'slug' AS slug, meta::jsonb ->> 'sha256' AS sha FROM artifacts WHERE id = $1`,
      [loaded.id],
    );
    expect(after.rows[0]?.has_marker).toBe(false);
    expect(after.rows[0]?.slug).toBe(slug);
    expect(after.rows[0]?.sha).toBe("a".repeat(64));
  });
});

