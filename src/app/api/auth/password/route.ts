import bcrypt from "bcryptjs";
import { after } from "next/server";
import { ApiError, handle, ok, readJson } from "@/lib/api";
import { logActivity } from "@/lib/audit";
import { signSession } from "@/lib/auth";
import { setSessionCookie } from "@/lib/session-cookie";
import { passwordChangedMail, sendMail } from "@/lib/mail";
import { requireUser } from "@/lib/session";
import { validatePassword } from "@/lib/validation";
import { User } from "@/models/User";

/** Change your own password. Other sessions are signed out; this one is re-issued. */
export const POST = handle(async (req) => {
  const me = await requireUser();
  const body = await readJson(req);
  const current = typeof body.currentPassword === "string" ? body.currentPassword : "";
  const next = body.newPassword;

  const pwError = validatePassword(next);
  if (pwError) throw new ApiError(422, pwError, { newPassword: pwError });

  const user = await User.findById(me.id).select("+passwordHash");
  if (!user || !(await bcrypt.compare(current, user.passwordHash))) {
    throw new ApiError(422, "Current password is incorrect", { currentPassword: "Current password is incorrect" });
  }

  user.passwordHash = await bcrypt.hash(String(next), 12);
  user.tokenVersion = (user.tokenVersion ?? 0) + 1;
  await user.save();
  await logActivity({ req, user: me, action: "password_change", module: "system", summary: "Changed own password" });

  // A security notice by email, after the response (the password itself is not sent: the user chose it).
  after(() => sendMail(passwordChangedMail({ name: me.name, email: me.email, at: new Date() })));
  const res = ok({ changed: true });
  setSessionCookie(res, req, await signSession({ sub: me.id, role: me.role, tv: user.tokenVersion }));
  return res;
});
