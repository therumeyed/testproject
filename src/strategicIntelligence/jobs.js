// In-process job queue for Strategic Intelligence investigations. This is
// deliberately simple (no separate worker process, no external queue
// broker): expected volume is low (admin-triggered research jobs, not a
// per-request workload), and keeping it in-process means it shares nothing
// with -- and so cannot interfere with -- the existing dashboards, crawl
// uploads, or the automated mention-collection cron job, which don't touch
// this module at all.
//
// A fixed concurrency limit bounds how many investigations run at once
// (each one makes several real Anthropic API calls); anything past the
// limit waits in a pending queue rather than firing immediately.
const { runInvestigation } = require('./orchestrator');
const siDb = require('./db');

const MAX_CONCURRENT = Number(process.env.STRATEGIC_INTELLIGENCE_MAX_CONCURRENT) || 2;

let runningCount = 0;
const pending = []; // investigation ids waiting for a free slot

function pump() {
  while (runningCount < MAX_CONCURRENT && pending.length > 0) {
    const id = pending.shift();
    runningCount += 1;
    runInvestigation(id)
      .catch((err) => siDb.markFailed(id, err && err.message ? err.message : String(err)))
      .finally(() => {
        runningCount -= 1;
        pump();
      });
  }
}

// Enqueues an already-created ('queued' status) investigation row. Safe to
// call from the route handler without awaiting -- the HTTP response
// returns immediately with the queued investigation; progress is polled
// via GET.
function schedule(investigationId) {
  pending.push(investigationId);
  pump();
}

// Cancellation: if the job hasn't started yet, drop it from the pending
// queue and mark it cancelled directly (no API call ever made). If it's
// already running, flag cancel_requested -- the orchestrator checks this
// between tool calls/turns and stops at the next safe point.
async function cancel(investigationId) {
  const idx = pending.indexOf(investigationId);
  if (idx !== -1) {
    pending.splice(idx, 1);
    await siDb.markCancelled(investigationId);
    return;
  }
  await siDb.markCancelRequested(investigationId);
}

// Safe retry: never mutates the original (failed/cancelled) row -- creates
// a brand-new investigation with the same request parameters and
// schedules it, so the original stays intact for audit/history.
async function retry(investigationId, createdBy) {
  const original = await siDb.getInvestigation(investigationId);
  if (!original) throw new Error('investigation not found');
  if (!['failed', 'cancelled'].includes(original.status)) {
    throw new Error(`can only retry a failed or cancelled investigation (current status: ${original.status})`);
  }
  const fresh = await siDb.createInvestigation({
    topic: original.topic,
    businessArea: original.business_area,
    dataSources: original.data_sources,
    reportingPeriod: original.reporting_period,
    depth: original.depth,
    additionalInstructions: original.additional_instructions,
    createdBy: createdBy || original.created_by
  });
  schedule(fresh.id);
  return fresh;
}

function getQueueDepth() {
  return { running: runningCount, pending: pending.length, maxConcurrent: MAX_CONCURRENT };
}

module.exports = { schedule, cancel, retry, getQueueDepth };
