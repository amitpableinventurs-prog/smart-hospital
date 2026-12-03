import "server-only";
import { ApiError } from "../api";
import type { ModuleKey } from "../modules";
import { canAccess, requireUser } from "../session";

/**
 * ABHA work happens at the registration desk too, so it is open to the
 * Patients module as well as the ABDM module; everything else needs ABDM.
 */
export async function requireAbdmUser(modules: ModuleKey[] = ["abdm"]) {
  const user = await requireUser();
  if (!modules.some((m) => canAccess(user, m))) throw new ApiError(403, "You are not assigned to the ABDM module.");
  return user;
}

export const ABHA_MODULES: ModuleKey[] = ["abdm", "patients"];
