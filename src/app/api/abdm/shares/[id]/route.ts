import { handle, ok, readJson } from "@/lib/api";
import { ABHA_MODULES, requireAbdmUser } from "@/lib/abdm/access";
import { shareAction, shareProfile } from "@/lib/abdm/desk";
import { connectDB } from "@/lib/db";

type Ctx = { params: Promise<{ id: string }> };

export const GET = handle<Ctx>(async (_req, { params }) => {
  await requireAbdmUser(ABHA_MODULES);
  await connectDB();
  return ok(await shareProfile((await params).id));
});

/** { action: "match", patient } | { action: "dismiss" } */
export const POST = handle<Ctx>(async (req, { params }) => {
  const user = await requireAbdmUser(ABHA_MODULES);
  await connectDB();
  return ok(await shareAction(user, req, (await params).id, await readJson(req)));
});
