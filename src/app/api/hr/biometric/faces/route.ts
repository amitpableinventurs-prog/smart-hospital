import { handle, ok, readJson } from "@/lib/api";
import { connectDB } from "@/lib/db";
import { enrolFace, listFaceStaff, removeFace } from "@/lib/face";
import { requireUser } from "@/lib/session";

/** Employees and whether their face is enrolled: ?search=&enrolled=yes|no&page= */
export const GET = handle(async (req) => {
  await requireUser({ module: "hr" });
  await connectDB();
  const { items, pagination } = await listFaceStaff(new URL(req.url));
  return ok(items, { pagination });
});

/** Enrol or re-enrol: { staffId, descriptors: number[128][] } (3–5 samples, computed in the browser). */
export const POST = handle(async (req) => {
  const user = await requireUser({ module: "hr" });
  const body = await readJson(req);
  await connectDB();
  return ok(await enrolFace(body, user, req));
});

/** ?staffId= — forget an employee's face. */
export const DELETE = handle(async (req) => {
  const user = await requireUser({ module: "hr" });
  await connectDB();
  return ok(await removeFace(new URL(req.url).searchParams.get("staffId"), user, req));
});
