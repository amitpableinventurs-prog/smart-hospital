import { handle, ok } from "@/lib/api";
import { settingsAction } from "@/lib/abdm/desk";
import { connectDB } from "@/lib/db";
import { requireUser } from "@/lib/session";

type Ctx = { params: Promise<{ action: string }> };

/** test (gateway session) · bridge (register the bridge URL) · services (HIP/HIU linked to the bridge) */
export const POST = handle<Ctx>(async (req, { params }) => {
  const user = await requireUser({ superAdmin: true });
  await connectDB();
  return ok(await settingsAction(user, req, (await params).action));
});
