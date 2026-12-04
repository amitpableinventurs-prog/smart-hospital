import { handle, ok, readJson } from "@/lib/api";
import { requireAbdmUser } from "@/lib/abdm/access";
import { listConsentRequests } from "@/lib/abdm/desk";
import { createConsentRequest } from "@/lib/abdm/hiu";
import { connectDB } from "@/lib/db";

export const GET = handle(async (req) => {
  await requireAbdmUser();
  await connectDB();
  return ok(await listConsentRequests(new URL(req.url)));
});

/** Ask a patient (through their ABHA app) to share records held by other facilities. */
export const POST = handle(async (req) => {
  const user = await requireAbdmUser();
  await connectDB();
  return ok(await createConsentRequest(user, req, await readJson(req)), { status: 201 });
});
