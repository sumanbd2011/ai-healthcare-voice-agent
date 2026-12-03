import { fileURLToPath } from "node:url";

import express, { Router } from "express";

/**
 * DEVELOPMENT ONLY: serves the static test client (public/dev-chat) at /dev/chat/.
 * app.ts mounts it only when !isProduction, so the route doesn't exist in production.
 *
 * The page is plain HTML + one external script (no inline JS), so it works under the
 * default Helmet Content-Security-Policy (script-src 'self') without loosening it.
 */
// Resolves to <project>/public/dev-chat from both src/modules/dev-chat and dist/modules/dev-chat.
const PUBLIC_DIR = fileURLToPath(new URL("../../../public/dev-chat/", import.meta.url));

export function createDevChatRouter(): Router {
  const router = Router();
  router.use(
    express.static(PUBLIC_DIR, {
      index: "index.html",
      fallthrough: true,
      setHeaders: (res) => res.setHeader("Cache-Control", "no-store"),
    }),
  );
  return router;
}
