import { handle, ok } from "@/lib/api";
import { billDepartments } from "@/lib/billing";
import { connectDB } from "@/lib/db";
import { requireUser } from "@/lib/session";

/** Department names for the bill form: the standard list plus those in use. */
export const GET = handle(async () => {
  await requireUser({ module: "billing" });
  await connectDB();
  return ok(await billDepartments());
});
