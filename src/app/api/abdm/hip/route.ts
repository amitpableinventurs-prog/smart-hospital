import { handle, ok } from "@/lib/api";
import { requireAbdmUser } from "@/lib/abdm/access";
import { listHipActivity } from "@/lib/abdm/desk";
import { connectDB } from "@/lib/db";

/** Consents other facilities hold for our records, and data transfers. */
export const GET = handle(async (req) => {
  await requireAbdmUser();
  await connectDB();
  return ok(await listHipActivity(new URL(req.url)));
});
