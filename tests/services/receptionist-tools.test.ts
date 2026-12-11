/**
 * Phase 6.2: the receptionist's tools over the real Phase 2 services (memory repositories).
 * All people, numbers and dates are fictional.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { z } from "zod";

import { captureOutput } from "../helpers/capture-output.js";
import { newDoctor } from "../contracts/doctor-repository.contract.js";
import { InMemoryAppointmentRepository } from "../../src/modules/appointments/appointment.repository.js";
import { InMemoryAvailabilityRepository } from "../../src/modules/availability/availability.repository.js";
import { InMemoryDoctorRepository } from "../../src/modules/doctors/doctor.repository.js";
import { InMemoryPatientRepository } from "../../src/modules/patients/patient.repository.js";
import { Conversation } from "../../src/modules/conversation/conversation.js";
import { ConversationEngine } from "../../src/modules/conversation/conversation-engine.js";
import { createSimulatedLlmProvider } from "../../src/modules/conversation/llm/simulated-llm.provider.js";
import { CallSession, MAX_VERIFICATION_ATTEMPTS, type Handoff } from "../../src/modules/conversation/receptionist/call-session.js";
import { nameMatches, nameWords } from "../../src/modules/conversation/receptionist/identity-check.js";
import { createReceptionistToolDeps } from "../../src/modules/conversation/receptionist/receptionist.factory.js";
import {
  createReceptionistTools,
  MAX_SLOTS_RETURNED,
  spokenDateTime,
} from "../../src/modules/conversation/receptionist/receptionist-tools.js";
import { defineTool, ToolRefusal, ToolRegistry, type ToolOutcome } from "../../src/modules/conversation/tools/tool-registry.js";

const TIME_ZONE = "Asia/Dhaka";
/** Monday 7 January 2030, 09:00 in Dhaka. */
const NOW = new Date("2030-01-07T03:00:00.000Z");
const CALLER_PHONE = "+15550100123";
const OTHER_PHONE = "+15550100777";
const AT = "2029-12-01T08:00:00.000Z";
let callCounter = 0;

async function setup() {
  const doctorRepository = new InMemoryDoctorRepository();
  const patientRepository = new InMemoryPatientRepository();
  const availabilityRepository = new InMemoryAvailabilityRepository(doctorRepository);
  const appointmentRepository = new InMemoryAppointmentRepository(doctorRepository, patientRepository);
  const doctor = await doctorRepository.create(newDoctor({ firstName: "Nadia", lastName: "Hossain", specialization: "family-medicine" }));
  const other = await doctorRepository.create(newDoctor({ firstName: "Omar", lastName: "Faruk", specialization: "dermatology" }));
  for (const id of [doctor.id, other.id]) {
    await availabilityRepository.saveSchedule(id, {
      slotMinutes: 30,
      weeklyHours: [
        { day: "monday", start: "09:00", end: "13:00" },
        { day: "tuesday", start: "09:00", end: "13:00" },
      ],
      updatedAt: AT,
    });
  }
  const patient = (firstName: string, lastName: string, dateOfBirth: string, phone: string) =>
    patientRepository.create({ firstName, lastName, dateOfBirth, phone, email: null, preferredLanguage: "en", userId: null, createdAt: AT, updatedAt: AT });
  const ana = await patient("Ána", "Rivera", "1985-03-05", CALLER_PHONE);
  const child = await patient("Ben", "Rivera", "2015-06-01", CALLER_PHONE); // same family phone
  const stranger = await patient("Carl", "Other", "1970-01-01", OTHER_PHONE);

  const deps = createReceptionistToolDeps(
    { clinic: { timeZone: TIME_ZONE }, agent: { clinicName: "Riverside Clinic" } },
    { doctorRepository, availabilityRepository, appointmentRepository, patientRepository },
    () => NOW,
  );

  const handoffs: Handoff[] = [];
  const open = (callerPhone: string | null = CALLER_PHONE) => {
    callCounter += 1;
    const callId = `c0000000-0000-4000-8000-${String(callCounter).padStart(12, "0")}`;
    const session = new CallSession({ callId, callerPhone, now: () => NOW, onHandoff: (handoff) => handoffs.push(handoff) });
    const tools = createReceptionistTools(deps, session);
    const run = async (name: string, args: unknown = {}): Promise<{ outcome: ToolOutcome; body: Record<string, unknown> }> => {
      const outcome = await tools.run({ id: "t", name, arguments: args }, { callId, signal: new AbortController().signal });
      return { outcome, body: JSON.parse(outcome.content) as Record<string, unknown> };
    };
    return { session, tools, run };
  };
  return { doctor, other, ana, child, stranger, appointmentRepository, open, handoffs };
}

