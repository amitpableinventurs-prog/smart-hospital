import { connection } from "next/server";
import { handleCallback } from "@/lib/abdm/callbacks";

type Ctx = { params: Promise<{ path: string[] }> };

/**
 * ABDM bridge: the gateway (and HIPs pushing data) call
 * {bridge URL}/api/v3/… . See lib/abdm/callbacks.ts for the routes.
 */
export async function POST(req: Request, { params }: Ctx) {
  await connection();
  const { path } = await params;
  try {
    return await handleCallback(req, path);
  } catch (err) {
    console.error("[abdm] callback error:", err);
    return Response.json({ error: { code: "ABDM-INTERNAL", message: "Could not process the request" } }, { status: 500 });
  }
}
