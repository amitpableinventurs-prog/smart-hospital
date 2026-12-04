import { ApiError, handle, ok, readJson } from "@/lib/api";
import * as abha from "@/lib/abdm/abha";
import { ABHA_MODULES, requireAbdmUser } from "@/lib/abdm/access";
import { connectDB } from "@/lib/db";

/**
 * ABHA desk steps. Body: { action, flowId?, ... }.
 * Aadhaar numbers and OTPs are passed straight to ABDM (encrypted) and never stored.
 */
export const POST = handle(async (req) => {
  const user = await requireAbdmUser(ABHA_MODULES);
  await connectDB();
  const b = await readJson(req);
  switch (b.action) {
    case "enrol-otp":
      return ok(await abha.enrolRequestOtp(user, b.aadhaar));
    case "enrol-verify":
      return ok(await abha.enrolVerify(user, b.flowId, b.otp, b.mobile));
    case "mobile-otp":
      return ok(await abha.enrolMobileOtp(user, b.flowId));
    case "mobile-verify":
      return ok(await abha.enrolMobileVerify(user, b.flowId, b.otp));
    case "address-suggestions":
      return ok(await abha.addressSuggestions(user, b.flowId));
    case "address-create":
      return ok(await abha.addressCreate(user, b.flowId, b.address));
    case "login-otp":
      return ok(await abha.loginRequestOtp(user, b.method, b.value));
    case "login-verify":
      return ok(await abha.loginVerify(user, b.flowId, b.otp));
    case "choose-account":
      return ok(await abha.loginChooseAccount(user, b.flowId, b.abhaNumber));
    case "state":
      return ok(await abha.flowState(user, b.flowId));
    case "card":
      return ok(await abha.abhaCard(user, b.flowId));
    case "link":
      return ok(await abha.linkAbha(user, req, b.flowId, b.patientId));
    default:
      throw new ApiError(400, "Unknown action");
  }
});
