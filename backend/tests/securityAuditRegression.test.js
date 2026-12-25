import test from "node:test";
import assert from "node:assert/strict";
import { enterpriseSsoService } from "../src/services/enterpriseSsoService.js";
import { integrationService } from "../src/services/integrationService.js";
import { googleAuthController } from "../src/controllers/googleAuthController.js";

test("SEC-01: Google Auth rejects spoofed client profile without valid Google token", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: false,
    status: 401,
    json: async () => ({ error: "invalid_token" }),
  });

  try {
    let statusCode = 200;
    let body = null;
    const req = {
      body: {
        credential: "forged-token",
        profile: { email: "victim@example.com", name: "Attacker" },
      },
    };
    const res = {
      status(code) {
        statusCode = code;
        return this;
      },
      json(payload) {
        body = payload;
        return this;
      },
    };

    await googleAuthController(req, res);
    assert.equal(statusCode, 401);
    assert.equal(body.token, undefined);
  } finally {
    globalThis.fetch = originalFetch;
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
