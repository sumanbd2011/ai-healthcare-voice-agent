import type { Response } from "express";

/**
 * Returns an AbortSignal that fires if the client disconnects before the response is sent.
 * Pass it to long-running work so the server stops doing work nobody will receive
 * (for a voice agent: the caller hung up).
 */
export function createClientDisconnectSignal(res: Response): AbortSignal {
  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) {
      controller.abort(new Error("Client disconnected before the response was sent"));
    }
  });
  return controller.signal;
}
