/** Extracts a readable message from any thrown value (thrown values are `unknown` in TypeScript). */
export function getErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "Unknown error";
}
