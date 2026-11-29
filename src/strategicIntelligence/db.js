// Strategic Intelligence (V4): Topic Intelligence investigations. Its own
// schema in the same database as Website/Search Intelligence
// (AIRPORT_INTEL_DATABASE_URL) -- reuses that pool rather than opening a
// third connection, and is deliberately independent of the mentions
// database: this module never touches DATABASE_URL, so a bug here can't
// affect mentions ingestion/classification or the existing dashboards.
//
// Two tables:
//  - investigations: one row per research job -- the request, its job
//    status (queued/running/completed/failed/cancelled), its separate
//    human-review lifecycle (draft/under_review/published/archived), the
//    immutable AI-generated report, an optional human-edit overlay kept
//    strictly separate from it, and usage/cost accounting.
//  - investigation_events: an append-only log of every tool call and tool
//    result made during a run. This log IS the evidence ledger -- the
//    final report cites findings back to specific event ids
//    ("evidenceIds"), and those ids are validated against this table
//    before a report is considered final (see orchestrator.js).
const { pool } = require('../airportSearch/db');

const DEPTHS = ['quick', 'deep'];
const JOB_STATUSES = ['queued', 'running', 'completed', 'failed', 'cancelled'];
const LIFECYCLE_STATUSES = ['draft', 'under_review', 'published', 'archived'];
const EVENT_TYPES = ['tool_call', 'tool_result', 'assistant_text', 'status_change'];

async function initSchema() {
  await pool.query(`
    CREATE SCHEMA IF NOT EXISTS strategic_intelligence;

    CREATE TABLE IF NOT EXISTS strategic_intelligence.investigations (
      id SERIAL PRIMARY KEY,
      topic TEXT NOT NULL,
      business_area TEXT,
      data_sources TEXT[] NOT NULL DEFAULT ARRAY['mentions','website','search']::TEXT[],
      reporting_period JSONB,
      depth TEXT NOT NULL CHECK (depth IN ('quick','deep')),
      additional_instructions TEXT,

      status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','completed','failed','cancelled')),
      cancel_requested BOOLEAN NOT NULL DEFAULT false,
      error_message TEXT,

      -- Model/prompt/dataset provenance -- lets a later audit or
      -- regression check answer "which model, which prompt revision,
      -- which crawl/GSC generation produced this report" without having
      -- to guess from timestamps.
      model TEXT,
      prompt_version TEXT,
      dataset_refs JSONB,

      -- Usage/cost accounting, accumulated across every turn of the loop.
      tool_call_count INTEGER NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
      estimated_cost_usd NUMERIC(10,4) NOT NULL DEFAULT 0,
      duration_ms INTEGER,

      -- The AI's own output, never mutated after the run completes. Human
      -- review lives entirely in the separate edited_report/approved_finding_ids
      -- columns so the original evidence and findings are always
      -- recoverable regardless of what an admin later changes.
      ai_report JSONB,
      edited_report JSONB,
      edited_by TEXT,
      edited_at TIMESTAMPTZ,
      approved_finding_ids JSONB,

      lifecycle_status TEXT NOT NULL DEFAULT 'draft' CHECK (lifecycle_status IN ('draft','under_review','published','archived')),
      published_at TIMESTAMPTZ,
      archived_at TIMESTAMPTZ,

      created_by TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      started_at TIMESTAMPTZ,
      finished_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS idx_si_investigations_status ON strategic_intelligence.investigations(status);
    CREATE INDEX IF NOT EXISTS idx_si_investigations_lifecycle ON strategic_intelligence.investigations(lifecycle_status);
    CREATE INDEX IF NOT EXISTS idx_si_investigations_created ON strategic_intelligence.investigations(created_at);

    CREATE TABLE IF NOT EXISTS strategic_intelligence.investigation_events (
      id SERIAL PRIMARY KEY,
      investigation_id INTEGER NOT NULL REFERENCES strategic_intelligence.investigations(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      type TEXT NOT NULL CHECK (type IN ('tool_call','tool_result','assistant_text','status_change')),
      tool_name TEXT,
      payload JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE(investigation_id, seq)
    );
    CREATE INDEX IF NOT EXISTS idx_si_events_investigation ON strategic_intelligence.investigation_events(investigation_id);
  `);
}

async function createInvestigation({ topic, businessArea, dataSources, reportingPeriod, depth, additionalInstructions, createdBy }) {
  const { rows } = await pool.query(
    `INSERT INTO strategic_intelligence.investigations
       (topic, business_area, data_sources, reporting_period, depth, additional_instructions, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING *`,
    [topic, businessArea || null, dataSources, reportingPeriod ? JSON.stringify(reportingPeriod) : null, depth, additionalInstructions || null, createdBy || null]
  );
  return rows[0];
}

async function getInvestigation(id) {
  const { rows } = await pool.query(`SELECT * FROM strategic_intelligence.investigations WHERE id = $1`, [id]);
  return rows[0] || null;
}

