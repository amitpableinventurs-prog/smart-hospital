import { handle, ok } from "@/lib/api";
import { ABHA_MODULES, requireAbdmUser } from "@/lib/abdm/access";
import { listShares } from "@/lib/abdm/desk";
import { connectDB } from "@/lib/db";

/** Scan & Share queue for a day (?date=YYYY-MM-DD, default today). */
export const GET = handle(async (req) => {
  await requireAbdmUser(ABHA_MODULES);
  await connectDB();
  return ok(await listShares(new URL(req.url)));
});
