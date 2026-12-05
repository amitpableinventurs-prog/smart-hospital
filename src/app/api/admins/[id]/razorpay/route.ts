import { ApiError, handle, ok, readJson } from "@/lib/api";
import { getAccount, parseProvider, removeAccount, saveAccount, serializeAccount } from "@/lib/razorpay";
import { requireUser } from "@/lib/session";
import { isObjectId } from "@/lib/validation";
import { User } from "@/models/User";

type Ctx = { params: Promise<{ id: string }> };

async function adminId(params: Ctx["params"]) {
  const { id } = await params;
  if (!isObjectId(id) || !(await User.exists({ _id: id, role: "admin" }))) throw new ApiError(404, "Admin not found");
  return id;
}

const providerOf = (req: Request) => parseProvider(new URL(req.url).searchParams.get("provider"));

/** Super admin views / sets / removes an admin's own gateway account (?provider=razorpay|cashfree). */
export const GET = handle<Ctx>(async (req, { params }) => {
  await requireUser({ superAdmin: true });
  const provider = providerOf(req);
  return ok(serializeAccount(await getAccount(await adminId(params), provider), provider));
});

export const PUT = handle<Ctx>(async (req, { params }) => {
  const me = await requireUser({ superAdmin: true });
  return ok(await saveAccount(await adminId(params), providerOf(req), await readJson(req), me, req));
});

export const DELETE = handle<Ctx>(async (req, { params }) => {
  const me = await requireUser({ superAdmin: true });
  return ok(await removeAccount(await adminId(params), providerOf(req), me, req));
});