// clientVisible=true (the client role) only ever sees published reports --
// enforced here, at the one place every listing/detail read goes through,
// not left to each route to remember.
async function listInvestigations({ clientVisible = false, q = null, limit = 100 } = {}) {
  const conditions = [];
  const params = [];
  if (clientVisible) conditions.push(`lifecycle_status = 'published'`);
  if (q) {
    params.push(`%${q}%`);
    conditions.push(`(topic ILIKE $${params.length} OR business_area ILIKE $${params.length})`);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  params.push(limit);
  const { rows } = await pool.query(
    `SELECT id, topic, business_area, data_sources, reporting_period, depth, status, lifecycle_status,
            model, tool_call_count, input_tokens, output_tokens, estimated_cost_usd, duration_ms,
            created_at, started_at, finished_at, published_at, archived_at, error_message
     FROM strategic_intelligence.investigations
     ${where}
     ORDER BY created_at DESC
     LIMIT $${params.length}`,
    params
  );
  return rows;
}

async function markRunning(id) {
  await pool.query(
    `UPDATE strategic_intelligence.investigations SET status = 'running', started_at = now() WHERE id = $1`,
    [id]
  );
}

async function markCancelRequested(id) {
  await pool.query(`UPDATE strategic_intelligence.investigations SET cancel_requested = true WHERE id = $1 AND status IN ('queued','running')`, [id]);
}

async function isCancelRequested(id) {
  const { rows } = await pool.query(`SELECT cancel_requested FROM strategic_intelligence.investigations WHERE id = $1`, [id]);
  return !!rows[0]?.cancel_requested;
}

async function recordUsage(id, { toolCallCount, inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens, estimatedCostUsd }) {
  await pool.query(
    `UPDATE strategic_intelligence.investigations
     SET tool_call_count = $2, input_tokens = $3, output_tokens = $4,
         cache_read_tokens = $5, cache_creation_tokens = $6, estimated_cost_usd = $7
     WHERE id = $1`,
    [id, toolCallCount, inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens, estimatedCostUsd]
  );
}

async function markCompleted(id, { aiReport, model, promptVersion, datasetRefs, durationMs }) {
  await pool.query(
    `UPDATE strategic_intelligence.investigations
     SET status = 'completed', ai_report = $2, model = $3, prompt_version = $4, dataset_refs = $5,
         duration_ms = $6, finished_at = now()
     WHERE id = $1`,
    [id, JSON.stringify(aiReport), model, promptVersion, JSON.stringify(datasetRefs || {}), durationMs]
  );
}

async function markFailed(id, errorMessage) {
  await pool.query(
    `UPDATE strategic_intelligence.investigations SET status = 'failed', error_message = $2, finished_at = now() WHERE id = $1`,
    [id, String(errorMessage).slice(0, 4000)]
  );
}

async function markCancelled(id) {
  await pool.query(
    `UPDATE strategic_intelligence.investigations SET status = 'cancelled', finished_at = now() WHERE id = $1`,
    [id]
  );
}

// Append-only -- `seq` is assigned by the caller (the orchestrator keeps a
// running counter per investigation) so event order is explicit and
// reconstructable even if rows arrive slightly out of wall-clock order.
async function appendEvent(investigationId, seq, type, { toolName = null, payload = null } = {}) {
  const { rows } = await pool.query(
    `INSERT INTO strategic_intelligence.investigation_events (investigation_id, seq, type, tool_name, payload)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id`,
    [investigationId, seq, type, toolName, payload != null ? JSON.stringify(payload) : null]
  );
  return rows[0].id;
}

async function listEvents(investigationId) {
  const { rows } = await pool.query(
    `SELECT id, seq, type, tool_name, payload, created_at FROM strategic_intelligence.investigation_events
     WHERE investigation_id = $1 ORDER BY seq ASC`,
    [investigationId]
  );
  return rows;
}

// Confirms a set of evidenceIds are real tool_result events belonging to
// THIS investigation -- the structural half of "validate every numerical
// claim and evidence reference before finalising reports" (the orchestrator
// does the other half: flagging findings that cite none at all).
async function validateEvidenceIds(investigationId, evidenceIds) {
  const ids = [...new Set((evidenceIds || []).filter((x) => Number.isInteger(x)))];
  if (ids.length === 0) return { valid: [], invalid: [] };
  const { rows } = await pool.query(
    `SELECT id FROM strategic_intelligence.investigation_events
     WHERE investigation_id = $1 AND type = 'tool_result' AND id = ANY($2::int[])`,
    [investigationId, ids]
  );
  const validSet = new Set(rows.map((r) => r.id));
  return {
    valid: ids.filter((id) => validSet.has(id)),
    invalid: ids.filter((id) => !validSet.has(id))
  };
}

async function saveHumanEdits(id, { editedReport, editedBy, approvedFindingIds }) {
  await pool.query(
    `UPDATE strategic_intelligence.investigations
     SET edited_report = $2, edited_by = $3, edited_at = now(), approved_finding_ids = $4
     WHERE id = $1`,
    [id, editedReport != null ? JSON.stringify(editedReport) : null, editedBy || null, approvedFindingIds != null ? JSON.stringify(approvedFindingIds) : null]
  );
}

async function setLifecycle(id, lifecycleStatus) {
  if (!LIFECYCLE_STATUSES.includes(lifecycleStatus)) throw new Error(`invalid lifecycle status: ${lifecycleStatus}`);
  const extra = lifecycleStatus === 'published' ? ', published_at = now()' : lifecycleStatus === 'archived' ? ', archived_at = now()' : '';
  await pool.query(
    `UPDATE strategic_intelligence.investigations SET lifecycle_status = $2 ${extra} WHERE id = $1`,
    [id, lifecycleStatus]
  );
}

module.exports = {
  DEPTHS, JOB_STATUSES, LIFECYCLE_STATUSES, EVENT_TYPES,
  initSchema,
  createInvestigation, getInvestigation, listInvestigations,
  markRunning, markCancelRequested, isCancelRequested, recordUsage, markCompleted, markFailed, markCancelled,
  appendEvent, listEvents, validateEvidenceIds,
  saveHumanEdits, setLifecycle
};
