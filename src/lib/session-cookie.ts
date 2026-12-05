import type { NextResponse } from "next/server";
import { SESSION_COOKIE, SESSION_TTL_SECONDS } from "./auth";

/**
 * Secure cookies only travel over HTTPS. Hospital workstations open the app on
 * plain http://server-pc:3010 over the LAN, so mark the cookie Secure only when
 * the request really came over HTTPS (directly or through the HTTPS proxy).
 * COOKIE_SECURE=1 / 0 forces it either way.
 */
function secureCookie(req: Request) {
  const forced = process.env.COOKIE_SECURE;
  if (forced === "1" || forced === "0") return forced === "1";
  return new URL(req.url).protocol === "https:" || req.headers.get("x-forwarded-proto")?.split(",")[0].trim() === "https";
}

/** Sets the sign-in cookie (login, password change and session renewal all use this). */
export function setSessionCookie(res: NextResponse, req: Request, token: string) {
  res.cookies.set(SESSION_COOKIE, token, { httpOnly: true, sameSite: "lax", secure: secureCookie(req), path: "/", maxAge: SESSION_TTL_SECONDS });
}
