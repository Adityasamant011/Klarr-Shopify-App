import dotenv from "dotenv";
dotenv.config();

import express from "express";
import compression from "compression";
import serveStatic from "serve-static";
import path from "path";
import { fileURLToPath } from "url";
import { createRequire } from "module";

const require = createRequire(import.meta.url);
const cookieParser = require("cookie-parser");

// Validate env vars BEFORE initializing Shopify
const SHOPIFY_API_KEY = process.env.SHOPIFY_API_KEY;
const SHOPIFY_API_SECRET = process.env.SHOPIFY_API_SECRET;
const HOST = process.env.SHOPIFY_APP_URL || `http://localhost:${process.env.PORT || 3000}`;
const SCOPES = (process.env.SCOPES || "read_orders,read_products,read_fulfillments,read_shopify_payments_payouts,read_shopify_payments_accounts").split(",");

if (!SHOPIFY_API_KEY || !SHOPIFY_API_SECRET) {
  console.error("FATAL: Missing SHOPIFY_API_KEY or SHOPIFY_API_SECRET environment variables");
  console.error("SHOPIFY_API_KEY:", SHOPIFY_API_KEY ? "SET" : "MISSING");
  console.error("SHOPIFY_API_SECRET:", SHOPIFY_API_SECRET ? "SET" : "MISSING");
  console.error("All env vars:", Object.keys(process.env).filter(k => k.startsWith('SHOPIFY')).join(', '));
  process.exit(1);
}

const { shopifyApp } = require("@shopify/shopify-app-express");
const { LATEST_API_VERSION } = require("@shopify/shopify-api");
const { SQLiteSessionStorage } = require("@shopify/shopify-app-session-storage-sqlite");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = parseInt(process.env.PORT || "3000", 10);

// --- Shopify App Setup ---
const shopify = shopifyApp({
  api: {
    apiKey: SHOPIFY_API_KEY,
    apiSecretKey: SHOPIFY_API_SECRET,
    scopes: SCOPES,
    hostName: new URL(HOST).host,
    hostScheme: new URL(HOST).protocol.replace(":", ""),
    isEmbeddedApp: true,
    apiVersion: LATEST_API_VERSION,
  },
  auth: {
    path: "/api/auth",
    callbackPath: "/api/auth/callback",
  },
  webhooks: {
    path: "/api/webhooks",
  },
  sessionStorage: new SQLiteSessionStorage(
    path.join(__dirname, "..", "database.sqlite")
  ),
});

const app = express();

// --- Trust proxy (critical for ngrok) ---
app.set("trust proxy", 1);

// --- Middleware ---
app.use(compression());
app.use(cookieParser());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// --- Request logging ---
app.use((req, _res, next) => {
  const ts = new Date().toISOString();
  console.log(`[${ts}] ${req.method} ${req.path} | host: ${req.get("host")}`);
  next();
});

// --- Health check ---
app.get("/health", (_req, res) => {
  res.json({ status: "ok", app: "Klarr", version: "1.0.0", timestamp: new Date().toISOString() });
});

// --- Free Calculator Tool (lead magnet) ---
app.get("/calculator", (_req, res) => {
  res.sendFile(path.join(__dirname, "../frontend/calculator.html"));
});

// --- Shopify Auth: Manual OAuth redirect ---
app.get(shopify.config.auth.path, (req, res) => {
  const shop = req.query.shop;
  if (!shop || !shop.endsWith(".myshopify.com")) {
    return res.status(410).json({ error: "Invalid shop parameter" });
  }

  const redirectUri = `${HOST}${shopify.config.auth.callbackPath}`;
  const scopes = SCOPES.join(",");
  const state = Buffer.from(JSON.stringify({ shop, nonce: Date.now() })).toString("base64");

  const authUrl = `https://${shop}/admin/oauth/authorize?client_id=${SHOPIFY_API_KEY}&scope=${encodeURIComponent(scopes)}&redirect_uri=${encodeURIComponent(redirectUri)}&state=${encodeURIComponent(state)}`;

  console.log(`[auth] Redirecting to Shopify OAuth: ${shop}`);
  res.redirect(302, authUrl);
});