const refusal = (outcome: ToolOutcome): string | null => (!outcome.ok && outcome.failure === "refused" ? outcome.code : null);
const slotsOf = (body: Record<string, unknown>) => body.slots as { startsAt: string; when: string }[];

describe("Receptionist helpers", () => {
  it("speaks times in the clinic's zone, the year only when it is not this year", () => {
    assert.equal(spokenDateTime("2030-01-08T04:30:00.000Z", TIME_ZONE, NOW), "Tuesday 8 January at 10:30");
    // 19:30 UTC on Sunday is already Monday in Dhaka.
    assert.equal(spokenDateTime("2030-01-06T19:30:00.000Z", TIME_ZONE, NOW), "Monday 7 January at 01:30");
    assert.equal(spokenDateTime("2031-02-03T03:00:00.000Z", TIME_ZONE, NOW), "Monday 3 February 2031 at 09:00");
  });

  it("matches spoken names like speech-to-text writes them: no case, accents or punctuation; either order; every word", () => {
    assert.deepEqual(nameWords("  Ána-María O'Neil "), ["ana", "maria", "o", "neil"]);
    assert.equal(nameMatches("ana rivera", "Ána", "Rivera"), true);
    assert.equal(nameMatches("Rivera, Ana", "Ána", "Rivera"), true);
    assert.equal(nameMatches("Mrs Ana Rivera", "Ána", "Rivera"), true);
    assert.equal(nameMatches("Ana Maria Rivera", "Ana Maria", "Rivera"), true);
    assert.equal(nameMatches("Ana Rivera", "Ana Maria", "Rivera"), false); // a partial name is not proof
    assert.equal(nameMatches("Ana", "Ana", "Rivera"), false);
    assert.equal(nameMatches("", "Ana", "Rivera"), false);
    assert.equal(nameMatches("Dr", "Dr", "Rivera"), false);
  });

  it("the session keeps only an E.164 caller number and acts as its own principal", () => {
    const session = new CallSession({ callId: "C0000000-0000-4000-8000-0000000000AA", callerPhone: "client:test_abc" });
    assert.equal(session.callerPhone, null);
    assert.deepEqual(session.actor, { id: "voice-agent:c0000000-0000-4000-8000-0000000000aa", roles: ["staff"], method: "system" });
  });

  it("a ToolRefusal reaches the model as {error, message} and the record as its code; codes are fixed snake_case", async () => {
    const tool = defineTool({
      name: "always_no",
      description: "Says no.",
      parameters: z.strictObject({}),
      execute: () => Promise.reject(new ToolRefusal("slot_unavailable", "Offer other times.")),
    });
    assert.deepEqual(await new ToolRegistry([tool]).run({ id: "1", name: "always_no", arguments: {} }, { callId: "c", signal: new AbortController().signal }), {
      ok: false,
      failure: "refused",
      code: "slot_unavailable",
      content: '{"error":"slot_unavailable","message":"Offer other times."}',
    });
    assert.throws(() => new ToolRefusal("Slot Taken", "x"), /Invalid refusal code/);
  });

  it("a handoff listener that throws does not undo the handoff", () => {
    const session = new CallSession({
      callId: "c0000000-0000-4000-8000-0000000000ab",
      callerPhone: null,
      onHandoff: () => {
        throw new Error("alert channel down");
      },
    });
    assert.equal(session.requestHandoff("cannot-help").reason, "cannot-help");
    assert.equal(session.handoff?.reason, "cannot-help");
  });
});

