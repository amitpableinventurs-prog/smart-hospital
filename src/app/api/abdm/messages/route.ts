import { handle, ok } from "@/lib/api";
import { requireAbdmUser } from "@/lib/abdm/access";
import { listMessages } from "@/lib/abdm/desk";
import { connectDB } from "@/lib/db";

/** Gateway calls and callbacks (no clinical content), newest first. */
export const GET = handle(async (req) => {
  await requireAbdmUser();
  await connectDB();
  const { rows, pagination } = await listMessages(new URL(req.url));
  return ok(rows, { pagination });
});
