import express from "express";
import {
  refreshScreenerDataHandler,
  scanAnnouncementsHandler,
  createStockHandler,
  getAnnouncementsHandler,
  refreshAnnouncementsHandler,
  getSynthesesHandler,
} from "../controllers/stocks.controller.js";

export const stocksRouter = express.Router();

stocksRouter.get("/api/stocks/:id/announcements", getAnnouncementsHandler);
stocksRouter.post("/api/stocks/:id/refresh-announcements", refreshAnnouncementsHandler);
stocksRouter.get("/api/stocks/:id/syntheses", getSynthesesHandler);
stocksRouter.post("/api/stocks/refresh-screener-data", refreshScreenerDataHandler);
stocksRouter.post("/api/stocks/scan-announcements", scanAnnouncementsHandler);
stocksRouter.post("/api/stocks", createStockHandler);

