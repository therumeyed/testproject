// Access-control regression: confirms every data-bearing API route and
// every admin action enforces its auth tier server-side, not just in the
// frontend. Exercises three identities against a real running server: no
// token at all, a valid client token, and a valid admin token. A client
// token must open every read/export API but must never pass an admin-only
// check; an admin token must pass both. Gated on TEST_DATABASE_URL and
// TEST_AIRPORT_INTEL_DATABASE_URL, same convention as the other DB-backed
// end-to-end suites, so `npm test` can never touch a real database.
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const TEST_AIRPORT_INTEL_DATABASE_URL = process.env.TEST_AIRPORT_INTEL_DATABASE_URL;
const skip = (!TEST_DATABASE_URL || !TEST_AIRPORT_INTEL_DATABASE_URL)
  ? 'set TEST_DATABASE_URL and TEST_AIRPORT_INTEL_DATABASE_URL to scratch databases to run this suite'
  : false;
const PORT = process.env.ACCESS_CONTROL_TEST_PORT || 3993;
const BASE = `http://localhost:${PORT}`;
const CLIENT_TOKEN = 'test-client-token';
const ADMIN_TOKEN = 'test-admin-token';
const CLIENT_PASSWORD = 'test-client-password';
const SESSION_SECRET = 'test-session-secret';

const CLIENT_ROUTES = [
  '/api/mentions', '/api/mentions/export', '/api/analytics', '/api/word-cloud', '/api/trends',
  '/api/airport-search/search', '/api/airport-search/architecture', '/api/airport-search/inventory',
  '/api/search-intelligence/overview', '/api/search-intelligence/keywords', '/api/search-intelligence/pages',
  '/api/search-intelligence/url-matching-report', '/api/strategic-intelligence/investigations'
];
const ADMIN_ROUTES_GET = [
  '/admin/airport-search/crawls', '/admin/gsc/datasets', '/admin/strategic-intelligence/investigations', '/admin/strategic-intelligence/suggested-topics',
  '/admin/airport-search/export', '/admin/search-intelligence/export', '/admin/strategic-intelligence/export'
];

