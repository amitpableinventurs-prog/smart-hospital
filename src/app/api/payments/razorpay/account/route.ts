import { handle, ok, readJson } from "@/lib/api";
import { getAccount, parseProvider, removeAccount, saveAccount, serializeAccount } from "@/lib/razorpay";
import { requireUser } from "@/lib/session";

const providerOf = (req: Request) => parseProvider(new URL(req.url).searchParams.get("provider"));

/** The caller's own gateway account (?provider=razorpay|cashfree, default razorpay) — for the super admin, the hospital account. */
function ownerOf(user: { id: string; role: string }) {
  return user.role === "super_admin" ? null : user.id;
}

export const GET = handle(async (req) => {
  const user = await requireUser();
  const provider = providerOf(req);
  return ok(serializeAccount(await getAccount(ownerOf(user), provider), provider));
});

/** { keyId, keySecret?, displayName?, enabled?, shared? } — keySecret blank keeps the saved one. */
export const PUT = handle(async (req) => {
  const user = await requireUser();
  return ok(await saveAccount(ownerOf(user), providerOf(req), await readJson(req), user, req));
});

export const DELETE = handle(async (req) => {
  const user = await requireUser();
  return ok(await removeAccount(ownerOf(user), providerOf(req), user, req));
});
