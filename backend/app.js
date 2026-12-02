import express from "express";
import cookieParser from "cookie-parser";
import cors from "cors";
import { healthRouter } from "./routes/health.routes.js";
import { stocksRouter } from "./routes/stocks.routes.js";
import { proxyRouter } from "./routes/proxy.routes.js";
import { priceRouter } from "./routes/price.routes.js";
import { financialsRouter } from "./routes/financials.routes.js";
import {
  loginHandler,
  logoutHandler,
  meHandler,
} from "./routes/auth.routes.js";
import { marketRouter } from "./routes/market.routes.js";
import { requireAuth } from "./middleware/requireAuth.js";
import { xbrlRouter } from "./routes/xbrl.routes.js";
import { dashboardRouter } from "./routes/dashboard.routes.js";

export const app = express();

// Parse FRONTEND_URL to support comma-separated list and remove trailing slashes
const allowedOrigins = (process.env.FRONTEND_URL || "http://localhost:8080")
  .split(",")
  .map((url) => url.trim().replace(/\/$/, ""));

/**
 * Which browser origins may call the API WITH the session cookie. The cookie is SameSite=None in production, so an allowed
 * origin can act as the logged-in user: only the exact FRONTEND_URL list, plus (optionally) this project's own Vercel preview
 * deployments named by CORS_VERCEL_PREVIEW_PREFIX (e.g. "thesisiq-" allows https://thesisiq-<anything>.vercel.app).
 * "Any *.vercel.app" was allowed before 2 Dec 2026: anyone can host a page there.
 */
export function isAllowedOrigin(origin, { allowed = allowedOrigins, previewPrefix = process.env.CORS_VERCEL_PREVIEW_PREFIX } = {}) {
  if (!origin) return true;   // same-origin, curl, server-to-server: no browser cookie is being lent to a third party
  if (allowed.includes(origin)) return true;
  const prefix = String(previewPrefix || "").trim().toLowerCase();
  if (/^[a-z0-9][a-z0-9-]{2,}$/.test(prefix)) {
    const escaped = prefix.replace(/[-]/g, "\\-");
    return new RegExp(`^https://${escaped}[a-z0-9-]*\\.vercel\\.app$`).test(origin);
  }
  return false;
}

const corsOptions = {
  origin: function (origin, callback) {
    if (isAllowedOrigin(origin)) return callback(null, true);
    console.warn(`CORS blocked for origin: ${origin}. Allowed: ${allowedOrigins.join(", ")}${process.env.CORS_VERCEL_PREVIEW_PREFIX ? ` and https://${process.env.CORS_VERCEL_PREVIEW_PREFIX}*.vercel.app` : ""}`);
    return callback(new Error("Not allowed by CORS"));
  },
  credentials: true,
};

app.use(cors(corsOptions));
app.use(cookieParser());
app.use(express.json());

// --- Public ---
app.use(healthRouter);

app.post("/api/auth/login", loginHandler);
app.post("/api/auth/logout", logoutHandler);
app.get("/api/auth/me", meHandler);

// --- Protected (JWT cookie or Bearer) ---
app.use(requireAuth);


app.use(proxyRouter);
app.use(marketRouter);
app.use(priceRouter);
app.use(financialsRouter);
app.use(stocksRouter);
app.use(xbrlRouter);
app.use(dashboardRouter);   // admin dashboard read model (behind requireAuth above)
