import { clientIp, handle, ok, readJson } from "@/lib/api";
import { connectDB } from "@/lib/db";
import { kioskInfo, kioskPunch } from "@/lib/face";

type Ctx = { params: Promise<{ token: string }> };

/**
 * Public: the face kiosk at /kiosk/<token>. The unguessable token is the kiosk's credential;
 * HR can switch it off or issue a new link. Only face descriptors (128 numbers) are sent.
 */
export const GET = handle<Ctx>(async (req, { params }) => {
  const { token } = await params;
  await connectDB();
  return ok(await kioskInfo(token, clientIp(req)));
});

/** { descriptor: number[128] } → the matched employee and their punch. */
export const POST = handle<Ctx>(async (req, { params }) => {
  const { token } = await params;
  const body = await readJson(req);
  await connectDB();
  return ok(await kioskPunch(token, body, clientIp(req)));
});
