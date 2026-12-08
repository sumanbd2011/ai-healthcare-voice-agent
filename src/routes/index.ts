import { Router } from "express";

import { config } from "../config/index.js";
import { createDependencies, type AppDependencies } from "../dependencies.js";
import type { AppConfig } from "../interfaces/app-config.interface.js";
import { createAuthenticate } from "../middleware/auth.middleware.js";
import { createAppointmentRouter, createDoctorSlotsRouter } from "../modules/appointments/appointment.routes.js";
import { AppointmentService } from "../modules/appointments/appointment.service.js";
import { createAvailabilityRouter, createSettingsRouter } from "../modules/availability/availability.routes.js";
import { AvailabilityService } from "../modules/availability/availability.service.js";
import { createChatRouter } from "../modules/chat/chat.routes.js";
import { createDashboardRouter, createMeRouter } from "../modules/dashboard/dashboard.routes.js";
import { DashboardService } from "../modules/dashboard/dashboard.service.js";
import { ChatService } from "../modules/chat/chat.service.js";
import { diagnosticsRouter } from "../modules/diagnostics/diagnostics.routes.js";
import { createDoctorRouter } from "../modules/doctors/doctor.routes.js";
import { DoctorService } from "../modules/doctors/doctor.service.js";
import { createPatientRouter } from "../modules/patients/patient.routes.js";
import { PatientService } from "../modules/patients/patient.service.js";
import { createRealtimeTicketRouter } from "../modules/realtime/realtime-ticket.routes.js";
import { createRealtimeDiagnosticsRouter } from "../modules/realtime/realtime.diagnostics.routes.js";
import { createCallService } from "../modules/telephony/call-service.factory.js";
import { createBrowserCallRouter } from "../modules/telephony/browser-call/browser-call.routes.js";
import { createCallRouter } from "../modules/telephony/call.routes.js";
import { createVoiceTestRouter } from "../modules/telephony/voice-test/voice-test.routes.js";
import { createReadinessService } from "../services/readiness.service.js";
import { createHealthRouter } from "./health.routes.js";
import { systemRouter } from "./system.routes.js";

/**
 * All versioned JSON API routes. Mounted under API_PREFIX (/api/v1) in app.ts.
 * (Webhooks are mounted separately in app.ts because they need the raw body.)
 */
export function createApiRouter(
  appConfig: AppConfig = config,
  deps: AppDependencies = createDependencies(appConfig),
): Router {
  const apiRouter = Router();

  const authenticate = createAuthenticate(deps.authProvider);

  apiRouter.use(systemRouter);
  apiRouter.use(
    "/health",
    createHealthRouter(createReadinessService(deps.healthChecks, { includeReasons: !appConfig.isProduction })),
  );
  const availabilityService = new AvailabilityService(deps.doctorRepository, deps.availabilityRepository, appConfig.clinic.timeZone);
  const appointmentService = new AppointmentService({
    appointments: deps.appointmentRepository,
    availability: deps.availabilityRepository,
    doctors: deps.doctorRepository,
    patients: deps.patientRepository,
    timeZone: appConfig.clinic.timeZone,
  });
  const dashboardService = new DashboardService({
    doctors: deps.doctorRepository,
    patients: deps.patientRepository,
    availability: deps.availabilityRepository,
    appointments: deps.appointmentRepository,
    timeZone: appConfig.clinic.timeZone,
  });
  apiRouter.use("/me", createMeRouter(dashboardService, authenticate));
  apiRouter.use("/calls", createCallRouter(createCallService(appConfig, deps), deps.transcriptService, authenticate));
  apiRouter.use("/dashboard", createDashboardRouter(dashboardService, authenticate));
  apiRouter.use("/settings", createSettingsRouter(availabilityService, authenticate));
  // Doctor sub-routes first: they match only /doctors/:id/availability..., /time-off... and /slots.
  apiRouter.use("/doctors", createAvailabilityRouter(availabilityService, authenticate));
  apiRouter.use("/doctors", createDoctorSlotsRouter(appointmentService, authenticate));
  apiRouter.use("/doctors", createDoctorRouter(new DoctorService(deps.doctorRepository), authenticate));
  apiRouter.use("/appointments", createAppointmentRouter(appointmentService, authenticate));
  apiRouter.use(
    "/patients",
    createPatientRouter(
      // Doctors may read the patients they have a booked appointment with.
      new PatientService(deps.patientRepository, deps.phiAccessLog, undefined, appointmentService.isTreatingDoctor),
      authenticate,
    ),
  );
  apiRouter.use(
    "/chat",
    createChatRouter(new ChatService(deps.chatRoomRepository, deps.chatMessageRepository), authenticate),
  );
  apiRouter.use("/realtime/tickets", createRealtimeTicketRouter(deps.realtimeTicketStore, authenticate, appConfig));

  // Error and async-processing demos. Never exposed in production.
  if (!appConfig.isProduction) {
    apiRouter.use("/diagnostics/realtime", createRealtimeDiagnosticsRouter(deps.connectionManager, appConfig));
    apiRouter.use("/diagnostics", diagnosticsRouter);
    // The dashboard's "Test call" button (Twilio Voice JS SDK): a test tool, never in production.
    apiRouter.use("/telephony/browser-calls", createBrowserCallRouter(appConfig.telephony, authenticate));
    // The dashboard's "Local voice test" (browser microphone → our Media Stream, no Twilio): step 5.1.
    apiRouter.use("/telephony/voice-test", createVoiceTestRouter(appConfig.telephony, createCallService(appConfig, deps), authenticate));
  }

  return apiRouter;
}
