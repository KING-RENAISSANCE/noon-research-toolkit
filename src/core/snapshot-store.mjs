// Native Node >=22.5 node:sqlite (DatabaseSync) WAL time-series snapshot store.
// 4 tables: snapshot_runs, product_snapshots, sku_first_seen, sku_seller_sightings.
// Never console.log.

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getNoonHome } from './browser-manager.mjs';
import { resolveSite } from './site-registry.mjs';
import { ERROR_CODES, NoonToolError } from './errors.mjs';
import { effectivePrice } from './analytics.mjs';

export function defaultDbPath(noonHome) {
  return path.join(getNoonHome(noonHome), 'snapshots.sqlite');
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS snapshot_runs (
  run_id INTEGER PRIMARY KEY AUTOINCREMENT,
  captured_at_utc TEXT NOT NULL,
  site TEXT NOT NULL,
  currency TEXT,
  source_type TEXT,
  target_key TEXT,
  fulfillment_filter TEXT,
  params_json TEXT,
  nb_hits INTEGER,
  nb_pages INTEGER,
  pages_fetched INTEGER,
  row_count INTEGER,
  unique_sku_count INTEGER,
  ad_count INTEGER
);

CREATE TABLE IF NOT EXISTS product_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES snapshot_runs(run_id) ON DELETE CASCADE,
  captured_at_utc TEXT NOT NULL,
  site TEXT NOT NULL,
  sku TEXT NOT NULL,
  catalog_sku TEXT,
  sku_config TEXT,
  offer_code TEXT,
  page INTEGER,
  rank_on_page INTEGER,
  is_sponsored INTEGER,
  brand TEXT,
  name TEXT,
  price REAL,
  sale_price REAL,
  best_price REAL,
  discount_pct REAL,
  currency TEXT,
  is_express INTEGER,
  fulfillment_type TEXT,
  delivery_eta TEXT,
  rating_value REAL,
  rating_count INTEGER,
  best_seller_rank TEXT,
  bsr_numeric INTEGER,
  bsr_category TEXT,
  is_bestseller INTEGER,
  stock INTEGER,
  low_stock_nudge TEXT,
  seller_name TEXT,
  seller_rating REAL,
  seller_positive_pct REAL,
  seller_rating_count INTEGER,
  other_offers_count INTEGER,
  deal_tag TEXT,
  nudges_json TEXT,
  product_url TEXT,
  image_url TEXT
);

CREATE INDEX IF NOT EXISTS idx_product_snapshots_site_sku_time
  ON product_snapshots(site, sku, captured_at_utc);
CREATE INDEX IF NOT EXISTS idx_product_snapshots_run_sponsored
  ON product_snapshots(run_id, is_sponsored);
CREATE INDEX IF NOT EXISTS idx_product_snapshots_site_seller_time
  ON product_snapshots(site, seller_name, captured_at_utc);

CREATE TABLE IF NOT EXISTS sku_first_seen (
  site TEXT NOT NULL,
  sku TEXT NOT NULL,
  first_seen_utc TEXT NOT NULL,
  last_seen_utc TEXT NOT NULL,
  earliest_review_utc TEXT,
  new_arrival_window TEXT,
  PRIMARY KEY (site, sku)
);

CREATE TABLE IF NOT EXISTS sku_seller_sightings (
  site TEXT NOT NULL,
  sku TEXT NOT NULL,
  seller_name TEXT NOT NULL,
  offer_code TEXT,
  fulfillment_type TEXT,
  first_seen_utc TEXT NOT NULL,
  last_seen_utc TEXT NOT NULL,
  sighting_count INTEGER NOT NULL DEFAULT 1,
  min_price REAL,
  max_price REAL,
  PRIMARY KEY (site, sku, seller_name)
);

CREATE INDEX IF NOT EXISTS idx_seller_sightings_site_sku_last
  ON sku_seller_sightings(site, sku, last_seen_utc);
