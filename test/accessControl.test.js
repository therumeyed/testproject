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

const CLIENT_ROUTES = [
  '/api/mentions', '/api/analytics', '/api/word-cloud', '/api/trends',
  '/api/airport-search/search', '/api/airport-search/architecture', '/api/airport-search/inventory',
  '/api/search-intelligence/overview', '/api/search-intelligence/keywords', '/api/search-intelligence/pages',
  '/api/search-intelligence/url-matching-report'
];
const ADMIN_ROUTES_GET = ['/admin/airport-search/crawls', '/admin/gsc/datasets'];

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
        ADMIN_TOKEN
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

  test('sign-in attempts are rate-limited', async () => {
    let sawTooMany = false;
    for (let i = 0; i < 15; i++) {
      const res = await fetch(`${BASE}/auth/login`, { method: 'POST', headers: { Authorization: 'Bearer nonsense' } });
      if (res.status === 429) { sawTooMany = true; break; }
    }
    assert.ok(sawTooMany, 'expected /auth/login to start returning 429 after enough attempts in one window');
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
});
