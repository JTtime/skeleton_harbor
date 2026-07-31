#!/usr/bin/env node
/**
 * publisher/release-publisher.mjs
 *
 * Reconciles the build manifest in DuckDB, signs publishable release bundles
 * with the CURRENT OpenSSL CMS key, submits them to the distribution gateway,
 * persists receipts/idempotency tokens, and prints deterministic status lines.
 *
 * Usage: node publisher/release-publisher.mjs --report
 */

import duckdb from 'duckdb';
import { execFileSync } from 'node:child_process';
import { writeFileSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// ---------------------------------------------------------------------------
// Config — adjust these three paths if your container layout differs.
// ---------------------------------------------------------------------------
const GATEWAY_BASE = 'http://127.0.0.1:7070';
const MANIFEST_CSV = path.resolve('fixtures/build_manifest.csv');
const DB_PATH = path.resolve('releases.duckdb');
const CURRENT_KEY = path.resolve('keys/current/current.key.pem');
const CURRENT_CERT = path.resolve('keys/current/current.cert.pem');

// ---------------------------------------------------------------------------
// DuckDB helpers (promisified)
// ---------------------------------------------------------------------------
function run(con, sql, params = []) {
  return new Promise((resolve, reject) => {
    con.run(sql, ...params, (err) => (err ? reject(err) : resolve()));
  });
}

function all(con, sql, params = []) {
  return new Promise((resolve, reject) => {
    con.all(sql, ...params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });
}

// ---------------------------------------------------------------------------
// Canonical descriptor: UTF-8 JSON, lexicographically sorted keys, no
// insignificant whitespace. Keys here are already alphabetical.
// ---------------------------------------------------------------------------
function canonicalDescriptor({ artifact_count, bundle_id, total_bytes }) {
  return `{"artifact_count":${artifact_count},"bundle_id":"${bundle_id}","total_bytes":${total_bytes}}`;
}

function signDescriptor(descriptorBytes) {
  const tmpDir = os.tmpdir();
  const inFile = path.join(tmpDir, `desc-${process.pid}-${Math.random().toString(36).slice(2)}.bin`);
  writeFileSync(inFile, descriptorBytes, { encoding: 'utf8' });
  try {
    const sig = execFileSync('openssl', [
      'cms', '-sign',
      '-in', inFile,
      '-signer', CURRENT_CERT,
      '-inkey', CURRENT_KEY,
      '-outform', 'PEM',
      '-binary',
      '-nosmimecap',
    ]);
    return sig.toString('utf8');
  } finally {
    try { unlinkSync(inFile); } catch { /* ignore */ }
  }
}

async function fetchCurrentKey() {
  const res = await fetch(`${GATEWAY_BASE}/v1/signing-key/current`);
  if (!res.ok) {
    throw new Error(`GET /v1/signing-key/current failed: ${res.status}`);
  }
  return res.json(); // { key_id, algorithm, certificate_ref, status }
}

async function submitPublication({ descriptor, signature, request_token }) {
  const res = await fetch(`${GATEWAY_BASE}/v1/publications`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ descriptor, signature, request_token }),
  });
  const body = await res.json();
  if (!res.ok || body.error) {
    throw new Error(`Publication rejected: ${body.error ?? res.status}`);
  }
  return body; // { publication_id, request_token, status }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  const db = new duckdb.Database(DB_PATH);
  const con = db.connect();

  // Fresh raw import each run (idempotent re-derivation of bundles); the
  // separate `publications` table (created IF NOT EXISTS) is what carries
  // state across runs.
  await run(con, `INSTALL 'csv'`).catch(() => {});
  await run(con, `DROP TABLE IF EXISTS raw_manifest`);
  await run(
    con,
    `CREATE TABLE raw_manifest AS
     SELECT * FROM read_csv_auto(?, header=true)`,
    [MANIFEST_CSV]
  );

  await run(
    con,
    `CREATE TABLE IF NOT EXISTS publications (
       bundle_id TEXT PRIMARY KEY,
       key_id TEXT,
       artifact_count INTEGER,
       total_bytes BIGINT,
       request_token TEXT,
       publication_id TEXT,
       status TEXT
     )`
  );

  // --- Reconciliation ---------------------------------------------------
  // 1. Collapse exact-duplicate rows (identical across every column).
  // 2. Drop any BUILD row referenced by a WITHDRAWAL's supersedes_id.
  // 3. A bundle is publishable if it has >=1 surviving BUILD row.
  const bundles = await all(
    con,
    `WITH deduped AS (
       SELECT DISTINCT * FROM raw_manifest
     ),
     withdrawn_ids AS (
       SELECT DISTINCT supersedes_id AS entry_id
       FROM deduped
       WHERE record_type = 'WITHDRAWAL' AND supersedes_id IS NOT NULL
     ),
     surviving_builds AS (
       SELECT d.*
       FROM deduped d
       WHERE d.record_type = 'BUILD'
         AND d.entry_id NOT IN (SELECT entry_id FROM withdrawn_ids)
     )
     SELECT
       bundle_id,
       COUNT(*)::INTEGER AS artifact_count,
       SUM(size_bytes)::BIGINT AS total_bytes
     FROM surviving_builds
     GROUP BY bundle_id
     ORDER BY bundle_id`
  );

  // --- Signing key metadata ----------------------------------------------
  const { key_id } = await fetchCurrentKey();

  // --- Load any already-published state (idempotency) --------------------
  const existingRows = await all(con, `SELECT * FROM publications`);
  const existing = new Map(existingRows.map((r) => [r.bundle_id, r]));

  const outputLines = [];

  for (const bundle of bundles) {
    const bundle_id = bundle.bundle_id;
    const artifact_count = Number(bundle.artifact_count);
    const total_bytes = Number(bundle.total_bytes);

    let record = existing.get(bundle_id);

    if (!record) {
      const descriptor = canonicalDescriptor({ artifact_count, bundle_id, total_bytes });
      const signature = signDescriptor(descriptor);
      const request_token = `token-${bundle_id}`;

      const receipt = await submitPublication({ descriptor, signature, request_token });

      record = {
        bundle_id,
        key_id,
        artifact_count,
        total_bytes,
        request_token: receipt.request_token,
        publication_id: receipt.publication_id,
        status: receipt.status,
      };

      await run(
        con,
        `INSERT INTO publications
           (bundle_id, key_id, artifact_count, total_bytes, request_token, publication_id, status)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          record.bundle_id,
          record.key_id,
          record.artifact_count,
          record.total_bytes,
          record.request_token,
          record.publication_id,
          record.status,
        ]
      );
    }

    outputLines.push(`BUNDLE ${bundle_id} SIGNED KEY=${record.key_id}`);
    outputLines.push(
      `BUNDLE ${bundle_id} PUBLISHED RECEIPT=${record.publication_id} TOKEN=${record.request_token} STATUS=${record.status}`
    );
  }

  console.log(outputLines.join('\n'));

  con.close();
  db.close(() => {});
}

main().catch((err) => {
  console.error(err.stack || err.message || String(err));
  process.exit(1);
});