describe('access control across every tier (DB-backed, real server)', { skip }, () => {
  let serverProcess;

  before(async () => {
    serverProcess = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], {
      env: {
        ...process.env,
        DATABASE_URL: TEST_DATABASE_URL,
        AIRPORT_INTEL_DATABASE_URL: TEST_AIRPORT_INTEL_DATABASE_URL,
        PORT: String(PORT),
        CLIENT_TOKEN,
        ADMIN_TOKEN,
        CLIENT_PASSWORD,
        SESSION_SECRET
      },
      stdio: 'ignore'
    });
    for (let i = 0; i < 50; i++) {
      try {
        const res = await fetch(`${BASE}/health`);
        if (res.ok) return;
      } catch {
        // not up yet
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error('server did not come up in time');
  });

  after(() => serverProcess.kill());

  test('/health needs no token', async () => {
    assert.equal((await fetch(`${BASE}/health`)).status, 200);
  });

  test('/auth/login rejects a missing token and an unknown token', async () => {
    assert.equal((await fetch(`${BASE}/auth/login`, { method: 'POST' })).status, 403);
    assert.equal(
      (await fetch(`${BASE}/auth/login`, { method: 'POST', headers: { Authorization: 'Bearer nonsense' } })).status,
      403
    );
  });

  test('/auth/login reports role "client" for the client token and "admin" for the admin token', async () => {
    const clientRes = await fetch(`${BASE}/auth/login`, { method: 'POST', headers: { Authorization: `Bearer ${CLIENT_TOKEN}` } });
    assert.equal(clientRes.status, 200);
    assert.equal((await clientRes.json()).role, 'client');

    const adminRes = await fetch(`${BASE}/auth/login`, { method: 'POST', headers: { Authorization: `Bearer ${ADMIN_TOKEN}` } });
    assert.equal(adminRes.status, 200);
    assert.equal((await adminRes.json()).role, 'admin');
  });

  test('every client-tier route is 403 with no Authorization header', async () => {
    for (const route of CLIENT_ROUTES) {
      assert.equal((await fetch(`${BASE}${route}`)).status, 403, `${route} should be 403 unauthenticated`);
    }
  });

  test('every client-tier route is 403 with a garbage token', async () => {
    for (const route of CLIENT_ROUTES) {
      const res = await fetch(`${BASE}${route}`, { headers: { Authorization: 'Bearer not-a-real-token' } });
      assert.equal(res.status, 403, `${route} should be 403 with a bad token`);
    }
  });

  test('every client-tier route is reachable (not 403) with a valid client token', async () => {
    for (const route of CLIENT_ROUTES) {
      const res = await fetch(`${BASE}${route}`, { headers: { Authorization: `Bearer ${CLIENT_TOKEN}` } });
      assert.notEqual(res.status, 403, `${route} should not be 403 for a client token`);
    }
  });

  test('every client-tier route is also reachable with a valid admin token', async () => {
    for (const route of CLIENT_ROUTES) {
      const res = await fetch(`${BASE}${route}`, { headers: { Authorization: `Bearer ${ADMIN_TOKEN}` } });
      assert.notEqual(res.status, 403, `${route} should not be 403 for an admin token`);
    }
  });

  test('admin-tier GET routes are 403 for an unauthenticated caller', async () => {
    for (const route of ADMIN_ROUTES_GET) {
      assert.equal((await fetch(`${BASE}${route}`)).status, 403);
    }
  });

  test('admin-tier GET routes reject a valid client token -- clients must never reach admin actions', async () => {
    for (const route of ADMIN_ROUTES_GET) {
      const res = await fetch(`${BASE}${route}`, { headers: { Authorization: `Bearer ${CLIENT_TOKEN}` } });
      assert.equal(res.status, 403, `${route} must reject a client token`);
    }
  });

  test('admin-tier GET routes succeed for the admin token', async () => {
    for (const route of ADMIN_ROUTES_GET) {
      const res = await fetch(`${BASE}${route}`, { headers: { Authorization: `Bearer ${ADMIN_TOKEN}` } });
      assert.equal(res.status, 200, `${route} should succeed for an admin token`);
    }
  });

  test('mutation admin routes (publish / reset) reject a valid client token', async () => {
    const publishRes = await fetch(`${BASE}/admin/gsc/datasets/1/publish`, { method: 'POST', headers: { Authorization: `Bearer ${CLIENT_TOKEN}` } });
    assert.equal(publishRes.status, 403);

    const resetRes = await fetch(`${BASE}/admin/reset-mentions`, { method: 'POST', headers: { Authorization: `Bearer ${CLIENT_TOKEN}` } });
    assert.equal(resetRes.status, 403);
  });

  test('/auth/login accepts CLIENT_PASSWORD and returns a session token distinct from the password', async () => {
    const res = await fetch(`${BASE}/auth/login`, { method: 'POST', headers: { Authorization: `Bearer ${CLIENT_PASSWORD}` } });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.role, 'client');
    assert.ok(body.token, 'expected a session token in the response');
    assert.notEqual(body.token, CLIENT_PASSWORD, 'the password itself must never be handed back as the token to use');
  });

  test('/auth/login rejects a wrong password', async () => {
    const res = await fetch(`${BASE}/auth/login`, { method: 'POST', headers: { Authorization: 'Bearer wrong-password' } });
    assert.equal(res.status, 403);
  });

  test('the session token issued for a password sign-in opens every client-tier route', async () => {
    const loginRes = await fetch(`${BASE}/auth/login`, { method: 'POST', headers: { Authorization: `Bearer ${CLIENT_PASSWORD}` } });
    const { token: sessionToken } = await loginRes.json();
    for (const route of CLIENT_ROUTES) {
      const res = await fetch(`${BASE}${route}`, { headers: { Authorization: `Bearer ${sessionToken}` } });
      assert.notEqual(res.status, 403, `${route} should not be 403 for a password-derived session token`);
    }
  });

  test('a client password-session token never satisfies an admin-tier check', async () => {
    const loginRes = await fetch(`${BASE}/auth/login`, { method: 'POST', headers: { Authorization: `Bearer ${CLIENT_PASSWORD}` } });
    const { token: sessionToken } = await loginRes.json();
    for (const route of ADMIN_ROUTES_GET) {
      const res = await fetch(`${BASE}${route}`, { headers: { Authorization: `Bearer ${sessionToken}` } });
      assert.equal(res.status, 403, `${route} must reject a client session token`);
    }
  });

  test('CLIENT_PASSWORD itself is never valid as a bearer credential on a data route -- only /auth/login accepts it', async () => {
    const res = await fetch(`${BASE}/api/mentions`, { headers: { Authorization: `Bearer ${CLIENT_PASSWORD}` } });
    assert.equal(res.status, 403);
  });

  test('a tampered session token is rejected', async () => {
    const loginRes = await fetch(`${BASE}/auth/login`, { method: 'POST', headers: { Authorization: `Bearer ${CLIENT_PASSWORD}` } });
    const { token: sessionToken } = await loginRes.json();
    const [payload, sig] = sessionToken.split('.');
    const flippedSig = sig[0] === 'a' ? `b${sig.slice(1)}` : `a${sig.slice(1)}`;
    const res = await fetch(`${BASE}/api/mentions`, { headers: { Authorization: `Bearer ${payload}.${flippedSig}` } });
    assert.equal(res.status, 403);
  });

  test('admin-only preview mode: client-tier Strategic Intelligence routes 404 even for a published investigation when STRATEGIC_INTELLIGENCE_CLIENT_ENABLED is unset', async () => {
    process.env.AIRPORT_INTEL_DATABASE_URL = TEST_AIRPORT_INTEL_DATABASE_URL;
    const siDb = require('../src/strategicIntelligence/db');
    await siDb.initSchema();
    const draft = await siDb.createInvestigation({ topic: 'Draft topic, never shown to clients', dataSources: ['mentions'], depth: 'quick' });
    const published = await siDb.createInvestigation({ topic: 'Published topic (preview mode)', dataSources: ['mentions'], depth: 'quick' });
    await siDb.markCompleted(published.id, { aiReport: { executiveSummary: 'ok', keyFindings: [] }, model: 'test', promptVersion: 'test', durationMs: 1 });
    await siDb.setLifecycle(published.id, 'published');

    // This spawned server never sets STRATEGIC_INTELLIGENCE_CLIENT_ENABLED --
    // the default, admin-only-preview state. Even a published investigation
    // must be invisible to a client here.
    const clientListRes = await fetch(`${BASE}/api/strategic-intelligence/investigations`, { headers: { Authorization: `Bearer ${CLIENT_TOKEN}` } });
    assert.equal(clientListRes.status, 404, 'client-tier list route must 404 while client access is disabled, regardless of published content');

    const clientPublishedDetail = await fetch(`${BASE}/api/strategic-intelligence/investigations/${published.id}`, { headers: { Authorization: `Bearer ${CLIENT_TOKEN}` } });
    assert.equal(clientPublishedDetail.status, 404, 'client-tier detail route must 404 for a published investigation too while disabled');

    // Admin visibility is completely unaffected by this flag -- admins can
    // always see everything regardless of lifecycle or the client-enabled switch.
    const adminList = await (await fetch(`${BASE}/admin/strategic-intelligence/investigations`, { headers: { Authorization: `Bearer ${ADMIN_TOKEN}` } })).json();
    assert.ok(adminList.investigations.some((i) => i.id === draft.id), 'admin should see the draft investigation');
    assert.ok(adminList.investigations.some((i) => i.id === published.id), 'admin should see the published investigation too');
  });

  test('creating a Strategic Intelligence investigation requires admin, never just a client token', async () => {
    const res = await fetch(`${BASE}/admin/strategic-intelligence/investigations`, {
      method: 'POST', headers: { Authorization: `Bearer ${CLIENT_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic: 'should be rejected', depth: 'quick' })
    });
    assert.equal(res.status, 403);
  });

  test('sign-in attempts are rate-limited', async () => {
    let sawTooMany = false;
    for (let i = 0; i < 15; i++) {
      const res = await fetch(`${BASE}/auth/login`, { method: 'POST', headers: { Authorization: 'Bearer nonsense' } });
      if (res.status === 429) { sawTooMany = true; break; }
    }
    assert.ok(sawTooMany, 'expected /auth/login to start returning 429 after enough attempts in one window');
  });
});

const SI_ENABLED_PORT = process.env.ACCESS_CONTROL_SI_ENABLED_TEST_PORT || 3990;
const SI_ENABLED_BASE = `http://localhost:${SI_ENABLED_PORT}`;

describe('Strategic Intelligence client access once STRATEGIC_INTELLIGENCE_CLIENT_ENABLED=true (DB-backed, real server)', { skip }, () => {
  let serverProcess;

  before(async () => {
    const env = {
      ...process.env, DATABASE_URL: TEST_DATABASE_URL, AIRPORT_INTEL_DATABASE_URL: TEST_AIRPORT_INTEL_DATABASE_URL,
      PORT: String(SI_ENABLED_PORT), CLIENT_TOKEN, ADMIN_TOKEN, STRATEGIC_INTELLIGENCE_CLIENT_ENABLED: 'true'
    };
    serverProcess = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], { env, stdio: 'ignore' });
    for (let i = 0; i < 50; i++) {
      try {
        const res = await fetch(`${SI_ENABLED_BASE}/health`);
        if (res.ok) return;
      } catch {
        // not up yet
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error('server did not come up in time');
  });

  after(() => serverProcess.kill());

  test('once enabled, clients see published investigations but still never drafts', async () => {
    process.env.AIRPORT_INTEL_DATABASE_URL = TEST_AIRPORT_INTEL_DATABASE_URL;
    const siDb = require('../src/strategicIntelligence/db');
    await siDb.initSchema();
    const draft = await siDb.createInvestigation({ topic: 'Draft, still hidden once enabled', dataSources: ['mentions'], depth: 'quick' });
    const published = await siDb.createInvestigation({ topic: 'Published, visible once enabled', dataSources: ['mentions'], depth: 'quick' });
    await siDb.markCompleted(published.id, { aiReport: { executiveSummary: 'ok', keyFindings: [] }, model: 'test', promptVersion: 'test', durationMs: 1 });
    await siDb.setLifecycle(published.id, 'published');

    const clientList = await (await fetch(`${SI_ENABLED_BASE}/api/strategic-intelligence/investigations`, { headers: { Authorization: `Bearer ${CLIENT_TOKEN}` } })).json();
    assert.ok(clientList.investigations.every((i) => i.id !== draft.id), 'draft must still never appear, even once client access is enabled');
    assert.ok(clientList.investigations.some((i) => i.id === published.id), 'published investigation should now appear');

    const clientPublishedDetail = await fetch(`${SI_ENABLED_BASE}/api/strategic-intelligence/investigations/${published.id}`, { headers: { Authorization: `Bearer ${CLIENT_TOKEN}` } });
    assert.equal(clientPublishedDetail.status, 200);

    const clientDraftDetail = await fetch(`${SI_ENABLED_BASE}/api/strategic-intelligence/investigations/${draft.id}`, { headers: { Authorization: `Bearer ${CLIENT_TOKEN}` } });
    assert.equal(clientDraftDetail.status, 404, 'the lifecycle check still applies independently of the enabled flag');
  });
});

const NO_TOKEN_PORT = process.env.ACCESS_CONTROL_NO_TOKEN_TEST_PORT || 3992;
const NO_TOKEN_BASE = `http://localhost:${NO_TOKEN_PORT}`;

describe('missing auth configuration fails closed, never open (DB-backed, real server)', { skip }, () => {
  let serverProcess;

  before(async () => {
    // Deliberately start the server with NEITHER token configured --
    // confirms a misconfigured deploy locks everything out rather than
    // leaving client/GSC data publicly reachable.
    const env = { ...process.env, DATABASE_URL: TEST_DATABASE_URL, AIRPORT_INTEL_DATABASE_URL: TEST_AIRPORT_INTEL_DATABASE_URL, PORT: String(NO_TOKEN_PORT) };
    delete env.ADMIN_TOKEN;
    delete env.CLIENT_TOKEN;
    delete env.CLIENT_PASSWORD;
    delete env.SESSION_SECRET;
    serverProcess = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], { env, stdio: 'ignore' });
    for (let i = 0; i < 50; i++) {
      try {
        const res = await fetch(`${NO_TOKEN_BASE}/health`);
        if (res.ok) return;
      } catch {
        // not up yet
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error('server did not come up in time');
  });

  after(() => serverProcess.kill());

  test('every client-tier route rejects every request, including an empty token', async () => {
    for (const route of CLIENT_ROUTES) {
      assert.equal((await fetch(`${NO_TOKEN_BASE}${route}`)).status, 403, `${route} should be 403 with no tokens configured`);
      const withEmptyBearer = await fetch(`${NO_TOKEN_BASE}${route}`, { headers: { Authorization: 'Bearer ' } });
      assert.equal(withEmptyBearer.status, 403, `${route} should be 403 for an empty bearer token with no tokens configured`);
    }
  });

  test('admin-tier routes reject every request', async () => {
    for (const route of ADMIN_ROUTES_GET) {
      assert.equal((await fetch(`${NO_TOKEN_BASE}${route}`)).status, 403, `${route} should be 403 with no tokens configured`);
    }
  });

  test('/auth/login rejects everything, never grants a role', async () => {
    const res = await fetch(`${NO_TOKEN_BASE}/auth/login`, { method: 'POST', headers: { Authorization: 'Bearer anything-at-all' } });
    assert.equal(res.status, 403);
  });

  test('password sign-in is simply inactive without CLIENT_PASSWORD/SESSION_SECRET, not an open door', async () => {
    const res = await fetch(`${NO_TOKEN_BASE}/auth/login`, { method: 'POST', headers: { Authorization: `Bearer ${CLIENT_PASSWORD}` } });
    assert.equal(res.status, 403);
  });
});

const SESSION_TTL_PORT = process.env.ACCESS_CONTROL_SESSION_TTL_TEST_PORT || 3991;
const SESSION_TTL_BASE = `http://localhost:${SESSION_TTL_PORT}`;

describe('password session tokens expire (DB-backed, real server)', { skip }, () => {
  let serverProcess;

  before(async () => {
    // A tiny TTL (~100ms) so this test can observe real expiry without a
    // long sleep -- confirms the signed session actually carries and
    // enforces its own expiry, not just that SESSION_SECRET verification
    // works at all.
    const env = {
      ...process.env,
      DATABASE_URL: TEST_DATABASE_URL,
      AIRPORT_INTEL_DATABASE_URL: TEST_AIRPORT_INTEL_DATABASE_URL,
      PORT: String(SESSION_TTL_PORT),
      CLIENT_TOKEN,
      ADMIN_TOKEN,
      CLIENT_PASSWORD,
      SESSION_SECRET,
      SESSION_TTL_HOURS: String(100 / 3600000)
    };
    serverProcess = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], { env, stdio: 'ignore' });
    for (let i = 0; i < 50; i++) {
      try {
        const res = await fetch(`${SESSION_TTL_BASE}/health`);
        if (res.ok) return;
      } catch {
        // not up yet
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error('server did not come up in time');
  });

  after(() => serverProcess.kill());

  test('a session token works immediately, then stops working once it expires', async () => {
    const loginRes = await fetch(`${SESSION_TTL_BASE}/auth/login`, { method: 'POST', headers: { Authorization: `Bearer ${CLIENT_PASSWORD}` } });
    const { token: sessionToken } = await loginRes.json();

    const freshRes = await fetch(`${SESSION_TTL_BASE}/api/mentions`, { headers: { Authorization: `Bearer ${sessionToken}` } });
    assert.notEqual(freshRes.status, 403, 'a freshly-issued session token should work');

    await new Promise((r) => setTimeout(r, 400));

    const expiredRes = await fetch(`${SESSION_TTL_BASE}/api/mentions`, { headers: { Authorization: `Bearer ${sessionToken}` } });
    assert.equal(expiredRes.status, 403, 'the same session token should be rejected once its TTL has passed');
  });
});
