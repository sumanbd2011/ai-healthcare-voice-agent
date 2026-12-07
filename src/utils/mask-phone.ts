/**
 * A phone number with everything but its last 4 digits hidden: "+8801712345678" → "***5678".
 * Phone numbers are PHI: logs and API responses only ever carry this form. A fixed "***" prefix
 * (not one star per digit) also hides the number's length (≈ its country).
 * Twilio Client identities ("client:alice", browser calls) keep only their kind.
 */
export function maskPhone(value: string | null | undefined): string {
  if (value === null || value === undefined || value === "") return "";
  if (value.toLowerCase().startsWith("client:")) return "client:***";
  const digits = value.replace(/\D/g, "");
  return digits.length <= 4 ? "***" : `***${digits.slice(-4)}`;
}
