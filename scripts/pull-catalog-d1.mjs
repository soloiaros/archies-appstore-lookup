// Pull the US catalog from production D1 into data/catalog.sqlite before the
// Node server starts.
//
// Self-hosted deploys (the Zima Board) build from a fresh git clone, and the
// catalog is gitignored, so without this the server has no search index. D1
// stays the source of truth and the weekly GitHub workflow keeps it current;
// every container start or restart picks up the latest copy.
//
// Runs only when CLOUDFLARE_API_TOKEN is set (a token with D1 Read is enough).
// It never blocks startup: on any failure the existing catalog, if any, is
// kept. Pages are small and written straight to disk, so memory stays flat.
//
// Plain Node (no tsx, no path aliases) so it runs in a production install.

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID || "fd75e45889c3e4480b8ccee44f51156a";
const DATABASE_ID = process.env.CATALOG_D1_ID || "44635e0b-2a36-4bbc-889b-1b2a5028895f";
const TOKEN = (process.env.CLOUDFLARE_API_TOKEN ?? "").trim();
const ENDPOINT = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/d1/database/${DATABASE_ID}/query`;

// The local catalog serves the default market only (see lib/router).
const MARKET = "us";
const IN_MARKET = `exists (select 1 from market_apps m where m.country = '${MARKET}' and m.track_id = t.track_id)`;

// D1 caps a query result at 50 MB. App and vector rows are ~4 KB, so 2000 per
// page; snapshot rows are ~100 bytes, so larger pages save round trips.
const PAGE = 2000;
const SMALL_ROW_PAGE = 5000;

// Refuse to replace a catalog with something that is clearly not one.
const MIN_APPS = 1000;

const DATA_DIR = join(process.cwd(), "data");
const TARGET = join(DATA_DIR, "catalog.sqlite");
const STAGING = join(DATA_DIR, "catalog.sqlite.pull");

const usage = { calls: 0, rowsRead: 0 };

async function d1(sql, params = []) {
  for (let attempt = 0; ; attempt += 1) {
    let response;

    try {
      response = await fetch(ENDPOINT, {
        method: "POST",
        headers: {
          authorization: `Bearer ${TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ sql, params: params.map(String) }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      if (attempt >= 4) throw error;
      await delay(500 * 2 ** attempt);
      continue;
    }

    if ((response.status === 429 || response.status >= 500) && attempt < 4) {
      await delay(500 * 2 ** attempt);
      continue;
    }

    const payload = await response.json().catch(() => null);
    const result = payload?.result?.[0];

    if (!response.ok || !payload?.success || !result?.success) {
      const detail = payload?.errors?.map((item) => item.message).filter(Boolean).join("; ")
        || `HTTP ${response.status}`;
      throw new Error(`D1 query failed: ${detail}`);
    }

    usage.calls += 1;
    usage.rowsRead += result.meta?.rows_read ?? 0;
    return result.results ?? [];
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Keyset pagination: `cursor` is the column the query orders by (track_id or
// rowid) and must be returned as `cursor` in every row.
async function copy(db, { label, select, insert, toRow, pageSize = PAGE }) {
  const statement = db.prepare(insert);
  let after = 0;
  let copied = 0;

  for (;;) {
    const page = await d1(`${select} limit ${pageSize}`, [after]);

    db.exec("begin");
    try {
      for (const row of page) {
        statement.run(...toRow(row));
      }
      db.exec("commit");
    } catch (error) {
      db.exec("rollback");
      throw error;
    }

    copied += page.length;

    if (page.length < pageSize) break;

    const last = Number(page.at(-1).cursor);
    if (!Number.isSafeInteger(last) || last <= after) {
      throw new Error(`${label}: pagination did not advance`);
    }
    after = last;
  }

  return copied;
}

function vectorRow(embeddedAt) {
  return (row) => {
    const bytes = Buffer.from(String(row.vector ?? ""), "base64");
    return [
      row.track_id,
      row.tier ?? "estimated",
      row.method ?? row.model,
      row.model,
      "d1",
      bytes.byteLength / 4,
      bytes,
      embeddedAt,
    ];
  };
}

const VECTOR_INSERT = (table) => `
  insert into ${table} (track_id, tier, method, model, source_hash, dims, vector, embedded_at)
  values (?, ?, ?, ?, ?, ?, ?, ?)
`;

const VECTOR_SELECT = (table) => `
  select track_id as cursor, track_id, tier, method, model, vector
  from ${table} t
  where track_id > ? and vector is not null and length(vector) > 0 and ${IN_MARKET}
  order by track_id
`;

async function pull() {
  mkdirSync(DATA_DIR, { recursive: true });
  rmSync(STAGING, { force: true });

  const db = new DatabaseSync(STAGING);
  const counts = {};
  const now = new Date().toISOString();

  try {
    db.exec("pragma journal_mode = off");
    db.exec("pragma synchronous = off");
    db.exec(readFileSync(join(process.cwd(), "models", "schema.sql"), "utf8"));

    counts.apps = await copy(db, {
      label: "apps",
      select: `
        select track_id as cursor, track_id,
          coalesce(tier, 'verified') as tier,
          coalesce(bundle_id, '') as bundle_id,
          coalesce(name, '') as name,
          coalesce(description, '') as description,
          coalesce(seller_name, '') as seller_name,
          coalesce(icon_url, '') as icon_url,
          coalesce(screenshot_urls, '[]') as screenshot_urls,
          coalesce(primary_genre_id, 0) as primary_genre_id,
          coalesce(primary_genre, '') as primary_genre,
          coalesce(genre_ids, '[]') as genre_ids,
          coalesce(genres, '[]') as genres,
          coalesce(price, 0) as price,
          coalesce(currency, '') as currency,
          coalesce(formatted_price, '') as formatted_price,
          coalesce(store_url, '') as store_url,
          coalesce(version, '') as version,
          coalesce(release_date, '') as release_date,
          coalesce(current_version_release_date, '') as current_version_release_date,
          coalesce(content_advisory_rating, '') as content_advisory_rating,
          coalesce(metadata_fetched_at, '') as metadata_fetched_at,
          coalesce(delisted, 0) as delisted
        from apps t
        where track_id > ? and ${IN_MARKET}
        order by track_id
      `,
      insert: `
        insert into apps (
          track_id, tier, bundle_id, name, description, seller_name, icon_url,
          screenshot_urls, primary_genre_id, primary_genre, genre_ids, genres,
          price, currency, formatted_price, store_url, version, release_date,
          current_version_release_date, content_advisory_rating,
          metadata_fetched_at, delisted
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      toRow: (row) => [
        row.track_id, row.tier, row.bundle_id, row.name, row.description,
        row.seller_name, row.icon_url, row.screenshot_urls, row.primary_genre_id,
        row.primary_genre, row.genre_ids, row.genres, row.price, row.currency,
        row.formatted_price, row.store_url, row.version, row.release_date,
        row.current_version_release_date, row.content_advisory_rating,
        row.metadata_fetched_at, row.delisted ? 1 : 0,
      ],
    });

    if (counts.apps < MIN_APPS) {
      throw new Error(`only ${counts.apps} apps in D1 for ${MARKET}; keeping the current catalog`);
    }

    counts.text_embeddings = await copy(db, {
      label: "text_embeddings",
      select: VECTOR_SELECT("text_embeddings"),
      insert: VECTOR_INSERT("text_embeddings"),
      toRow: vectorRow(now),
    });

    counts.icon_embeddings = await copy(db, {
      label: "icon_embeddings",
      select: VECTOR_SELECT("icon_embeddings"),
      insert: VECTOR_INSERT("icon_embeddings"),
      toRow: vectorRow(now),
    });

    counts.icon_signals = await copy(db, {
      label: "icon_signals",
      pageSize: SMALL_ROW_PAGE,
      select: `
        select track_id as cursor, track_id, tier, method, color_text, colors, letters
        from icon_signals t
        where track_id > ? and ${IN_MARKET}
        order by track_id
      `,
      insert: `
        insert into icon_signals (track_id, tier, method, color_text, colors, letters)
        values (?, ?, ?, ?, ?, ?)
      `,
      toRow: (row) => [
        row.track_id, row.tier ?? "estimated", row.method ?? "",
        row.color_text ?? "", row.colors ?? "[]", row.letters ?? "",
      ],
    });

    counts.app_tags = await copy(db, {
      label: "app_tags",
      pageSize: SMALL_ROW_PAGE,
      select: `
        select rowid as cursor, track_id, tag_id, tier, method
        from app_tags t
        where rowid > ? and ${IN_MARKET}
        order by rowid
      `,
      insert: `
        insert or ignore into app_tags (track_id, tag_id, tier, method)
        values (?, ?, ?, ?)
      `,
      toRow: (row) => [row.track_id, row.tag_id, row.tier ?? "estimated", row.method ?? ""],
    });

    counts.rating_snapshots = await copy(db, {
      label: "rating_snapshots",
      pageSize: SMALL_ROW_PAGE,
      select: `
        select rowid as cursor, track_id, tier, captured_on, captured_at,
          rating_average, rating_count
        from rating_snapshots t
        where rowid > ? and rating_average is not null and rating_count is not null
          and ${IN_MARKET}
        order by rowid
      `,
      insert: `
        insert or ignore into rating_snapshots (
          track_id, tier, captured_on, captured_at, rating_average, rating_count
        ) values (?, ?, ?, ?, ?, ?)
      `,
      toRow: (row) => [
        row.track_id, row.tier ?? "verified",
        row.captured_on ?? String(row.captured_at ?? "").slice(0, 10),
        row.captured_at ?? row.captured_on, row.rating_average, row.rating_count,
      ],
    });

    // Country-scoped, so charts from other markets never feed US momentum.
    counts.chart_snapshots = await copy(db, {
      label: "chart_snapshots",
      pageSize: SMALL_ROW_PAGE,
      select: `
        select rowid as cursor, track_id, tier, captured_on, captured_at,
          country, chart, genre_id, rank
        from chart_snapshots t
        where rowid > ? and country = '${MARKET}' and rank > 0
          and chart in ('top-free', 'top-paid', 'top-grossing')
          and ${IN_MARKET}
        order by rowid
      `,
      insert: `
        insert or ignore into chart_snapshots (
          track_id, tier, captured_on, captured_at, country, chart, genre_id, rank
        ) values (?, ?, ?, ?, ?, ?, ?, ?)
      `,
      toRow: (row) => [
        row.track_id, row.tier ?? "verified",
        row.captured_on ?? String(row.captured_at ?? "").slice(0, 10),
        row.captured_at ?? row.captured_on, row.country, row.chart,
        row.genre_id ?? 0, row.rank,
      ],
    });

    counts.revenue_estimates = await copy(db, {
      label: "revenue_estimates",
      pageSize: SMALL_ROW_PAGE,
      select: `
        select rowid as cursor, track_id, captured_on, country, basis, rank, chart,
          genre_id, low_usd, mid_usd, high_usd, tier, method
        from revenue_estimates t
        where rowid > ? and country = '${MARKET}' and ${IN_MARKET}
        order by rowid
      `,
      insert: `
        insert or ignore into revenue_estimates (
          track_id, captured_on, country, basis, rank, chart, genre_id,
          low_usd, mid_usd, high_usd, tier, method
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      toRow: (row) => [
        row.track_id, row.captured_on, row.country, row.basis, row.rank,
        row.chart, row.genre_id, row.low_usd, row.mid_usd, row.high_usd,
        "estimated", row.method ?? "",
      ],
    });
  } catch (error) {
    db.close();
    rmSync(STAGING, { force: true });
    throw error;
  }

  db.close();

  for (const suffix of ["-wal", "-shm"]) {
    rmSync(TARGET + suffix, { force: true });
  }
  renameSync(STAGING, TARGET);

  return counts;
}

async function main() {
  if (!TOKEN) {
    console.log("[catalog] CLOUDFLARE_API_TOKEN is not set; using the existing data/catalog.sqlite.");
    return;
  }

  const started = Date.now();
  console.log(`[catalog] pulling the ${MARKET} catalog from D1...`);

  try {
    const counts = await pull();
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    console.log(`[catalog] done in ${seconds}s (${usage.calls} D1 queries, ${usage.rowsRead} rows read):`, counts);
  } catch (error) {
    const kept = existsSync(TARGET) ? "keeping the existing catalog" : "no catalog on disk; search will be empty";
    console.error(`[catalog] pull failed, ${kept}:`, error instanceof Error ? error.message : error);
  }
}

await main();
