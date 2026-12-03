/**
 * Display masks for PHI. They keep just enough to recognise a record ("the one ending 0123")
 * without exposing the value. Masked values can never pass validation, so a client can't
 * accidentally save "+*******0123" back as the patient's phone.
 */

/** "+15550100123" → "+*******0123" (keeps the "+" and the last 4 digits). */
export function maskPhone(phone: string): string {
  const visible = 4;
  const digits = phone.startsWith("+") ? phone.slice(1) : phone;
  if (digits.length <= visible) return "+" + "*".repeat(digits.length);
  return "+" + "*".repeat(digits.length - visible) + digits.slice(-visible);
}

/** "ana.p@example.com" → "a***@example.com". */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  if (at <= 0) return "***";
  return `${email[0]}***${email.slice(at)}`;
}

/** "1985-04-12" → "1985-**-**". The year alone is not identifying (HIPAA Safe Harbor keeps years). */
export function maskDateOfBirth(date: string): string {
  return `${date.slice(0, 4)}-**-**`;
}
