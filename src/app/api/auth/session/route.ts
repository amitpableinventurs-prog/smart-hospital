import { cookies } from "next/headers";
import { ApiError, handle, ok } from "@/lib/api";
import { SESSION_COOKIE, SESSION_TTL_SECONDS, signSession, verifySession } from "@/lib/auth";
import { requireUser } from "@/lib/session";
import { setSessionCookie } from "@/lib/session-cookie";

async function claims() {
  const c = await verifySession((await cookies()).get(SESSION_COOKIE)?.value);
  if (!c) throw new ApiError(401, "Your session has expired. Please sign in again.");
  return c;
}

const secondsLeft = (exp?: number) => Math.max(0, Math.round((exp ?? 0) - Date.now() / 1000));

/** How long the sign-in has left, in seconds. Reads the cookie only. */
export const GET = handle(async () => ok({ expiresIn: secondsLeft((await claims()).exp), ttl: SESSION_TTL_SECONDS }));

/** Renews the sign-in for another full shift, for a user who is still active (re-checked against the database). */
export const POST = handle(async (req) => {
  const c = await claims();
  const user = await requireUser({ allowLocked: true });
  const res = ok({ expiresIn: SESSION_TTL_SECONDS, ttl: SESSION_TTL_SECONDS });
  setSessionCookie(res, req, await signSession({ sub: user.id, role: user.role, tv: c.tv }));
  return res;
});
