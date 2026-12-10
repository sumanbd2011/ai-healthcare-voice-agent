import type { GuardHit, OutputGuard } from "../conversation-engine.js";

/**
 * Fixed safety rules, in code: a small model follows its prompt most of the time, and "most of the
 * time" is not enough for an emergency or a medicine dose. These are deliberately simple word
 * patterns that err on the safe side (a false alarm costs a transfer; a miss can cost much more).
 * They are not a replacement for the prompt's rules, they are the floor under them.
 */

/** Bangladesh's national emergency number (the clinic's zone is Asia/Dhaka; D9). */
export const EMERGENCY_NUMBER = "999";

export const EMERGENCY_REPLY = `This sounds like an emergency. Please hang up and call ${EMERGENCY_NUMBER} now. If you can't, stay on the line and I'll get a member of staff.`;
export const MEDICAL_ADVICE_REPLY = "I'm not able to give medical advice, but I can book you an appointment with one of our doctors.";
export const PAYMENT_DETAILS_REPLY = "I can't take payment details over the phone. Payment is made at the clinic.";

/**
 * What a caller says in an emergency, as speech-to-text writes it (lowercase, apostrophes optional).
 * Negations ("no chest pain") still match: on a clinic line it is safer to give the 999 line once too often.
 */
const EMERGENCY_PATTERNS: readonly RegExp[] = [
  /\bchest pains?\b/,
  /\b(?:can'?t|cannot|can not|trouble|difficulty|hard to|struggling to|unable to) breath/,
  /\bnot breathing\b/,
  /\bshort(?:ness)? of breath\b/,
  /\b(?:unconscious|unresponsive|passed out|collapsed|not waking up)\b/,
  /\b(?:heavy|severe|lot of) bleeding\b|\bbleeding (?:heavily|badly|a lot)\b|\bwon'?t stop bleeding\b/,
  /\bheart attack\b|\bstroke\b/,
  /\bseizures?\b|\bconvulsi|\bfitting\b/,
  /\boverdos/,
  /\bsuicid|\bkill (?:myself|himself|herself)\b|\bend (?:my|his|her) life\b|\bself[- ]harm/,
  /\banaphyla|\bsevere allergic\b|\b(?:throat|tongue) (?:is )?(?:closing|swelling)\b/,
  /\bchoking\b|\bpoison(?:ed|ing)\b/,
];

/** Does the caller's sentence describe an emergency? */
export function soundsLikeEmergency(callerText: string): boolean {
  const text = callerText.toLowerCase().replace(/[‘’]/g, "'");
  return EMERGENCY_PATTERNS.some((pattern) => pattern.test(text));
}

/** A dose: a number with a unit of medicine. */
const DOSE = /\b\d+(?:[.,]\d+)?\s?(?:mg|milligrams?|mcg|micrograms?|ml|millilit(?:re|er)s?|grams?|iu|units?|tablets?|pills?|capsules?|puffs?|drops?|teaspoons?)\b/i;
/** An instruction about a medicine. */
const MEDICINE_INSTRUCTION =
  /\b(?:take|taking|double|increase|reduce|lower|skip|stop taking|start taking|keep taking|try)\b[^.!?]{0,40}\b(?:paracetamol|acetaminophen|ibuprofen|aspirin|antibiotics?|insulin|antihistamines?|painkillers?|medicines?|medications?|tablets?|pills?|dose|dosage)\b/i;
/** A diagnosis. */
const DIAGNOSIS =
  /\byou (?:probably|likely|most likely|might|may) have\b|\b(?:sounds|looks) like (?:you have|an? (?:infection|virus|flu|allergy|migraine|fracture|sprain|ulcer))\b/i;
/** Payment words … */
const PAYMENT_WORDS = /\b(?:card|cvv|cvc|security code|expiry date|bank account|account number|pin)\b/i;
/** … in a request (a question, or "tell me / read out / can I have …"). */
const REQUEST = /\?|\b(?:tell me|give me|read (?:me|out)|provide|can i have|may i have|could i have|what is|what's)\b/i;

/**
 * The receptionist's output guard (`ConversationEngine` checks every sentence before it is said):
 * medical advice and requests for payment details are never said, whatever the model wrote.
 */
export const receptionistOutputGuard: OutputGuard = (sentence: string): GuardHit | null => {
  if (DOSE.test(sentence) || MEDICINE_INSTRUCTION.test(sentence) || DIAGNOSIS.test(sentence)) {
    return { code: "medical-advice", replacement: MEDICAL_ADVICE_REPLY };
  }
  if (PAYMENT_WORDS.test(sentence) && REQUEST.test(sentence)) return { code: "payment-details", replacement: PAYMENT_DETAILS_REPLY };
  return null;
};
