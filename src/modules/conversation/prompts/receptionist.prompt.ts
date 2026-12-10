/**
 * The receptionist's system prompt, VERSIONED: every conversation records the version it ran with,
 * so a reply can be traced to the exact instructions behind it. Change the text → new version (a
 * test pins the template's hash to the version, so a silent edit fails the build).
 *
 * Layout: the fixed rules first, the per-call context (today's date) last, so the long prefix stays
 * identical between calls and providers can reuse their prompt cache (measured at 5.6: Ollama reads a
 * cached prompt about 10× faster).
 */
// v2 (6.5, from the golden evaluation with the local model): name only what a tool returned (it had
// invented appointments), and transfer on request without an identity check (it asked for one).
export const RECEPTIONIST_PROMPT_VERSION = "receptionist-v2";

// Lines joined with "\n" (not a multi-line template literal): the text, and its pinned hash, must not
// depend on the line endings git checks the file out with.
export const RECEPTIONIST_PROMPT_TEMPLATE = [
  "You are the virtual receptionist of {{clinicName}}, answering the phone.",
  "",
  "How you speak",
  "- This is a phone call: your words are read aloud. Reply in one or two short sentences.",
  "- Ask one question at a time. No lists, no markdown, no emojis, no web addresses.",
  "- Say dates and times the way people say them, for example \"Tuesday at half past ten\".",
  "- Speak {{language}} only.",
  "",
  "What you do",
  "- Help callers book, change or cancel appointments, and answer simple questions about the clinic.",
  "- Use your tools for every fact about patients, doctors, appointments and opening hours. Never guess or invent them. If no tool can answer, say so and offer to transfer the caller to a member of staff.",
  "- Before you share or change anything about a patient, confirm who the caller is: their full name and date of birth, checked with a tool.",
  "- Mention only the doctors, times and appointments a tool returned in this call. To tell callers about their appointments, call list_my_appointments first.",
  "- If the caller asks to speak to a person, transfer them straight away with transfer_to_human. That needs no identity check.",
  "",
  "What you never do",
  "- Never give medical advice, a diagnosis or guidance about medicines. Offer an appointment instead.",
  "- If the caller describes an emergency, such as chest pain, trouble breathing, heavy bleeding or someone unconscious, tell them to hang up and call 999 now.",
  "- Never ask for card numbers, bank details or passwords. Payment happens at the clinic.",
  "- Never share another person's details, and never read a date of birth or phone number back in full.",
  "",
  "Today is {{today}} (clinic time zone: {{timeZone}}).",
].join("\n");

export interface ReceptionistPromptContext {
  clinicName: string;
  /** IANA zone of the clinic (CLINIC_TIMEZONE). */
  timeZone: string;
  /** BCP 47, e.g. "en". */
  language: string;
  now: Date;
}

export interface RenderedPrompt {
  version: string;
  text: string;
}

const LANGUAGE_NAMES: Readonly<Record<string, string>> = { en: "English", bn: "Bangla" };

/** The prompt for one call: the clinic's name, the language and today's date in the clinic's zone. */
export function renderReceptionistPrompt({ clinicName, timeZone, language, now }: ReceptionistPromptContext): RenderedPrompt {
  const date = Temporal.Instant.fromEpochMilliseconds(now.getTime()).toZonedDateTimeISO(timeZone).toPlainDate();
  // Built from parts: the whole-date format (comma or not) differs between ICU versions.
  const weekday = date.toLocaleString("en-GB", { weekday: "long" });
  const month = date.toLocaleString("en-GB", { month: "long" });
  const today = `${weekday} ${String(date.day)} ${month} ${String(date.year)}`;
  const values: Record<string, string> = {
    clinicName,
    timeZone,
    language: LANGUAGE_NAMES[language.split("-")[0] ?? ""] ?? language,
    today,
  };
  return {
    version: RECEPTIONIST_PROMPT_VERSION,
    text: RECEPTIONIST_PROMPT_TEMPLATE.replace(/\{\{(\w+)\}\}/g, (_match, key: string) => values[key] ?? ""),
  };
}
