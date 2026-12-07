import type { AppDependencies } from "../../dependencies.js";
import type { AppConfig } from "../../interfaces/app-config.interface.js";
import { CallService } from "./call.service.js";

/** One place that wires CallService (the Twilio webhooks in app.ts and the /calls routes share its rules). */
export function createCallService(appConfig: AppConfig, deps: Pick<AppDependencies, "callRepository" | "patientRepository" | "callEvents">): CallService {
  return new CallService({
    calls: deps.callRepository,
    patients: deps.patientRepository,
    telephony: appConfig.telephony,
    onCallChanged: deps.callEvents,
  });
}
