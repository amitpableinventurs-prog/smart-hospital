import { handle, ok } from "@/lib/api";
import { publicStatus } from "@/lib/abdm/desk";
import { connectDB } from "@/lib/db";
import { requireUser } from "@/lib/session";

/** Whether ABDM is switched on (the UI shows ABHA panels only then). */
export const GET = handle(async () => {
  await requireUser();
  await connectDB();
  return ok(await publicStatus());
});
