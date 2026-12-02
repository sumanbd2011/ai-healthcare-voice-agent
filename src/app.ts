
import "dotenv/config";

import express from "express";
import cors from "cors";
import helmet from "helmet";

const app = express();

// Security Headers
app.use(helmet());

// Allowed Frontend Origins
const allowedOrigins = (
  process.env.CORS_ORIGIN ?? "http://localhost:5173"
)
  .split(",")
  .map((origin) => origin.trim());

// CORS Configuration
app.use(
  cors({
    origin: allowedOrigins,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
    allowedHeaders: ["Content-Type", "Authorization"]
  })
);

// Request Body Parsing
app.use(express.json({ limit: "1mb" }));

app.use(express.urlencoded({ extended: true }));

// Root Endpoint
app.get("/", (_req, res) => {
  res.status(200).json({
    success: true,
    message: "AI Healthcare Voice Agent API is running",
    version: "1.0.0"
  });
});

// Health Check Endpoint
app.get("/api/v1/health", (_req, res) => {
  res.status(200).json({
    success: true,
    service: "AI Healthcare Voice Agent",
    status: "healthy",
    environment: process.env.NODE_ENV ?? "development",
    timestamp: new Date().toISOString()
  });
});

export { app };
