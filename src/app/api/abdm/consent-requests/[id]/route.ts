import { handle, ok, readJson } from "@/lib/api";
import { requireAbdmUser } from "@/lib/abdm/access";
import { consentRequestDetail, refreshConsentRequest } from "@/lib/abdm/hiu";
import { connectDB } from "@/lib/db";

type Ctx = { params: Promise<{ id: string }> };

/** The request, its consent artefacts and the records received (decrypted FHIR bundles). */
export const GET = handle<Ctx>(async (req, { params }) => {
  const user = await requireAbdmUser();
  await connectDB();
  return ok(await consentRequestDetail(user, req, (await params).id));
});

/** { action: "status" | "fetch" } */
export const POST = handle<Ctx>(async (req, { params }) => {
  await requireAbdmUser();
  await connectDB();
  const { action } = await readJson(req);
  return ok(await refreshConsentRequest((await params).id, action));
});
