import test from "node:test";
import assert from "node:assert/strict";
import { enterpriseSsoService } from "../src/services/enterpriseSsoService.js";
import { integrationService } from "../src/services/integrationService.js";
import { googleAuthController } from "../src/controllers/googleAuthController.js";

function createMockRes() {
  let statusCode = 200;
  let body = null;
  const res = {
    status(code) {
      statusCode = code;
      return this;
    },
    json(payload) {
      body = payload;
      return this;
    },
    cookie() {
      return this;
    },
  };
  return { res, getResult: () => ({ statusCode, body }) };
}

test("SEC-01: Google Auth fails closed when unconfigured and rejects spoofed/mismatched tokens", async () => {
  const prevClientId = process.env.GOOGLE_CLIENT_ID;
  const originalFetch = globalThis.fetch;

  try {
    // 1. Unconfigured GOOGLE_CLIENT_ID must fail closed (503)
    delete process.env.GOOGLE_CLIENT_ID;
    {
      const { res, getResult } = createMockRes();
      await googleAuthController(
        { body: { credential: "any-token", profile: { email: "victim@example.com" } } },
        res
      );
      const { statusCode, body } = getResult();
      assert.equal(statusCode, 503);
      assert.equal(body.token, undefined);
    }

    // 2. Access token minted for wrong OAuth audience must be rejected (401)
    process.env.GOOGLE_CLIENT_ID = "klavo-expected-client-id.apps.googleusercontent.com";
    globalThis.fetch = async (url) => {
      if (String(url).includes("tokeninfo")) {
        return {
          ok: true,
          json: async () => ({
            aud: "other-attacker-app.apps.googleusercontent.com",
            sub: "google-sub-123",
            email: "victim@example.com",
            email_verified: "true",
          }),
        };
      }
      return { ok: false, status: 401, json: async () => ({}) };
    };
    {
      const { res, getResult } = createMockRes();
      await googleAuthController({ body: { credential: "opaque-access-token" } }, res);
      const { statusCode, body } = getResult();
      assert.equal(statusCode, 401);
      assert.match(body.message, /audience mismatch/i);
      assert.equal(body.token, undefined);
    }

    // 3. Access token with matching audience but unverified email must be rejected (401)
    globalThis.fetch = async (url) => {
      if (String(url).includes("tokeninfo")) {
        return {
          ok: true,
          json: async () => ({
            aud: "klavo-expected-client-id.apps.googleusercontent.com",
            sub: "google-sub-123",
            email: "unverified@example.com",
            email_verified: "false",
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          sub: "google-sub-123",
          email: "unverified@example.com",
          email_verified: false,
        }),
      };
    };
    {
      const { res, getResult } = createMockRes();
      await googleAuthController({ body: { credential: "opaque-access-token" } }, res);
      const { statusCode, body } = getResult();
      assert.equal(statusCode, 401);
      assert.equal(body.token, undefined);
    }

    // 4. Malformed/forged JWT ID token must be rejected without leaking internal error details
    {
      const { res, getResult } = createMockRes();
      await googleAuthController({ body: { credential: "header.payload.badsignature" } }, res);
      const { statusCode, body } = getResult();
      assert.equal(statusCode, 401);
      assert.equal(body.error, undefined);
      assert.equal(body.token, undefined);
    }
  } finally {
    globalThis.fetch = originalFetch;
    if (prevClientId === undefined) delete process.env.GOOGLE_CLIENT_ID;
    else process.env.GOOGLE_CLIENT_ID = prevClientId;
  }
});

test("SEC-02: Enterprise SSO fails closed on unverified SAML and OIDC assertions", async () => {
  const samlBase64 = enterpriseSsoService.generateTestSamlAssertion({
    email: "admin@enterprise.corp",
    name: "Forged Admin",
    organizationSlug: "acme-corp",
  });

  await assert.rejects(
    () =>
      enterpriseSsoService.processSamlResponse({
        samlResponseBase64: samlBase64,
        organizationSlug: "acme-corp",
      }),
    /XML-DSig signature/
  );

  const unsignedJwt = [
    Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url"),
    Buffer.from(JSON.stringify({ email: "admin@enterprise.corp" })).toString("base64url"),
    "forged",
  ].join(".");

  await assert.rejects(
    () =>
      enterpriseSsoService.processOidcToken({
        idToken: unsignedJwt,
        organizationSlug: "acme-corp",
      }),
    /JWKS signature/
  );
});

test("SEC-03: GitHub inbound webhook requires configured secret and signature", async () => {
  await assert.rejects(
    () =>
      integrationService.processGitHubWebhook({
        workspaceId: "ws1",
        event: "push",
        payload: { commits: [] },
        signature: undefined,
        secret: undefined,
      }),
    /secret is not configured/
  );

  await assert.rejects(
    () =>
      integrationService.processGitHubWebhook({
        workspaceId: "ws1",
        event: "push",
        payload: { commits: [] },
        signature: undefined,
        secret: "top-secret",
      }),
    /Missing GitHub webhook signature/
  );
});