describe("Receptionist tools", () => {
  it("offers nine tools, in a fixed order, with strict schemas", async () => {
    const { open } = await setup();
    const { tools } = open();
    assert.deepEqual(
      tools.definitions.map((tool) => tool.name),
      ["clinic_info", "find_doctors", "list_slots", "verify_identity", "list_my_appointments", "book_appointment", "reschedule_appointment", "cancel_appointment", "transfer_to_human"],
    );
    for (const tool of tools.definitions) assert.equal(tool.parameters.additionalProperties, false, tool.name);
  });

  it("clinic_info and find_doctors answer without verification", async () => {
    const { open, doctor } = await setup();
    const { run } = open();
    assert.deepEqual((await run("clinic_info")).body, { clinicName: "Riverside Clinic", timeZone: TIME_ZONE, today: "2030-01-07", now: "Monday 7 January at 09:00" });
    assert.deepEqual((await run("find_doctors", { name: "hossain" })).body, {
      doctors: [{ doctorId: doctor.id, name: "Dr. Nadia Hossain", specialization: "family-medicine", acceptingNewPatients: true }],
      moreMatches: false,
    });
    const bySpecialty = (await run("find_doctors", { specialization: "dermatology" })).body.doctors as { name: string }[];
    assert.deepEqual(bySpecialty.map((item) => item.name), ["Dr. Omar Faruk"]);
    // Names as callers say them (6.5 finding: "Nadia Hossain" used to find nobody): titles dropped,
    // every word must belong to the doctor, either order.
    const names = async (name: string) => ((await run("find_doctors", { name })).body.doctors as { name: string }[]).map((item) => item.name);
    for (const said of ["Nadia Hossain", "Doctor Nadia Hossain", "Dr. Hossain", "hossain nadia", "NADIA"]) assert.deepEqual(await names(said), ["Dr. Nadia Hossain"], said);
    assert.deepEqual(await names("Nadia Faruk"), []);
    assert.deepEqual(await names("Doctor"), []);
  });

  it("list_slots: future free slots in clinic time, at most a handful; an unknown doctor is a refusal", async () => {
    const { open, doctor } = await setup();
    const { run } = open();
    const today = (await run("list_slots", { doctorId: doctor.id })).body;
    // 09:00 is now (not in the future): 09:30 … 12:30.
    assert.deepEqual(slotsOf(today).map((slot) => slot.when), ["09:30", "10:00", "10:30", "11:00", "11:30", "12:00", "12:30"].map((time) => `Monday 7 January at ${time}`));
    assert.equal(today.moreAvailable, false);
    const twoDays = (await run("list_slots", { doctorId: doctor.id, date: "2030-01-07", days: 2 })).body;
    assert.equal(slotsOf(twoDays).length, MAX_SLOTS_RETURNED);
    assert.equal(twoDays.moreAvailable, true);
    assert.equal(slotsOf(twoDays)[7]?.when, "Tuesday 8 January at 09:00");

    assert.equal(refusal((await run("list_slots", { doctorId: "6f1d3c8e-2b7a-4c1e-9f00-000000000000" })).outcome), "doctor_not_found");
    const tooLong = await run("list_slots", { doctorId: doctor.id, days: 30 });
    assert.equal(tooLong.outcome.ok ? "" : tooLong.outcome.failure, "invalid-arguments");
  });

  it("every patient tool refuses until the caller is verified", async () => {
    const { open, doctor } = await setup();
    const { run } = open();
    const slot = slotsOf((await run("list_slots", { doctorId: doctor.id })).body)[0];
    assert.ok(slot);
    assert.equal(refusal((await run("list_my_appointments")).outcome), "not_verified");
    assert.equal(refusal((await run("book_appointment", { doctorId: doctor.id, startsAt: slot.startsAt })).outcome), "not_verified");
    assert.equal(refusal((await run("cancel_appointment", { appointmentId: "6f1d3c8e-2b7a-4c1e-9f00-000000000000" })).outcome), "not_verified");
    assert.equal(refusal((await run("reschedule_appointment", { appointmentId: "6f1d3c8e-2b7a-4c1e-9f00-000000000000", startsAt: slot.startsAt })).outcome), "not_verified");
    assert.match((await run("list_my_appointments")).outcome.content, /verify_identity/);
  });

  it("verify_identity: name + date of birth among the patients of the caller's number; answers only true/false", async () => {
    const { open, ana, child } = await setup();
    const { run, session } = open();
    const wrong = await run("verify_identity", { fullName: "Ana Rivera", dateOfBirth: "1985-03-06" });
    assert.deepEqual(wrong.body, { verified: false, attemptsLeft: MAX_VERIFICATION_ATTEMPTS - 1 });
    assert.equal(session.verifiedPatientId, null);
    assert.deepEqual((await run("verify_identity", { fullName: "ana rivera", dateOfBirth: "1985-03-05" })).body, { verified: true });
    assert.equal(session.verifiedPatientId, ana.id);
    // A parent calling for a child proves the child's details: the session switches patient.
    assert.deepEqual((await run("verify_identity", { fullName: "Ben Rivera", dateOfBirth: "2015-06-01" })).body, { verified: true });
    assert.equal(session.verifiedPatientId, child.id);
  });

  it("verify_identity: someone else's details from this number fail the same way; another registered number can be given", async () => {
    const { open, stranger } = await setup();
    const { run, session } = open();
    // Carl exists, but not behind this number: the same answer as a wrong birthday.
    assert.deepEqual((await run("verify_identity", { fullName: "Carl Other", dateOfBirth: "1970-01-01" })).body, { verified: false, attemptsLeft: 2 });
    assert.deepEqual((await run("verify_identity", { fullName: "Carl Other", dateOfBirth: "1970-01-01", phone: OTHER_PHONE })).body, { verified: true });
    assert.equal(session.verifiedPatientId, stranger.id);
  });

  it("verify_identity: a browser call has no number (asks for one); three failures lock it", async () => {
    const { open } = await setup();
    const { run, session } = open(null);
    const noPhone = await run("verify_identity", { fullName: "Ana Rivera", dateOfBirth: "1985-03-05" });
    assert.equal(refusal(noPhone.outcome), "phone_needed");
    assert.equal(session.failedVerifications, 0); // not an attempt
    for (let attempt = 1; attempt <= MAX_VERIFICATION_ATTEMPTS; attempt += 1) {
      const body = (await run("verify_identity", { fullName: "Ana Rivera", dateOfBirth: "1999-01-01", phone: CALLER_PHONE })).body;
      assert.deepEqual(body, { verified: false, attemptsLeft: MAX_VERIFICATION_ATTEMPTS - attempt });
    }
    // Locked: even the right details are refused now.
    const locked = await run("verify_identity", { fullName: "Ana Rivera", dateOfBirth: "1985-03-05", phone: CALLER_PHONE });
    assert.equal(refusal(locked.outcome), "verification_locked");
    assert.match(locked.outcome.content, /transfer_to_human/);
    assert.equal(session.verifiedPatientId, null);
  });

  it("book_appointment: books for the verified patient as the call's principal; a repeat in the call does not book twice", async () => {
    const { open, doctor, ana, appointmentRepository } = await setup();
    const { run, session } = open();
    await run("verify_identity", { fullName: "Ana Rivera", dateOfBirth: "1985-03-05" });
    const slot = slotsOf((await run("list_slots", { doctorId: doctor.id, date: "2030-01-08" })).body)[2];
    assert.ok(slot);
    const first = await run("book_appointment", { doctorId: doctor.id, startsAt: slot.startsAt, reason: "Check-up" });
    assert.equal(first.body.booked, true);
    assert.equal(first.body.doctor, "Dr. Nadia Hossain");
    assert.equal(first.body.when, "Tuesday 8 January at 10:00");
    assert.equal(first.body.alreadyBookedInThisCall, false);
    // The same slot in another spelling (offset instead of Z) is the same request.
    const again = await run("book_appointment", { doctorId: doctor.id, startsAt: "2030-01-08T10:00:00+06:00", reason: "Check-up" });
    assert.equal(again.body.appointmentId, first.body.appointmentId);
    assert.equal(again.body.alreadyBookedInThisCall, true);

    const stored = await appointmentRepository.findById(String(first.body.appointmentId));
    assert.equal(stored?.patientId, ana.id);
    assert.equal(stored?.createdBy, session.actor.id);
    const { totalRecords } = await appointmentRepository.findPage({ page: 1, pageSize: 10, sortOrder: "asc", patientId: ana.id });
    assert.equal(totalRecords, 1);
    // The slot is gone from list_slots.
    const after = slotsOf((await run("list_slots", { doctorId: doctor.id, date: "2030-01-08" })).body);
    assert.equal(after.some((item) => item.startsAt === slot.startsAt), false);
  });

  it("book_appointment: the same time booked again after cancelling or moving it in this call is a NEW booking, not a replay", async () => {
    const { open, doctor } = await setup();
    const { run } = open();
    await run("verify_identity", { fullName: "Ana Rivera", dateOfBirth: "1985-03-05" });
    const startsAt = "2030-01-08T03:00:00.000Z";
    const first = (await run("book_appointment", { doctorId: doctor.id, startsAt })).body;
    assert.equal((await run("cancel_appointment", { appointmentId: first.appointmentId })).body.cancelled, true);

    const second = (await run("book_appointment", { doctorId: doctor.id, startsAt })).body;
    assert.deepEqual([second.booked, second.alreadyBookedInThisCall], [true, false]);
    assert.notEqual(second.appointmentId, first.appointmentId);
    // A repeat now replays the second booking (still there).
    const repeat = (await run("book_appointment", { doctorId: doctor.id, startsAt })).body;
    assert.deepEqual([repeat.appointmentId, repeat.alreadyBookedInThisCall], [second.appointmentId, true]);

    // Moved away, then the old time again: booked anew.
    await run("reschedule_appointment", { appointmentId: second.appointmentId, startsAt: "2030-01-08T04:00:00.000Z" });
    const third = (await run("book_appointment", { doctorId: doctor.id, startsAt })).body;
    assert.deepEqual([third.booked, third.alreadyBookedInThisCall], [true, false]);
    assert.notEqual(third.appointmentId, second.appointmentId);
    const mine = (await run("list_my_appointments")).body.appointments as { appointmentId: string }[];
    assert.deepEqual(new Set(mine.map((item) => item.appointmentId)), new Set([second.appointmentId, third.appointmentId]));
  });

  it("book_appointment: a slot taken meanwhile, an off-grid time and a past time are refusals the model can act on", async () => {
    const { open, doctor } = await setup();
    const first = open();
    const second = open();
    for (const { run } of [first, second]) await run("verify_identity", { fullName: "Ana Rivera", dateOfBirth: "1985-03-05" });
    assert.equal((await first.run("book_appointment", { doctorId: doctor.id, startsAt: "2030-01-08T03:00:00.000Z" })).body.booked, true);
    const taken = await second.run("book_appointment", { doctorId: doctor.id, startsAt: "2030-01-08T03:00:00.000Z" });
    assert.equal(refusal(taken.outcome), "slot_unavailable");
    assert.match(taken.outcome.content, /list_slots/);
    assert.equal(refusal((await second.run("book_appointment", { doctorId: doctor.id, startsAt: "2030-01-08T03:10:00.000Z" })).outcome), "invalid_time");
    assert.equal(refusal((await second.run("book_appointment", { doctorId: doctor.id, startsAt: "2030-01-07T02:00:00.000Z" })).outcome), "invalid_time");
    assert.equal(refusal((await second.run("book_appointment", { doctorId: "6f1d3c8e-2b7a-4c1e-9f00-000000000000", startsAt: "2030-01-08T04:00:00.000Z" })).outcome), "doctor_not_found");
  });

  it("list / reschedule / cancel reach only the verified patient's appointments ('missing' and 'not yours' look the same)", async () => {
    const { open, doctor, other } = await setup();
    const anaCall = open();
    await anaCall.run("verify_identity", { fullName: "Ana Rivera", dateOfBirth: "1985-03-05" });
    const booked = (await anaCall.run("book_appointment", { doctorId: doctor.id, startsAt: "2030-01-08T03:30:00.000Z" })).body;
    await anaCall.run("book_appointment", { doctorId: other.id, startsAt: "2030-01-07T05:00:00.000Z" });

    const carlCall = open(OTHER_PHONE);
    await carlCall.run("verify_identity", { fullName: "Carl Other", dateOfBirth: "1970-01-01" });
    assert.deepEqual((await carlCall.run("list_my_appointments")).body, { appointments: [], moreAppointments: false });
    const notYours = await carlCall.run("cancel_appointment", { appointmentId: booked.appointmentId });
    const missing = await carlCall.run("cancel_appointment", { appointmentId: "6f1d3c8e-2b7a-4c1e-9f00-000000000000" });
    assert.equal(refusal(notYours.outcome), "appointment_not_found");
    assert.equal(notYours.outcome.content, missing.outcome.content);
    assert.equal(refusal((await carlCall.run("reschedule_appointment", { appointmentId: booked.appointmentId, startsAt: "2030-01-08T06:00:00.000Z" })).outcome), "appointment_not_found");

    const mine = (await anaCall.run("list_my_appointments")).body.appointments as { appointmentId: string; doctor: string; when: string }[];
    assert.deepEqual(mine.map((item) => [item.doctor, item.when]), [
      ["Dr. Omar Faruk", "Monday 7 January at 11:00"],
      ["Dr. Nadia Hossain", "Tuesday 8 January at 09:30"],
    ]);
    const moved = await anaCall.run("reschedule_appointment", { appointmentId: booked.appointmentId, startsAt: "2030-01-08T06:00:00.000Z" });
    assert.deepEqual(moved.body, { rescheduled: true, appointmentId: booked.appointmentId, when: "Tuesday 8 January at 12:00" });
    const cancelled = await anaCall.run("cancel_appointment", { appointmentId: booked.appointmentId });
    assert.deepEqual(cancelled.body, { cancelled: true, appointmentId: booked.appointmentId, when: "Tuesday 8 January at 12:00" });
    assert.equal(refusal((await anaCall.run("reschedule_appointment", { appointmentId: booked.appointmentId, startsAt: "2030-01-08T06:30:00.000Z" })).outcome), "not_changeable");
    assert.equal(((await anaCall.run("list_my_appointments")).body.appointments as unknown[]).length, 1);
  });

  it("transfer_to_human: the first reason is kept and the listener is told once", async () => {
    const { open, handoffs } = await setup();
    const { run, session } = open();
    assert.deepEqual((await run("transfer_to_human", { reason: "emergency" })).body, { transferring: true, message: "Tell the caller you are transferring them to a member of staff now." });
    await run("transfer_to_human", { reason: "caller-request" });
    assert.deepEqual(session.handoff, { reason: "emergency", at: NOW });
    assert.equal(handoffs.length, 1);
  });

  it("a whole turn through the engine: verify → slots → book; the log names the tools, never the caller's details", async () => {
    const { open, doctor } = await setup();
    const { tools, session } = open();
    const startsAt = "2030-01-08T04:00:00.000Z";
    const provider = createSimulatedLlmProvider({
      script: [
        { toolCalls: [{ name: "list_my_appointments", arguments: {} }] },
        { toolCalls: [{ name: "verify_identity", arguments: { fullName: "Ana Rivera", dateOfBirth: "1985-03-05" } }] },
        { toolCalls: [{ name: "list_slots", arguments: { doctorId: doctor.id, date: "2030-01-08" } }, { name: "book_appointment", arguments: { doctorId: doctor.id, startsAt, reason: "Persistent cough" } }] },
        { text: "You're booked with Dr. Nadia Hossain on Tuesday 8 January at 10:00." },
      ],
    });
    const engine = new ConversationEngine({ provider, tools, language: "en", maxOutputTokens: 256, maxToolRounds: 4, turnTimeoutMs: 20_000 });
    const conversation = new Conversation({ callId: session.callId, prompt: { version: "test-v1", text: "Test receptionist." } });
    let text = "";
    const output = await captureOutput(async () => {
      text = (await engine.respond(conversation, "I'm Ana Rivera, born 5 March 1985. Book me with Dr Hossain on Tuesday at ten, I have a persistent cough.")).text;
    });
    assert.equal(text, "You're booked with Dr. Nadia Hossain on Tuesday 8 January at 10:00.");
    assert.match(output, /"tools":\["list_my_appointments:not_verified","verify_identity","list_slots","book_appointment"\]/);
    assert.match(output, /Caller identity verified/);
    assert.match(output, /Appointment booked/);
    for (const secret of ["Rivera", "1985", "cough", CALLER_PHONE, "0100123"]) assert.equal(output.includes(secret), false, secret);
  });
});
