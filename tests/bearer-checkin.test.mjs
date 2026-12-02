import test from "node:test";
import assert from "node:assert/strict";
import {
  configuredBearerCheckinRule,
  classifyBearerCheckinObservation,
  tryBearerCheckin,
  verifyConfiguredBearerSession,
} from "../src/bearer-checkin.mjs";

const ORIGIN = "https://bearer.example.test";

function config(overrides = {}) {
  return {
    bearerCheckinRules: {
      [ORIGIN]: {
        verificationDelayMs: 0,
        ...overrides,
      },
    },
  };
}

function response(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

function page(fetchMock) {
  return {
    async evaluate(callback, argument) {
      const descriptor = Object.getOwnPropertyDescriptor(globalThis, "fetch");
      try {
        Object.defineProperty(globalThis, "fetch", {
          configurable: true,
          writable: true,
          value: fetchMock,
        });
        return await callback(argument);
      } finally {
        if (descriptor) Object.defineProperty(globalThis, "fetch", descriptor);
        else delete globalThis.fetch;
      }
    },
  };
}

function authenticatedResponses({ checked = true, after = true, userId = 42 } = {}) {
  const requests = [];
  let statusReads = 0;
  const fetchMock = async (rawUrl, options = {}) => {
    const url = new URL(String(rawUrl));
    requests.push({ url, options });
    if (url.pathname === "/api/user/auth/refresh") {
      return response({
        success: true,
        data: {
          ["access" + "_token"]: ["opaque", "value"].join("-"),
          token_type: "Bearer",
        },
      });
    }
    assert.equal(options.headers.Authorization, ["Bearer opaque", "value"].join("-"));
    if (url.pathname === "/api/data/self") {
      return response({ success: true, data: { user: { id: userId } } });
    }
    if (url.pathname === "/api/user/checkin" && options.method === "POST") {
      return response({ success: true });
    }
    if (url.pathname === "/api/user/checkin") {
      statusReads += 1;
      return response({
        success: true,
        data: { enabled: true, stats: { checked_in_today: statusReads === 1 ? checked : after } },
      });
    }
    throw new Error(`Unexpected request: ${url.href}`);
  };
  return { fetchMock, requests };
}

test("Bearer rules require same-origin HTTPS endpoints", () => {
  const rule = configuredBearerCheckinRule(`${ORIGIN}/profile`, config());
  assert.equal(rule.origin, ORIGIN);
  assert.equal(rule.refreshUrl, `${ORIGIN}/api/user/auth/refresh`);
  assert.equal(rule.selfUrl, `${ORIGIN}/api/data/self`);
  assert.equal(rule.checkinUrl, `${ORIGIN}/api/user/checkin`);
  assert.throws(
    () => configuredBearerCheckinRule(ORIGIN, config({ selfPath: "https://other.example.test/api/data/self" })),
    /same-origin HTTPS URL/,
  );
  assert.throws(
    () => configuredBearerCheckinRule(ORIGIN, { bearerCheckinRules: { [ORIGIN]: null } }),
    /rule must be an object/,
  );
});

test("Bearer check-in stops on authoritative already-signed state", async () => {
  const { fetchMock, requests } = authenticatedResponses({ checked: true });
  const result = await tryBearerCheckin(page(fetchMock), ORIGIN, config());
  assert.equal(result.status, "already_signed");
  assert.deepEqual(requests.map((request) => [request.url.pathname, request.options.method ?? "GET"]), [
    ["/api/user/auth/refresh", "POST"],
    ["/api/data/self", "GET"],
    ["/api/user/checkin", "GET"],
  ]);
});

test("Bearer check-in posts once and requires a verified follow-up state", async () => {
  const { fetchMock, requests } = authenticatedResponses({ checked: false, after: true });
  const result = await tryBearerCheckin(page(fetchMock), ORIGIN, config());
  assert.equal(result.status, "signed");
  assert.deepEqual(result.evidence, { source: "bearer_checkin_status", attempts: 1 });
  assert.equal(requests.filter((request) => request.options.method === "POST"
    && request.url.pathname === "/api/user/checkin").length, 1);

  const unverified = authenticatedResponses({ checked: false, after: false });
  assert.equal((await tryBearerCheckin(page(unverified.fetchMock), ORIGIN, config())).status, "unconfirmed");
});

test("Bearer session verification distinguishes invalid and transient states", async () => {
  const valid = authenticatedResponses();
  assert.deepEqual(await verifyConfiguredBearerSession(page(valid.fetchMock), ORIGIN, config()), { status: "valid" });

  const stringIdentity = authenticatedResponses({ userId: "example-user-id" });
  assert.deepEqual(
    await verifyConfiguredBearerSession(page(stringIdentity.fetchMock), ORIGIN, config()),
    { status: "valid" },
  );

  const refreshIdentity = page(async (rawUrl, options = {}) => {
    const url = new URL(String(rawUrl));
    if (url.pathname === "/api/user/auth/refresh") {
      return response({
        success: true,
        data: {
          ["access" + "_token"]: ["opaque", "value"].join("-"),
          token_type: "Bearer",
          user: { id: "example-user-id" },
        },
      });
    }
    assert.equal(url.pathname, "/api/data/self");
    assert.equal(options.headers.Authorization, ["Bearer opaque", "value"].join("-"));
    return response({ success: true, data: [] });
  });
  assert.deepEqual(
    await verifyConfiguredBearerSession(refreshIdentity, ORIGIN, config()),
    { status: "valid" },
  );

  const unauthorized = page(async () => response({ success: false }, 401));
  assert.deepEqual(await verifyConfiguredBearerSession(unauthorized, ORIGIN, config()), { status: "invalid" });

  const unavailable = page(async () => response(null, 503));
  assert.deepEqual(await verifyConfiguredBearerSession(unavailable, ORIGIN, config()), { status: "unknown" });
});

for (const status of [200, 403]) test(`HTML protection is not an expired Bearer session (HTTP ${status})`, async () => {
  const html = '<html><script>var arg1="fixture";/* acw_sc__v2 */</script></html>';
  const p = page(async () => new Response(html, { status, headers: { 'content-type': 'text/html' } }));
  assert.deepEqual(await verifyConfiguredBearerSession(p, ORIGIN, config()), {
    status: 'unknown', failureCode: 'session_challenge',
  });
  const result = await tryBearerCheckin(p, ORIGIN, config());
  assert.equal(result.status, 'interactive_challenge');
  assert.doesNotMatch(JSON.stringify(result), /acw_sc__v2|arg1|fixture/);
});

for (const scenario of ['html', 'invalid_json', 'missing_token']) test(`unreadable Bearer refresh remains unknown: ${scenario}`, async () => {
  const p = page(async () => scenario === 'missing_token' ? response({ success: true, data: {} })
    : new Response(scenario === 'html' ? '<html>Unavailable</html>' : '{', {
      headers: { 'content-type': scenario === 'html' ? 'text/html' : 'application/json' },
    }));
  assert.deepEqual(await verifyConfiguredBearerSession(p, ORIGIN, config()), { status: 'unknown' });
  assert.equal((await tryBearerCheckin(p, ORIGIN, config())).status, 'unconfirmed');
});

test('Bearer check-in never retries a write when its response is an HTML challenge', async () => {
  const f = authenticatedResponses({ checked: false });
  let posts = 0;
  const p = page(async (url, options = {}) => {
    if (new URL(url).pathname === '/api/user/checkin' && options.method === 'POST') {
      posts++;
      return new Response('<script>var arg1="fixture";/* acw_sc__v2 */</script>', { headers: { 'content-type': 'text/html' } });
    }
    return f.fetchMock(url, options);
  });
  assert.equal((await tryBearerCheckin(p, ORIGIN, config())).status, 'interactive_challenge');
  assert.equal(posts, 1);
  assert.equal(classifyBearerCheckinObservation({ state: 'token_missing' }).status, 'unconfirmed');
  assert.equal((await tryBearerCheckin(page(async () => response(null, 503)), ORIGIN, config())).status, 'deferred');
});