// --- OAuth callback: Exchange code for access token ---
app.get(shopify.config.auth.callbackPath, async (req, res) => {
  try {
    const { shop, code } = req.query;
    console.log(`[auth] Callback from ${shop}, code: ${code?.slice(0, 8)}...`);

    // Exchange the authorization code for an access token
    const tokenResponse = await fetch(`https://${shop}/admin/oauth/access_token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: SHOPIFY_API_KEY,
        client_secret: SHOPIFY_API_SECRET,
        code,
      }),
    });

    if (!tokenResponse.ok) {
      throw new Error(`Token exchange failed: ${tokenResponse.status}`);
    }

    const tokenData = await tokenResponse.json();
    console.log(`[auth] Got access token for ${shop}`);

    // Create session in the format Shopify expects
    const Session = require("@shopify/shopify-api").Session;
    const crypto = require("crypto");
    const session = new Session({
      id: `offline_${shop}`,
      shop,
      state: crypto.randomBytes(16).toString("hex"),
      isOnline: false,
      accessToken: tokenData.access_token,
      scope: tokenData.scope,
    });

    await shopify.config.sessionStorage.storeSession(session);
    console.log(`[auth] Session stored for ${shop}`);

    // Set a cookie so subsequent requests can find the session
    res.cookie("klarr_shop", shop, {
      httpOnly: true,
      secure: true,
      sameSite: "none",
      maxAge: 24 * 60 * 60 * 1000,
    });

    // Redirect to the app
    res.redirect(302, `${HOST}/?shop=${shop}`);
  } catch (err) {
    console.error("[auth] Callback error:", err.message);
    res.status(500).json({ error: "OAuth callback failed", details: err.message });
  }
});

// --- Custom auth middleware: Check cookie for session ---
async function authenticateRequest(req, res, next) {
  try {
    // Get shop from cookie or query param
    const shop = req.cookies?.klarr_shop || req.query?.shop;
    if (!shop) {
      console.log("[auth] No shop found, redirecting to auth");
      return res.redirect(302, `${HOST}/api/auth?shop=${shop || ""}`);
    }

    // Load session from storage
    const sessionId = `offline_${shop}`;
    const session = await shopify.config.sessionStorage.loadSession(sessionId);
    if (session && session.accessToken) {
      res.locals.shopify = { session };
      return next();
    }

    console.log("[auth] No valid session for", shop);
    res.redirect(302, `${HOST}/api/auth?shop=${shop}`);
  } catch (err) {
    console.error("[auth] Auth error:", err.message);
    res.redirect(302, `${HOST}/api/auth`);
  }
}

// --- Webhook handlers ---
app.post(shopify.config.webhooks.path, express.raw({ type: "application/json" }), async (req, res) => {
  try {
    const topic = req.get("x-shopify-topic");
    const shop = req.get("x-shopify-shop-domain");
    console.log(`[webhook] ${topic} from ${shop}`);

    switch (topic) {
      case "app/uninstalled":
        console.log(`App uninstalled from ${shop}`);
        break;
      case "orders/create":
        console.log(`New order on ${shop}`);
        break;
      case "orders/paid":
        console.log(`Order paid on ${shop}`);
        break;
      case "payouts/create":
        console.log(`Payout created for ${shop}`);
        break;
      default:
        console.log(`Unhandled webhook topic: ${topic}`);
    }

    res.status(200).send("OK");
  } catch (err) {
    console.error("[webhook] Error:", err.message);
    res.status(500).send("Error");
  }
});

// --- CSP headers ---
app.use(shopify.cspHeaders());

// --- Serve frontend static files ---
app.use(serveStatic(path.join(__dirname, "../frontend"), { index: false }));

// --- Authenticated API routes ---
app.get("/api/billing/check", authenticateRequest, async (_req, res) => {
  try {
    const session = res.locals.shopify.session;
    const result = await shopify.api.billing.check({ session, plans: ["Klarr Monthly"], isTest: true });
    res.json({ hasActivePayment: result.hasActivePayment });
  } catch (err) {
    console.error("[billing] Check error:", err.message);
    res.json({ hasActivePayment: false });
  }
});

app.post("/api/billing/subscribe", authenticateRequest, async (_req, res) => {
  try {
    const session = res.locals.shopify.session;
    const result = await shopify.api.billing.request({ session, plan: "Klarr Monthly", isTest: true });
    res.json({ confirmationUrl: result.confirmationUrl });
  } catch (err) {
    console.error("[billing] Subscribe error:", err.message);
    res.status(500).json({ error: "Failed to create subscription" });
  }
});

app.get("/api/orders", authenticateRequest, async (_req, res) => {
  try {
    const session = res.locals.shopify.session;
    const client = new shopify.api.clients.Rest({ session });
    const response = await client.get({ path: "orders", query: { status: "any", limit: 50, fields: "id,name,created_at,financial_status,total_price,currency,line_items" } });
    const orders = response.body?.orders || [];
    res.json(orders.map(o => ({
      id: o.id,
      name: o.name,
      createdAt: o.created_at,
      displayFinancialStatus: o.financial_status,
      totalPriceSet: { shopMoney: { amount: o.total_price, currencyCode: o.currency } },
      lineItems: { edges: (o.line_items || []).map(li => ({ node: { title: li.title, quantity: li.quantity, originalUnitPriceSet: { shopMoney: { amount: li.price } } } })) },
    })));
  } catch (err) {
    console.error("[api] Orders fetch error:", err.message);
    res.json([]);
  }
});

app.get("/api/payouts", authenticateRequest, async (_req, res) => {
  try {
    const session = res.locals.shopify.session;
    // Use REST API for payouts (more stable)
    const client = new shopify.api.clients.Rest({ session });
    const response = await client.get({ path: "shopify_payments/payouts", query: { limit: 20 } });
    const payouts = response.body?.payouts || [];
    res.json(payouts.map(p => ({
      id: p.id,
      date: p.date || p.issued_at,
      status: p.status,
      totalAmount: { amount: p.amount, currencyCode: p.currency },
      netAmount: { amount: p.net_amount || p.amount, currencyCode: p.currency },
    })));
  } catch (err) {
    console.error("[api] Payouts fetch error:", err.message);
    // Return empty array instead of error so UI doesn't break
    res.json([]);
  }
});

app.get("/api/shop", authenticateRequest, async (_req, res) => {
  try {
    const session = res.locals.shopify.session;
    const client = new shopify.api.clients.Rest({ session });
    const response = await client.get({ path: "shop" });
    res.json(response.body.shop);
  } catch (err) {
    console.error("[api] Shop fetch error:", err.message);
    res.status(500).json({ error: "Failed to fetch shop info" });
  }
});

// --- Embedded app frontend ---
app.get("/*", authenticateRequest, (_req, res) => {
  res.sendFile(path.join(__dirname, "../frontend/index.html"));
});

// --- Global error handler ---
app.use((err, req, res, _next) => {
  console.error("[error]", err.message, "| path:", req.path);
  res.status(err.status || 500).json({ error: err.message || "Internal server error" });
});

// --- Start server ---
app.listen(PORT, () => {
  console.log(`\n===========================================\n  Klarr - AI Bookkeeping for Shopify\n===========================================\n  Running at: ${HOST}\n  Auth:       ${HOST}${shopify.config.auth.path}\n  Callback:   ${HOST}${shopify.config.auth.callbackPath}\n  Webhooks:   ${HOST}${shopify.config.webhooks.path}\n  Health:     ${HOST}/health\n===========================================\n`);
});

export { app, shopify };
