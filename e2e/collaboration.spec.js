import { test, expect } from "@playwright/test";
import { startUnifiedTestServer } from "./fixtures/testEnvironment.js";

test.describe("Multi-User Real-Time Browser Collaboration (Dual Context + Tiptap + Yjs)", () => {
  let env;

  test.beforeAll(async () => {
    env = await startUnifiedTestServer();
  });

  test.afterAll(async () => {
    if (env) await env.close();
  });

  test("two independent authenticated browser contexts edit the same Tiptap document, converge, and persist across reload", async ({
    browser,
  }) => {
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const password = "Password123!";
    const aliceEmail = `alice_e2e_${suffix}@example.com`;
    const bobEmail = `bob_e2e_${suffix}@example.com`;

    const contextA = await browser.newContext();
    const contextB = await browser.newContext();
    const pageA = await contextA.newPage();
    const pageB = await contextB.newPage();

    try {
      // 1. Register Alice in Context A
      await pageA.goto(`${env.baseUrl}/register`);
      await pageA.fill('input[placeholder="Name"]', "Alice E2E");
      await pageA.fill('input[placeholder="Email"]', aliceEmail);
      await pageA.fill('input[placeholder="Password"]', password);
      await pageA.click('button:has-text("Register")');
      await expect(pageA).toHaveURL(new RegExp(`${env.baseUrl}/?$`));

      const closeWizardA = pageA.getByRole("button", { name: /Close dialog/i });
      if (await closeWizardA.isVisible({ timeout: 1500 }).catch(() => false)) {
        await closeWizardA.click();
      }

      // 2. Register Bob in Context B
      await pageB.goto(`${env.baseUrl}/register`);
      await pageB.fill('input[placeholder="Name"]', "Bob E2E");
      await pageB.fill('input[placeholder="Email"]', bobEmail);
      await pageB.fill('input[placeholder="Password"]', password);
      await pageB.click('button:has-text("Register")');
      await expect(pageB).toHaveURL(new RegExp(`${env.baseUrl}/?$`));

      const closeWizardB = pageB.getByRole("button", { name: /Close dialog/i });
      if (await closeWizardB.isVisible({ timeout: 1500 }).catch(() => false)) {
        await closeWizardB.click();
      }

      // 3. Alice creates Team, adds Bob, creates Project & Document via authenticated API using Context A token
      const tokenA = await pageA.evaluate(() => localStorage.getItem("token"));
      expect(tokenA).toBeTruthy();

      const teamRes = await pageA.request.post(`${env.baseUrl}/api/teams`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: { name: `Collab E2E Team ${suffix}` },
      });
      expect(teamRes.ok()).toBeTruthy();
      const team = await teamRes.json();

      const addRes = await pageA.request.post(`${env.baseUrl}/api/teams/add-member`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: { teamId: team._id, email: bobEmail, role: "member" },
      });
      expect(addRes.ok()).toBeTruthy();

      const projRes = await pageA.request.post(`${env.baseUrl}/api/projects`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: { name: `Collab E2E Project ${suffix}`, teamId: team._id },
      });
      expect(projRes.ok()).toBeTruthy();
      const project = await projRes.json();

      const docRes = await pageA.request.post(`${env.baseUrl}/api/documents`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        data: { title: `Collab Spec ${suffix}`, projectId: project._id, content: "" },
      });
      expect(docRes.ok()).toBeTruthy();
      const doc = await docRes.json();

      // 4. Both Alice and Bob open the same document in their independent browser contexts
      const docUrl = `${env.baseUrl}/documents/${project._id}/${doc._id}`;
      await Promise.all([pageA.goto(docUrl), pageB.goto(docUrl)]);

      const editorA = pageA.locator(".ProseMirror").first();
      const editorB = pageB.locator(".ProseMirror").first();
      await expect(editorA).toBeVisible({ timeout: 10000 });
      await expect(editorB).toBeVisible({ timeout: 10000 });

      // Allow Socket.IO joinDocumentCollab + docSyncInit to complete
      await pageA.waitForTimeout(800);

      // 5. Concurrent typing in both Tiptap editors
      await editorA.click();
      await pageA.keyboard.type("AliceLine ");
      await pageB.waitForTimeout(300);
      await editorB.click();
      await pageB.keyboard.type("BobLine");

      // 6. Both editors must converge to contain both edits
      await expect(editorA).toContainText("AliceLine", { timeout: 10000 });
      await expect(editorA).toContainText("BobLine", { timeout: 10000 });
      await expect(editorB).toContainText("AliceLine", { timeout: 10000 });
      await expect(editorB).toContainText("BobLine", { timeout: 10000 });

      // 7. Close Context B and reload Context A to verify persistence across room teardown/reload
      await contextB.close();
      await pageA.waitForTimeout(500);
      await pageA.reload();
      const reloadedEditorA = pageA.locator(".ProseMirror").first();
      await expect(reloadedEditorA).toBeVisible({ timeout: 10000 });
      await expect(reloadedEditorA).toContainText("AliceLine", { timeout: 10000 });
      await expect(reloadedEditorA).toContainText("BobLine", { timeout: 10000 });
    } finally {
      await contextA.close().catch(() => {});
      await contextB.close().catch(() => {});
    }
  });
});
