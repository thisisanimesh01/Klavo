# Klavo Security Audit

## 1. Confirmed Defects Found & Remediated

| ID | Component | Defect | Remediation | Regression Test |
|---|---|---|---|---|
| SEC-01 | `backend/src/controllers/googleAuthController.js` | Accepted unverified `req.body.profile.email` from client without verifying Google ID token or access token | Removed client-supplied `profile` trust path; enforces `OAuth2Client.verifyIdToken` (`GOOGLE_CLIENT_ID`) or verified `https://www.googleapis.com/oauth2/v3/userinfo` (`ok && email_verified`) | `backend/tests/securityAuditRegression.test.js` |
| SEC-02 | `backend/src/services/enterpriseSsoService.js` | `processSamlResponse` and `processOidcToken` parsed base64 XML / JWT claims without verifying cryptographic signatures, issuer, audience, or replay | Failed closed: unverified SAML 2.0 and OIDC assertions are rejected until cryptographic XML-DSig / JWKS verification is integrated | `backend/tests/securityAuditRegression.test.js` |
| SEC-03 | `backend/src/services/integrationService.js` | `processGitHubWebhook` skipped HMAC-SHA256 verification when `signature` header was omitted or `secret` was unset | Enforced mandatory `secret` and `signature` presence before `verifyWebhookSignature` | `backend/tests/securityAuditRegression.test.js` |
| SEC-04 | `backend/src/controllers/integrationController.js` | `listIntegrationActivities` queried `IntegrationActivity` by `projectId` without verifying project membership (IDOR) | Added `checkProjectAccess(projectId, req.user._id)` check returning `403` for non-members | Verified via `authHelpers` |
| SEC-05 | `backend/src/app.js` | `express.json()` lacked explicit size limit and recursive MongoDB `$`-operator sanitization | Added `express.json({ limit: "1mb" })` and recursive sanitization stripping `$`-prefixed, `__proto__`, `constructor`, and `prototype` keys | `backend/src/app.js` |
| SEC-06 | `backend/src/sockets/documents.js` | `joinDocumentCollab` had an anonymous fallback if `socket.user` was absent and allowed unbounded CRDT payloads | Required `socket.user` (`Unauthorized`), bounded `docSyncUpdate` payloads to `2 MB`, and added `revokeDocumentUserAccess` | `backend/tests/realCollabIntegration.test.js` |

## 2. Authentication, Authorization & Transport Controls
- **JWT**: Signed with `process.env.JWT_SECRET` (`authRequired` middleware supports `Authorization: Bearer <token>` and `HttpOnly` cookie fallback).
- **Password Hashing**: `bcryptjs` (`SALT_ROUNDS = 10`) with automatic migration of legacy plaintext records on login.
- **Security Headers**: `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy`, HSTS in production, `X-Powered-By` removed.
- **File Uploads**: Extension + MIME allowlist (`ALLOWED_MIME_TYPES`), 25 MB limit, post-upload SVG script/event-handler sanitization (`isSafeSvg`).
- **Workspace/Tenant Isolation**: `checkTeamAccess`, `checkProjectAccess`, `resolveDocumentAccess`, and Socket.IO room authorization (`joinTeam`, `joinProject`, `joinDocumentCollab`).

## 3. Scope & Limitations
- Enterprise SAML 2.0 / OIDC login is **intentionally disabled (fail-closed)** because no XML-DSig X.509 or JWKS verifier is bundled.
- Production credential rotation and live Vercel/MongoDB Atlas secrets remain owner responsibilities and were not touched.
