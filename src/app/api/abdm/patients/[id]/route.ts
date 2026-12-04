import { ApiError, handle, ok, readJson } from "@/lib/api";
import { unlinkAbha } from "@/lib/abdm/abha";
import { ABHA_MODULES, requireAbdmUser } from "@/lib/abdm/access";
import { patientAction, patientSummary } from "@/lib/abdm/desk";
import { connectDB } from "@/lib/db";

type Ctx = { params: Promise<{ id: string }> };

/** The patient's ABHA link and the records (care contexts) shared through ABDM. */
export const GET = handle<Ctx>(async (_req, { params }) => {
  await requireAbdmUser(ABHA_MODULES);
  await connectDB();
  return ok(await patientSummary((await params).id));
});

/** { action: "sync" | "sms" | "unlink" } */
export const POST = handle<Ctx>(async (req, { params }) => {
  const user = await requireAbdmUser(ABHA_MODULES);
  await connectDB();
  const { id } = await params;
  const { action } = await readJson(req);
  if (action === "unlink") {
    await unlinkAbha(user, req, id);
    return ok({ message: "ABHA unlinked" });
  }
  if (action !== "sync" && action !== "sms") throw new ApiError(400, "Unknown action");
  return ok(await patientAction(user, req, id, action));
});