`;

function numberOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function boolInt(value) {
  return value ? 1 : 0;
}

function isoMinusDays(iso, days) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return new Date(Date.now() - days * 86400000).toISOString();
  return new Date(ms - days * 86400000).toISOString();
}

function mapRunRow(row) {
  if (!row) return null;
  let params = null;
  if (row.params_json) {
    try {
      params = JSON.parse(row.params_json);
    } catch {
      params = null;
    }
  }
  return {
    runId: Number(row.run_id),
    run_id: Number(row.run_id),
    capturedAtUtc: row.captured_at_utc,
    captured_at_utc: row.captured_at_utc,
    site: row.site,
    currency: row.currency,
    sourceType: row.source_type,
    source_type: row.source_type,
    targetKey: row.target_key,
    target_key: row.target_key,
    fulfillmentFilter: row.fulfillment_filter,
    fulfillment_filter: row.fulfillment_filter,
    params,
    nbHits: row.nb_hits,
    nb_hits: row.nb_hits,
    nbPages: row.nb_pages,
    nb_pages: row.nb_pages,
    pagesFetched: row.pages_fetched,
    pages_fetched: row.pages_fetched,
    rowCount: row.row_count,
    row_count: row.row_count,
    uniqueSkuCount: row.unique_sku_count,
    unique_sku_count: row.unique_sku_count,
    adCount: row.ad_count,
    ad_count: row.ad_count,
  };
}

function mapSnapshotRow(row, rank = null) {
  if (!row) return null;
  return {
    id: row.id !== undefined ? Number(row.id) : undefined,
    runId: Number(row.run_id),
    run_id: Number(row.run_id),
    capturedAtUtc: row.captured_at_utc,
    captured_at_utc: row.captured_at_utc,
    site: row.site,
    sku: row.sku,
    catalogSku: row.catalog_sku,
    catalog_sku: row.catalog_sku,
    skuConfig: row.sku_config,
    offerCode: row.offer_code,
    offer_code: row.offer_code,
    page: row.page,
    rankOnPage: row.rank_on_page,
    rank_on_page: row.rank_on_page,
    isSponsored: Boolean(row.is_sponsored),
    is_sponsored: Boolean(row.is_sponsored),
    brand: row.brand,
    name: row.name,
    price: row.price,
    salePrice: row.sale_price,
    sale_price: row.sale_price,
    bestPrice: row.best_price,
    best_price: row.best_price,
    discountPct: row.discount_pct,
    discount_pct: row.discount_pct,
    currency: row.currency,
    isExpress: Boolean(row.is_express),
    fulfillmentType: row.fulfillment_type,
    fulfillment_type: row.fulfillment_type,
    deliveryEta: row.delivery_eta,
    ratingValue: row.rating_value,
    rating_value: row.rating_value,
    ratingCount: row.rating_count,
    rating_count: row.rating_count,
    bestSellerRank: row.best_seller_rank,
    bsrNumeric: row.bsr_numeric,
    bsr_numeric: row.bsr_numeric,
    bsrCategory: row.bsr_category,
    isBestseller: Boolean(row.is_bestseller),
    stock: row.stock,
    lowStockNudge: row.low_stock_nudge,
    sellerName: row.seller_name,
    seller_name: row.seller_name,
    sellerRating: row.seller_rating,
    sellerPositivePct: row.seller_positive_pct,
    sellerRatingCount: row.seller_rating_count,
    otherOffersCount: row.other_offers_count,
    dealTag: row.deal_tag,
    productUrl: row.product_url,
    product_url: row.product_url,
    imageUrl: row.image_url,
    image_url: row.image_url,
    ...(rank !== null ? { rank } : {}),
  };
}

function pickPrimarySnapshots(rows) {
  const bySku = new Map();
  for (const row of rows) {
    const sku = row.sku;
    if (!sku) continue;
    const existing = bySku.get(sku);
    if (!existing) {
      bySku.set(sku, row);
      continue;
    }
    // Prefer organic listing over ad for the same SKU, then better rank.
    if (existing.is_sponsored && !row.is_sponsored) {
      bySku.set(sku, row);
    } else if (
      Boolean(existing.is_sponsored) === Boolean(row.is_sponsored) &&
      (row.rank_on_page ?? 9999) < (existing.rank_on_page ?? 9999)
    ) {
      bySku.set(sku, row);
    }
  }
  return bySku;
}

function priceOfRow(row) {
  return effectivePrice({
    sale_price: row.sale_price,
    price: row.price,
    best_price: row.best_price,
  });
}

export class SnapshotStore {
  constructor(dbPath) {
    this.dbPath = dbPath ? path.resolve(String(dbPath)) : defaultDbPath();
    if (this.dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(this.dbPath);
    this.closed = false;
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec(SCHEMA_SQL);
  }

  saveSnapshot({
    site,
    currency,
    sourceType,
    targetKey,
    fulfillmentFilter,
    params,
    nbHits,
    nbPages,
    pagesFetched,
    items,
    capturedAtUtc,
    earliestReviewMap,
    replaceSameDay = false,
  }) {
    const siteConfig = resolveSite(site);
    const capturedAt = capturedAtUtc || new Date().toISOString();
    const rows = Array.isArray(items) ? items : [];
    const uniqueSkus = new Set(rows.map((item) => item?.sku).filter(Boolean));
    const adCount = rows.filter((item) => item?.is_sponsored).length;
    const newArrivalWindow =
      params?.newArrivals ?? params?.newArrivalWindow ?? params?.window ?? null;

    const findExistingFirstSeen = this.db.prepare(
      'SELECT sku FROM sku_first_seen WHERE site = ? AND sku = ?',
    );
    const existingSet = new Set();
    for (const sku of uniqueSkus) {
      if (findExistingFirstSeen.get(siteConfig.site, sku)) existingSet.add(sku);
    }

    const insertRun = this.db.prepare(`
      INSERT INTO snapshot_runs (
        captured_at_utc, site, currency, source_type, target_key, fulfillment_filter,
        params_json, nb_hits, nb_pages, pages_fetched, row_count, unique_sku_count, ad_count
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertProduct = this.db.prepare(`
      INSERT INTO product_snapshots (
        run_id, captured_at_utc, site, sku, catalog_sku, sku_config, offer_code,
        page, rank_on_page, is_sponsored, brand, name, price, sale_price, best_price,
        discount_pct, currency, is_express, fulfillment_type, delivery_eta,
        rating_value, rating_count, best_seller_rank, bsr_numeric, bsr_category,
        is_bestseller, stock, low_stock_nudge, seller_name, seller_rating,
        seller_positive_pct, seller_rating_count, other_offers_count, deal_tag,
        nudges_json, product_url, image_url
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?
      )
    `);
    const upsertFirstSeen = this.db.prepare(`
      INSERT INTO sku_first_seen (
        site, sku, first_seen_utc, last_seen_utc, earliest_review_utc, new_arrival_window
      ) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(site, sku) DO UPDATE SET
        last_seen_utc = CASE
          WHEN excluded.last_seen_utc > sku_first_seen.last_seen_utc THEN excluded.last_seen_utc
          ELSE sku_first_seen.last_seen_utc
        END,
        earliest_review_utc = CASE
          WHEN excluded.earliest_review_utc IS NULL THEN sku_first_seen.earliest_review_utc
          WHEN sku_first_seen.earliest_review_utc IS NULL THEN excluded.earliest_review_utc
          WHEN excluded.earliest_review_utc < sku_first_seen.earliest_review_utc THEN excluded.earliest_review_utc
          ELSE sku_first_seen.earliest_review_utc
        END,
        new_arrival_window = COALESCE(excluded.new_arrival_window, sku_first_seen.new_arrival_window)
    `);
    const upsertSeller = this.db.prepare(`
      INSERT INTO sku_seller_sightings (
        site, sku, seller_name, offer_code, fulfillment_type,
        first_seen_utc, last_seen_utc, sighting_count, min_price, max_price
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
      ON CONFLICT(site, sku, seller_name) DO UPDATE SET
        offer_code = COALESCE(excluded.offer_code, sku_seller_sightings.offer_code),
        fulfillment_type = COALESCE(excluded.fulfillment_type, sku_seller_sightings.fulfillment_type),
        last_seen_utc = CASE
          WHEN excluded.last_seen_utc > sku_seller_sightings.last_seen_utc THEN excluded.last_seen_utc
          ELSE sku_seller_sightings.last_seen_utc
        END,
        sighting_count = sku_seller_sightings.sighting_count + 1,
        min_price = CASE
          WHEN excluded.min_price IS NULL THEN sku_seller_sightings.min_price
          WHEN sku_seller_sightings.min_price IS NULL THEN excluded.min_price
          WHEN excluded.min_price < sku_seller_sightings.min_price THEN excluded.min_price
          ELSE sku_seller_sightings.min_price
        END,
        max_price = CASE
          WHEN excluded.max_price IS NULL THEN sku_seller_sightings.max_price
          WHEN sku_seller_sightings.max_price IS NULL THEN excluded.max_price
          WHEN excluded.max_price > sku_seller_sightings.max_price THEN excluded.max_price
          ELSE sku_seller_sightings.max_price
        END
    `);

    const getEarliestReview = (sku) => {
      if (!earliestReviewMap) return null;
      if (earliestReviewMap instanceof Map) return earliestReviewMap.get(sku) ?? null;
      if (typeof earliestReviewMap === 'object') return earliestReviewMap[sku] ?? null;
      return null;
    };

    const seenSellerPairs = new Set();
    let replacedRunIds = [];
    this.db.exec('BEGIN');
    try {
      if (replaceSameDay) {
        const existingRuns = this.db
          .prepare(
            `SELECT run_id FROM snapshot_runs
             WHERE site = ?
               AND COALESCE(source_type, '') = COALESCE(?, '')
               AND COALESCE(target_key, '') = COALESCE(?, '')
               AND substr(captured_at_utc, 1, 10) = substr(?, 1, 10)`,
          )
          .all(siteConfig.site, sourceType ?? null, targetKey ?? null, capturedAt);
        replacedRunIds = existingRuns
          .map((row) => Number(row.run_id))
          .filter((id) => Number.isFinite(id));
        if (replacedRunIds.length) {
          const deleteRun = this.db.prepare('DELETE FROM snapshot_runs WHERE run_id = ?');
          for (const runId of replacedRunIds) {
            deleteRun.run(runId);
          }
        }
      }
      const runResult = insertRun.run(
        capturedAt,
        siteConfig.site,
        currency || siteConfig.currency || null,
        sourceType || null,
        targetKey || null,
        fulfillmentFilter || null,
        JSON.stringify(params || {}),
        numberOrNull(nbHits),
        numberOrNull(nbPages),
        numberOrNull(pagesFetched),
        rows.length,
        uniqueSkus.size,
        adCount,
      );
      const runId = Number(runResult.lastInsertRowid);

      for (const item of rows) {
        const sku = item?.sku || item?.catalog_sku || item?.offer_code;
        if (!sku) continue;
        const price = numberOrNull(item.price);
        const salePrice = numberOrNull(item.sale_price);
        const bestPrice = numberOrNull(item.best_price);
        const ratingCount = numberOrNull(item.rating_count);
        const stock = numberOrNull(item.stock);
        const bsrNumeric = numberOrNull(item.bsr_numeric);
        insertProduct.run(
          runId,
          capturedAt,
          siteConfig.site,
          sku,
          item.catalog_sku || null,
          item.sku_config || null,
          item.offer_code || null,
          numberOrNull(item.page),
          numberOrNull(item.rank_on_page),
          boolInt(item.is_sponsored),
          item.brand || null,
          item.name || null,
          price,
          salePrice,
          bestPrice,
          numberOrNull(item.discount_pct),
          item.currency || currency || siteConfig.currency || null,
          boolInt(item.is_express),
          item.fulfillment_type || null,
          item.delivery_eta || null,
          numberOrNull(item.rating_value),
          ratingCount !== null ? Math.trunc(ratingCount) : null,
          item.best_seller_rank || null,
          bsrNumeric !== null ? Math.trunc(bsrNumeric) : null,
          item.bsr_category || null,
          boolInt(item.is_bestseller),
          stock !== null ? Math.trunc(stock) : null,
          item.low_stock_nudge || null,
          item.seller_name || null,
          numberOrNull(item.seller_rating),
          numberOrNull(item.seller_positive_pct),
          item.seller_rating_count !== undefined && item.seller_rating_count !== null
            ? Math.trunc(Number(item.seller_rating_count))
            : null,
          numberOrNull(item.other_offers_count),
          item.deal_tag || null,
          item.badges_or_nudges
            ? typeof item.badges_or_nudges === 'string'
              ? JSON.stringify([item.badges_or_nudges])
              : JSON.stringify(item.badges_or_nudges)
            : null,
          item.product_url || null,
          item.image_url || null,
        );

        upsertFirstSeen.run(
          siteConfig.site,
          sku,
          capturedAt,
          capturedAt,
          getEarliestReview(sku),
          newArrivalWindow,
        );

        const sellerName = item.seller_name || null;
        if (sellerName && sellerName !== '(unknown)') {
          const pairKey = `${sku}||${sellerName}`;
          if (!seenSellerPairs.has(pairKey)) {
            seenSellerPairs.add(pairKey);
            const itemPrice = effectivePrice(item) ?? salePrice ?? price ?? bestPrice;
            upsertSeller.run(
              siteConfig.site,
              sku,
              sellerName,
              item.offer_code || null,
              item.fulfillment_type || null,
              capturedAt,
              capturedAt,
              itemPrice !== null && itemPrice !== undefined ? Number(itemPrice) : null,
              itemPrice !== null && itemPrice !== undefined ? Number(itemPrice) : null,
            );
          }
        }
      }
      this.db.exec('COMMIT');
      let firstSeenNewCount = 0;
      for (const sku of uniqueSkus) {
        if (!existingSet.has(sku)) firstSeenNewCount += 1;
      }
      return {
        runId,
        capturedAtUtc: capturedAt,
        rowCount: rows.length,
        uniqueSkuCount: uniqueSkus.size,
        adCount,
        firstSeenNewCount,
        replacedRunIds,
      };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback failure
      }
      throw err;
    }
  }

  listSnapshots({ site, targetKey, sourceType, limit = 20 } = {}) {
    const conditions = [];
    const params = [];
    if (site) {
      conditions.push('site = ?');
      params.push(resolveSite(site).site);
    }
    if (targetKey) {
      conditions.push('target_key = ?');
      params.push(targetKey);
    }
    if (sourceType) {
      conditions.push('source_type = ?');
      params.push(sourceType);
    }
    const limitNum = Number.isInteger(Number(limit)) && Number(limit) > 0 ? Number(limit) : 20;
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = this.db
      .prepare(
        `SELECT * FROM snapshot_runs ${where} ORDER BY captured_at_utc DESC, run_id DESC LIMIT ?`,
      )
      .all(...params, limitNum);
    return rows.map(mapRunRow);
  }

  #getRunById(runId) {
    return this.db.prepare('SELECT * FROM snapshot_runs WHERE run_id = ?').get(Number(runId));
  }

  diffSnapshots({ fromRunId, toRunId, site, targetKey, sourceType } = {}) {
    let fromRow = fromRunId !== undefined && fromRunId !== null ? this.#getRunById(fromRunId) : null;
    let toRow = toRunId !== undefined && toRunId !== null ? this.#getRunById(toRunId) : null;
    if ((fromRunId !== undefined && fromRunId !== null) && !fromRow) {
      throw new NoonToolError(ERROR_CODES.SNAPSHOT_NOT_FOUND, `Snapshot run ${fromRunId} not found.`);
    }
    if ((toRunId !== undefined && toRunId !== null) && !toRow) {
      throw new NoonToolError(ERROR_CODES.SNAPSHOT_NOT_FOUND, `Snapshot run ${toRunId} not found.`);
    }

    if (!toRow) {
      const conditions = [];
      const params = [];
      const effectiveSite = site || fromRow?.site;
      const effectiveTarget = targetKey || fromRow?.target_key;
      const effectiveSourceType = sourceType || fromRow?.source_type || null;
      if (effectiveSite) {
        conditions.push('site = ?');
        params.push(effectiveSite);
      }
      if (effectiveTarget) {
        conditions.push('target_key = ?');
        params.push(effectiveTarget);
      }
      if (effectiveSourceType) {
        conditions.push('source_type = ?');
        params.push(effectiveSourceType);
      }
      const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
      const rows = this.db
        .prepare(
          `SELECT * FROM snapshot_runs ${where} ORDER BY captured_at_utc DESC, run_id DESC LIMIT 2`,
        )
        .all(...params);
      if (rows.length < (fromRow ? 1 : 2)) {
        throw new NoonToolError(
          ERROR_CODES.SNAPSHOT_NOT_FOUND,
          'Not enough snapshot runs to diff. Save at least two snapshots for the same site and target.',
          'Run "noon snapshot save <slug-or-url> --site uae-en" twice.',
        );
      }
      if (!toRow) toRow = rows[0];
      if (!fromRow) fromRow = rows.find((r) => Number(r.run_id) < Number(toRow.run_id)) || rows[1];
    } else if (!fromRow) {
      const hasSourceType = toRow.source_type !== null && toRow.source_type !== undefined;
      const sourceClause = hasSourceType ? " AND COALESCE(source_type, '') = COALESCE(?, '')" : '';
      const lookupParams = [toRow.site, toRow.target_key];
      if (hasSourceType) lookupParams.push(toRow.source_type);
      lookupParams.push(toRow.captured_at_utc, toRow.captured_at_utc, toRow.run_id);
      const candidates = this.db
        .prepare(
          `SELECT * FROM snapshot_runs
           WHERE site = ? AND target_key = ?
             ${sourceClause}
             AND (captured_at_utc < ? OR (captured_at_utc = ? AND run_id < ?))
           ORDER BY captured_at_utc DESC, run_id DESC LIMIT 1`,
        )
        .all(...lookupParams);
      if (!candidates.length) {
        throw new NoonToolError(
          ERROR_CODES.SNAPSHOT_NOT_FOUND,
          `No earlier snapshot run found before run ${toRow.run_id} for ${toRow.site}/${toRow.target_key}.`,
        );
      }
      fromRow = candidates[0];
    }
    if (!fromRow || !toRow) {
      throw new NoonToolError(ERROR_CODES.SNAPSHOT_NOT_FOUND, 'Unable to resolve snapshot runs to diff.');
    }

    const fromRows = this.db
      .prepare('SELECT * FROM product_snapshots WHERE run_id = ? ORDER BY rank_on_page ASC, id ASC')
      .all(Number(fromRow.run_id));
    const toRows = this.db
      .prepare('SELECT * FROM product_snapshots WHERE run_id = ? ORDER BY rank_on_page ASC, id ASC')
      .all(Number(toRow.run_id));
    const fromMap = pickPrimarySnapshots(fromRows);
    const toMap = pickPrimarySnapshots(toRows);

    const newSkus = [];
    const droppedSkus = [];
    const priceChanges = [];
    const bsrMovers = [];
    const ratingVelocity = [];
    const stockChanges = [];
    const sellerBuyBoxSwitches = [];

    const fromMs = Date.parse(fromRow.captured_at_utc);
    const toMs = Date.parse(toRow.captured_at_utc);
    const daysBetween = Number.isFinite(fromMs) && Number.isFinite(toMs) ? (toMs - fromMs) / 86400000 : null;
    const comparabilityWarnings = [];
    if (daysBetween !== null && daysBetween < 0.04) {
      comparabilityWarnings.push(
        'Snapshots are less than 1 hour apart (same-day diff); velocity and rank deltas may be noisy.',
      );
    }
    if (
      fromRow.pages_fetched !== null &&
      toRow.pages_fetched !== null &&
      fromRow.pages_fetched !== undefined &&
      toRow.pages_fetched !== undefined &&
      Number(fromRow.pages_fetched) !== Number(toRow.pages_fetched)
    ) {
      comparabilityWarnings.push(
        `Different page depth (from=${fromRow.pages_fetched} pages vs to=${toRow.pages_fetched} pages); newSkus/droppedSkus counts are not directly comparable.`,
      );
    }
    if ((fromRow.fulfillment_filter || 'all') !== (toRow.fulfillment_filter || 'all')) {
      comparabilityWarnings.push(
        `Different fulfillment filter (from=${fromRow.fulfillment_filter || 'all'} vs to=${toRow.fulfillment_filter || 'all'}).`,
      );
    }
    const comparable = comparabilityWarnings.length === 0;
    const cutoff90 = isoMinusDays(toRow.captured_at_utc, 90);

    for (const [sku, row] of toMap.entries()) {
      if (!fromMap.has(sku)) {
        newSkus.push({
          sku,
          name: row.name,
          brand: row.brand,
          price: priceOfRow(row),
          sale_price: row.sale_price,
          bsr_numeric: row.bsr_numeric,
          rating_count: row.rating_count,
          seller_name: row.seller_name,
          page: row.page,
          rank_on_page: row.rank_on_page,
        });
      }
    }
    for (const [sku, row] of fromMap.entries()) {
      if (!toMap.has(sku)) {
        droppedSkus.push({
          sku,
          name: row.name,
          brand: row.brand,
          price: priceOfRow(row),
          sale_price: row.sale_price,
          bsr_numeric: row.bsr_numeric,
          rating_count: row.rating_count,
          seller_name: row.seller_name,
          page: row.page,
          rank_on_page: row.rank_on_page,
        });
      }
    }

    const sellerSightingsQuery = this.db.prepare(
      `SELECT * FROM sku_seller_sightings
       WHERE site = ? AND sku = ? AND last_seen_utc >= ?
       ORDER BY first_seen_utc ASC`,
    );

    for (const [sku, toRowItem] of toMap.entries()) {
      const fromRowItem = fromMap.get(sku);
      if (!fromRowItem) continue;
      const fromPrice = priceOfRow(fromRowItem);
      const toPrice = priceOfRow(toRowItem);
      if (fromPrice !== toPrice && (fromPrice !== null || toPrice !== null)) {
        const delta = fromPrice !== null && toPrice !== null ? toPrice - fromPrice : null;
        priceChanges.push({
          sku,
          name: toRowItem.name || fromRowItem.name,
          fromPrice,
          toPrice,
          delta,
          deltaPct:
            delta !== null && fromPrice ? Math.round((delta / fromPrice) * 10000) / 100 : null,
          currency: toRowItem.currency || toRow.currency,
        });
      }

      if (
        fromRowItem.bsr_numeric !== null &&
        toRowItem.bsr_numeric !== null &&
        fromRowItem.bsr_numeric !== toRowItem.bsr_numeric
      ) {
        const delta = toRowItem.bsr_numeric - fromRowItem.bsr_numeric;
        bsrMovers.push({
          sku,
          name: toRowItem.name || fromRowItem.name,
          fromBsr: fromRowItem.bsr_numeric,
          toBsr: toRowItem.bsr_numeric,
          delta,
          improved: delta < 0,
          direction: delta < 0 ? 'up' : 'down',
        });
      }

      const fromCount = fromRowItem.rating_count;
      const toCount = toRowItem.rating_count;
      const countDelta =
        fromCount !== null && toCount !== null && fromCount !== undefined && toCount !== undefined
          ? toCount - fromCount
          : null;
      const ratingDelta =
        fromRowItem.rating_value !== null &&
        toRowItem.rating_value !== null &&
        fromRowItem.rating_value !== undefined &&
        toRowItem.rating_value !== undefined
          ? Math.round((toRowItem.rating_value - fromRowItem.rating_value) * 1000) / 1000
          : null;
      if ((countDelta !== null && countDelta !== 0) || (ratingDelta !== null && ratingDelta !== 0)) {
        ratingVelocity.push({
          sku,
          name: toRowItem.name || fromRowItem.name,
          fromRatingCount: fromCount,
          toRatingCount: toCount,
          deltaCount: countDelta,
          fromRatingValue: fromRowItem.rating_value,
          toRatingValue: toRowItem.rating_value,
          deltaRatingValue: ratingDelta,
          daysBetween,
          reviewsPerDay:
            countDelta !== null && daysBetween !== null && daysBetween > 0
              ? Math.round((countDelta / daysBetween) * 100) / 100
              : null,
        });
      }

      if (fromRowItem.stock !== toRowItem.stock) {
        stockChanges.push({
          sku,
          name: toRowItem.name || fromRowItem.name,
          fromStock: fromRowItem.stock,
          toStock: toRowItem.stock,
          deltaStock:
            fromRowItem.stock !== null && toRowItem.stock !== null
              ? toRowItem.stock - fromRowItem.stock
              : null,
        });
      }

      const fromSeller = fromRowItem.seller_name || null;
      const toSeller = toRowItem.seller_name || null;
      if (fromSeller !== toSeller) {
        const sightings = sellerSightingsQuery.all(toRow.site, sku, cutoff90);
        sellerBuyBoxSwitches.push({
          sku,
          name: toRowItem.name || fromRowItem.name,
          fromSeller,
          toSeller,
          sellerCount90d: sightings.length,
          uniqueSellerCount90d: sightings.length,
          sellers90d: sightings.map((s) => s.seller_name),
        });
      }
    }

    bsrMovers.sort((a, b) => a.delta - b.delta);
    priceChanges.sort((a, b) => Math.abs(b.delta ?? 0) - Math.abs(a.delta ?? 0));

    const fromRun = mapRunRow(fromRow);
    const toRun = mapRunRow(toRow);
    return {
      site: toRow.site,
      targetKey: toRow.target_key,
      sourceType: toRow.source_type || null,
      fromRun,
      toRun,
      fromRunId: Number(fromRow.run_id),
      toRunId: Number(toRow.run_id),
      daysBetween,
      comparable,
      comparabilityWarnings,
      newSkus,
      droppedSkus,
      priceChanges,
      bsrMovers,
      ratingVelocity,
      stockChanges,
      sellerBuyBoxSwitches,
      summary: {
        fromRunId: Number(fromRow.run_id),
        toRunId: Number(toRow.run_id),
        newSkuCount: newSkus.length,
        droppedSkuCount: droppedSkus.length,
        priceChangeCount: priceChanges.length,
        bsrMoverCount: bsrMovers.length,
        ratingVelocityCount: ratingVelocity.length,
        stockChangeCount: stockChanges.length,
        sellerBuyBoxSwitchCount: sellerBuyBoxSwitches.length,
        comparable,
        comparabilityWarnings,
      },
    };
  }

  getSkuHistory({ site, sku, days = 90 } = {}) {
    const siteConfig = resolveSite(site);
    const skuValue = String(sku ?? '').trim();
    if (!skuValue) {
      throw new NoonToolError(ERROR_CODES.INVALID_ARGS, 'SKU is required for snapshot history.');
    }
    const daysNum = Number(days) > 0 ? Number(days) : 90;
    const latestRow = this.db
      .prepare(
        `SELECT MAX(captured_at_utc) AS latest FROM product_snapshots WHERE site = ? AND sku = ?`,
      )
      .get(siteConfig.site, skuValue);
    const anchor = latestRow?.latest || new Date().toISOString();
    const cutoff = isoMinusDays(anchor, daysNum);

    const snapshotRows = this.db
      .prepare(
        `SELECT * FROM product_snapshots
         WHERE site = ? AND sku = ? AND captured_at_utc >= ?
         ORDER BY captured_at_utc ASC, run_id ASC, id ASC`,
      )
      .all(siteConfig.site, skuValue, cutoff);
    // Deduplicate by run (prefer organic listing) while keeping chronological order.
    const byRun = new Map();
    for (const row of snapshotRows) {
      const key = `${row.run_id}`;
      const existing = byRun.get(key);
      if (!existing) {
        byRun.set(key, row);
      } else if (existing.is_sponsored && !row.is_sponsored) {
        byRun.set(key, row);
      }
    }
    const snaps = Array.from(byRun.values());
    const snapshots = snaps.map((row, index) =>
      mapSnapshotRow(row, index + 1),
    );

    const firstSeenRow = this.db
      .prepare('SELECT * FROM sku_first_seen WHERE site = ? AND sku = ?')
      .get(siteConfig.site, skuValue);
    const firstSeen = firstSeenRow
      ? {
          site: firstSeenRow.site,
          sku: firstSeenRow.sku,
          firstSeenUtc: firstSeenRow.first_seen_utc,
          first_seen_utc: firstSeenRow.first_seen_utc,
          lastSeenUtc: firstSeenRow.last_seen_utc,
          last_seen_utc: firstSeenRow.last_seen_utc,
          earliestReviewUtc: firstSeenRow.earliest_review_utc,
          earliest_review_utc: firstSeenRow.earliest_review_utc,
          newArrivalWindow: firstSeenRow.new_arrival_window,
          new_arrival_window: firstSeenRow.new_arrival_window,
        }
      : null;

    const sellerRows = this.db
      .prepare(
        `SELECT * FROM sku_seller_sightings
         WHERE site = ? AND sku = ? AND last_seen_utc >= ?
         ORDER BY first_seen_utc ASC`,
      )
      .all(siteConfig.site, skuValue, cutoff);
    const sellerSightings = sellerRows.map((row) => ({
      sellerName: row.seller_name,
      seller_name: row.seller_name,
      offerCode: row.offer_code,
      offer_code: row.offer_code,
      fulfillmentType: row.fulfillment_type,
      fulfillment_type: row.fulfillment_type,
      firstSeenUtc: row.first_seen_utc,
      first_seen_utc: row.first_seen_utc,
      lastSeenUtc: row.last_seen_utc,
      last_seen_utc: row.last_seen_utc,
      sightingCount: row.sighting_count,
      sighting_count: row.sighting_count,
      minPrice: row.min_price,
      min_price: row.min_price,
      maxPrice: row.max_price,
      max_price: row.max_price,
    }));

    return {
      site: siteConfig.site,
      sku: skuValue,
      days: daysNum,
      anchorUtc: anchor,
      cutoffUtc: cutoff,
      snapshotCount: snapshots.length,
      snapshots,
      firstSeen,
      earliestReviewDate: firstSeen?.earliestReviewUtc || null,
      sellerSightings,
      uniqueSellerCount: sellerSightings.length,
    };
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.close();
    } catch {
      // ignore
    }
  }
}
