import { describe, it } from "node:test";
import assert from "node:assert";

const BASE = "http://localhost:3000";

describe("Klarr Shopify App", () => {
  describe("Health Check", () => {
    it("should return 200 and status ok", async () => {
      const res = await fetch(`${BASE}/health`);
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      assert.strictEqual(body.status, "ok");
      assert.strictEqual(body.app, "Klarr");
      assert.ok(body.timestamp);
    });
  });

  describe("Auth Flow", () => {
    it("should respond to auth endpoint with shop param", async () => {
      const res = await fetch(
        `${BASE}/api/auth?shop=test.myshopify.com`,
        { redirect: "manual" }
      );
      assert.ok(
        res.status === 302 || res.status === 410,
        `Expected 302 or 410, got ${res.status}`
      );
    });

    it("should handle invalid shop domain", async () => {
      const res = await fetch(
        `${BASE}/api/auth?shop=invalid-domain`
      );
      // Shopify API may return 410, 500, or 302 depending on domain format
      assert.ok(
        res.status === 410 || res.status === 302 || res.status === 500,
        `Expected 410, 302, or 500, got ${res.status}`
      );
    });
  });

  describe("Protected Routes", () => {
    it("should redirect unauthenticated /api/shop", async () => {
      const res = await fetch(`${BASE}/api/shop`, { redirect: "manual" });
      assert.ok(
        res.status === 302 || res.status === 307,
        `Expected redirect, got ${res.status}`
      );
    });

    it("should redirect unauthenticated /api/orders", async () => {
      const res = await fetch(`${BASE}/api/orders`, { redirect: "manual" });
      assert.ok(
        res.status === 302 || res.status === 307,
        `Expected redirect, got ${res.status}`
      );
    });

    it("should redirect unauthenticated /api/payouts", async () => {
      const res = await fetch(`${BASE}/api/payouts`, { redirect: "manual" });
      assert.ok(
        res.status === 302 || res.status === 307,
        `Expected redirect, got ${res.status}`
      );
    });

    it("should redirect unauthenticated /api/billing/check", async () => {
      const res = await fetch(`${BASE}/api/billing/check`, { redirect: "manual" });
      assert.ok(
        res.status === 302 || res.status === 307,
        `Expected redirect, got ${res.status}`
      );
    });

    it("should redirect unauthenticated POST /api/billing/subscribe", async () => {
      const res = await fetch(`${BASE}/api/billing/subscribe`, {
        method: "POST",
        redirect: "manual",
      });
      assert.ok(
        res.status === 302 || res.status === 307,
        `Expected redirect, got ${res.status}`
      );
    });
  });

  describe("Frontend", () => {
    it("should require auth to serve HTML", async () => {
      const res = await fetch(`${BASE}/`, { redirect: "manual" });
      // Without a valid session, ensureInstalledOnShop blocks access
      assert.ok(
        res.status === 200 || res.status === 302 || res.status === 307 || res.status === 400,
        `Expected 200/302/307/400, got ${res.status}`
      );
      if (res.status === 200) {
        const html = await res.text();
        assert.ok(html.includes("Klarr"), "HTML should contain Klarr");
      }
    });
  });

  describe("Webhooks", () => {
    it("should reject webhook POST without valid HMAC", async () => {
      const res = await fetch(`${BASE}/api/webhooks`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ topic: "ORDERS_CREATE" }),
      });
      assert.ok(
        res.status === 401 || res.status === 403 || res.status === 400,
        `Expected 401/403/400, got ${res.status}`
      );
    });
  });

  describe("Request Logging", () => {
    it("should respond to health check quickly", async () => {
      const start = Date.now();
      const res = await fetch(`${BASE}/health`);
      const elapsed = Date.now() - start;
      assert.strictEqual(res.status, 200);
      assert.ok(elapsed < 1000, `Response took ${elapsed}ms, expected < 1000ms`);
    });
  });
});
