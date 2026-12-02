
import { app } from "./app.js";

const port = Number(process.env.PORT ?? 3000);

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("Invalid PORT configuration");
}

const server = app.listen(port, "0.0.0.0", () => {
  console.log("---------------------------------------");
  console.log("AI Healthcare Voice Agent");
  console.log("---------------------------------------");
  console.log(`Environment : ${process.env.NODE_ENV}`);
  console.log(`Port        : ${port}`);
  console.log(`API URL     : http://localhost:${port}`);
  console.log(`Health URL  : http://localhost:${port}/api/v1/health`);
  console.log("---------------------------------------");
});

// Graceful Shutdown
const shutdown = (signal: string) => {
  console.log(`${signal} received. Shutting down...`);

  server.close(() => {
    console.log("HTTP server closed.");
    process.exit(0);
  });
};

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
