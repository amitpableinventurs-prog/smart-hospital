import { handle, ok, readJson } from "@/lib/api";
import { settingsView } from "@/lib/abdm/config";
import { saveSettings } from "@/lib/abdm/desk";
import { connectDB } from "@/lib/db";
import { requireUser } from "@/lib/session";

/** Super admin: ABDM credentials, facility and bridge settings. */
export const GET = handle(async () => {
  await requireUser({ superAdmin: true });
  return ok(await settingsView());
});

export const PUT = handle(async (req) => {
  const user = await requireUser({ superAdmin: true });
  await connectDB();
  return ok(await saveSettings(user, req, await readJson(req)));
});
