import { handle, ok, readJson } from "@/lib/api";
import { connectDB } from "@/lib/db";
import { listKiosks, saveKiosk } from "@/lib/face";
import { requireUser } from "@/lib/session";
import { FaceProfile } from "@/models/biometric";

/** Face kiosks with their links, and how many employees have a face enrolled. */
export const GET = handle(async () => {
  await requireUser({ module: "hr" });
  await connectDB();
  const [kiosks, enrolled] = await Promise.all([listKiosks(), FaceProfile.countDocuments()]);
  return ok({ kiosks, enrolled });
});

/** Add, rename, disable or re-link a kiosk: { id?, name, location?, status?, newLink? } */
export const POST = handle(async (req) => {
  const user = await requireUser({ module: "hr" });
  const body = await readJson(req);
  await connectDB();
  return ok(await saveKiosk(body, user, req));
});
