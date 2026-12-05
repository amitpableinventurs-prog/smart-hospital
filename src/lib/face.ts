import "server-only";
import { randomBytes } from "node:crypto";
import { Types } from "mongoose";
import { ApiError, escapeRegex, pagination, parsePaging } from "./api";
import { logActivity } from "./audit";
import { recordKioskPunch, wallNow } from "./biometric";
import { orgInfo } from "./org";
import type { SessionUser } from "./session";
import { isObjectId } from "./validation";
import { FaceKiosk, FaceProfile, KIOSK_STATUSES } from "@/models/biometric";
import { getRecordModel } from "@/models/records";

/**
 * Face attendance kiosks. The browser (face-api, open source) turns a face into 128 numbers;
 * only those numbers reach the server, which keeps a few per employee and compares a kiosk's
 * numbers with them. No photo is sent or stored.
 *
 * Distances are Euclidean between descriptors: the same person is usually below 0.4,
 * different people above 0.6. A kiosk match needs MATCH_DISTANCE and a clear lead over
 * the next-closest employee, so two look-alikes are refused rather than mixed up.
 */

type Doc = Record<string, unknown> & { _id: Types.ObjectId };

const Staff = () => getRecordModel("hr", "staff")!;
const DESCRIPTOR_LENGTH = 128;
export const MATCH_DISTANCE = 0.5;
const MATCH_MARGIN = 0.06;
/** Enrolling a face this close to someone else's is refused as a duplicate. */
const DUPLICATE_DISTANCE = 0.42;
/** Samples of one enrolment must agree with each other at least this well. */
const SAMPLE_AGREEMENT = 0.55;
const MIN_SAMPLES = 3;
const MAX_SAMPLES = 5;
/** The same person standing at the kiosk is recognised many times; one punch a minute is kept. */
const REPEAT_MS = 60_000;
const ACTIVE_STAFF = ["Active", "On Leave", "Notice Period"];

function fail(errors: Record<string, string>, message = "Please correct the highlighted fields"): never {
  throw new ApiError(422, message, errors);
}

function text(v: unknown, max: number) {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}

function descriptor(v: unknown): number[] | null {
  if (!Array.isArray(v) || v.length !== DESCRIPTOR_LENGTH) return null;
  const out = v.map(Number);
  return out.every((x) => Number.isFinite(x) && Math.abs(x) < 2) ? out : null;
}

function distance(a: number[], b: number[]) {
  let sum = 0;
  for (let i = 0; i < DESCRIPTOR_LENGTH; i++) {
    const d = a[i] - b[i];
    sum += d * d;
  }
  return Math.sqrt(sum);
}

/* ======================= enrolled faces (cached) ======================= */

interface Enrolled {
  staff: Types.ObjectId;
  descriptors: number[][];
}

let cache: { at: number; rows: Enrolled[] } | null = null;
const CACHE_MS = 30_000;

async function enrolled(): Promise<Enrolled[]> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.rows;
  const rows = (await FaceProfile.find().select("staff descriptors").lean()) as unknown as Enrolled[];
  cache = { at: Date.now(), rows };
  return rows;
}

function closest(rows: Enrolled[], probe: number[], except?: string) {
  const ranked = rows
    .filter((r) => String(r.staff) !== except)
    .map((r) => ({ staff: r.staff, distance: Math.min(...r.descriptors.map((d) => distance(d, probe))) }))
    .sort((a, b) => a.distance - b.distance);
  return { best: ranked[0] ?? null, next: ranked[1] ?? null };
}

/* ======================= enrolment (HR) ======================= */

/** Employees with whether their face is enrolled: ?search=&enrolled=yes|no&page= */
export async function listFaceStaff(url: URL) {
  const { page, limit, skip } = parsePaging(url, 25);
  const filter: Record<string, unknown> = { status: { $in: ACTIVE_STAFF } };
  const q = text(url.searchParams.get("search"), 60);
  if (q) {
    const rx = new RegExp(escapeRegex(q), "i");
    filter.$or = [{ fullName: rx }, { code: rx }, { designation: rx }, { department: rx }];
  }
  const profiles = await FaceProfile.find().select("staff descriptors updatedAt enrolledByName").lean();
  const byStaff = new Map(profiles.map((p) => [String(p.staff), p]));
  const want = url.searchParams.get("enrolled");
  if (want === "yes") filter._id = { $in: profiles.map((p) => p.staff) };
  if (want === "no") filter._id = { $nin: profiles.map((p) => p.staff) };
  const [rows, total] = await Promise.all([
    Staff().find(filter).sort({ fullName: 1 }).skip(skip).limit(limit).select("code fullName designation department").lean<Doc[]>(),
    Staff().countDocuments(filter),
  ]);
  return {
    items: rows.map((s) => {
      const p = byStaff.get(String(s._id));
      return {
        id: String(s._id),
        code: (s.code as string) ?? null,
        name: String(s.fullName ?? ""),
        designation: (s.designation as string) ?? null,
        department: (s.department as string) ?? null,
        enrolled: !!p,
        samples: p?.descriptors?.length ?? 0,
        enrolledAt: p?.updatedAt instanceof Date ? p.updatedAt.toISOString() : null,
        enrolledByName: p?.enrolledByName ?? null,
      };
    }),
    pagination: pagination(page, limit, total),
  };
}

/** { staffId, descriptors: number[128][] } — 3 to 5 samples taken by the enrolment camera. */
export async function enrolFace(body: Record<string, unknown>, user: SessionUser, req: Request) {
  if (!isObjectId(body.staffId)) fail({ staffId: "Select the employee" });
  const staff = await Staff().findById(body.staffId).select("code fullName status").lean<Doc>();
  if (!staff) throw new ApiError(404, "Employee not found");
  const raw = Array.isArray(body.descriptors) ? body.descriptors : [];
  const samples = raw.map(descriptor);
  if (samples.length < MIN_SAMPLES || samples.length > MAX_SAMPLES || samples.some((d) => !d)) {
    fail({ descriptors: `Capture ${MIN_SAMPLES} to ${MAX_SAMPLES} clear samples of the face` }, "The face samples could not be read");
  }
  const list = samples as number[][];
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      if (distance(list[i], list[j]) > SAMPLE_AGREEMENT) {
        fail({ descriptors: "The samples do not look like the same face. Retake them with only this employee in front of the camera." }, "Samples do not match each other");
      }
    }
  }
  // One face, one employee: a duplicate would let one person punch for two.
  const others = (await FaceProfile.find({ staff: { $ne: staff._id } }).select("staff descriptors").lean()) as unknown as Enrolled[];
  let clash: { staff: Types.ObjectId; distance: number } | null = null;
  for (const d of list) {
    const { best } = closest(others, d);
    if (best && best.distance < DUPLICATE_DISTANCE && (!clash || best.distance < clash.distance)) clash = best;
  }
  if (clash) {
    const who = await Staff().findById(clash.staff).select("code fullName").lean<Doc>();
    fail({ descriptors: `This face is already enrolled for ${who?.fullName ?? "another employee"}${who?.code ? ` (${who.code})` : ""}. Remove that enrolment first if it is wrong.` }, "Face already enrolled");
  }

  const existed = await FaceProfile.exists({ staff: staff._id });
  await FaceProfile.updateOne({ staff: staff._id }, { $set: { descriptors: list, enrolledByName: user.name } }, { upsert: true });
  cache = null;
  await logActivity({
    req, user, action: existed ? "update" : "create", module: "hr", resource: "face_profiles", entityId: String(staff._id), entityLabel: String(staff.code ?? staff.fullName),
    summary: `${existed ? "Re-enrolled" : "Enrolled"} the face of ${staff.fullName} for kiosk attendance (${list.length} samples)`,
  });
  return { staffId: String(staff._id), samples: list.length };
}

export async function removeFace(staffId: unknown, user: SessionUser, req: Request) {
  if (!isObjectId(staffId)) throw new ApiError(404, "Employee not found");
  const staff = await Staff().findById(staffId).select("code fullName").lean<Doc>();
  const res = await FaceProfile.deleteOne({ staff: staffId });
  if (!res.deletedCount) throw new ApiError(404, "No face is enrolled for this employee");
  cache = null;
  await logActivity({
    req, user, action: "delete", module: "hr", resource: "face_profiles", entityId: String(staffId), entityLabel: String(staff?.code ?? staff?.fullName ?? staffId),
    summary: `Removed the enrolled face of ${staff?.fullName ?? "an employee"}`,
  });
  return { removed: true };
}

/* ======================= kiosks (HR) ======================= */

const newToken = () => randomBytes(24).toString("base64url");

function kioskOut(k: Record<string, unknown>) {
  return {
    id: String(k._id),
    name: String(k.name ?? ""),
    location: (k.location as string) ?? null,
    token: String(k.token),
    status: k.status as (typeof KIOSK_STATUSES)[number],
    lastSeenAt: k.lastSeenAt instanceof Date ? k.lastSeenAt.toISOString() : null,
    lastIp: (k.lastIp as string) ?? null,
    lastPunchAt: k.lastPunchAt instanceof Date ? k.lastPunchAt.toISOString().slice(0, 16).replace("T", " ") : null,
    punchCount: Number(k.punchCount ?? 0),
    createdByName: (k.createdByName as string) ?? null,
  };
}

export async function listKiosks() {
  const rows = await FaceKiosk.find().sort({ status: 1, name: 1 }).lean();
  return rows.map((k) => kioskOut(k as Record<string, unknown>));
}

/** { id?, name, location?, status?, newLink? } — newLink issues a fresh link and stops the old one. */
export async function saveKiosk(body: Record<string, unknown>, user: SessionUser, req: Request) {
  const name = text(body.name, 60);
  const location = text(body.location, 80);
  const status = String(body.status ?? "Active");
  if (!name) fail({ name: "Name the kiosk, e.g. Staff entrance" });
  if (!(KIOSK_STATUSES as readonly string[]).includes(status)) fail({ status: "Choose Active or Disabled" });

  let kiosk;
  if (body.id) {
    kiosk = isObjectId(body.id) ? await FaceKiosk.findById(body.id) : null;
    if (!kiosk) throw new ApiError(404, "Kiosk not found");
  } else {
    kiosk = new FaceKiosk({ token: newToken(), createdByName: user.name });
  }
  const isNew = kiosk.isNew;
  const relinked = !isNew && body.newLink === true;
  kiosk.name = name;
  kiosk.location = location || undefined;
  kiosk.status = status;
  if (relinked) kiosk.token = newToken();
  await kiosk.save();
  await logActivity({
    req, user, action: isNew ? "create" : "update", module: "hr", resource: "face_kiosks", entityId: String(kiosk._id), entityLabel: name,
    summary: `${isNew ? "Added" : "Updated"} face kiosk ${name}${relinked ? " — issued a new link; the old one stopped working" : ""}${status === "Disabled" ? " — disabled" : ""}`,
  });
  return kioskOut(kiosk.toObject() as Record<string, unknown>);
}

/* ======================= the kiosk itself (public, by link) ======================= */

async function kioskByToken(token: string) {
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) throw new ApiError(404, "This kiosk link is not valid");
  const kiosk = await FaceKiosk.findOne({ token });
  if (!kiosk) throw new ApiError(404, "This kiosk link is not valid. Ask HR for the current link.");
  if (kiosk.status !== "Active") throw new ApiError(403, "This kiosk is switched off. Ask HR to enable it.");
  return kiosk;
}

async function seen(kiosk: Awaited<ReturnType<typeof kioskByToken>>, ip: string) {
  if (!kiosk.lastSeenAt || Date.now() - kiosk.lastSeenAt.getTime() > 60_000 || kiosk.lastIp !== ip) {
    await FaceKiosk.updateOne({ _id: kiosk._id }, { $set: { lastSeenAt: new Date(), lastIp: ip } });
  }
}

export async function kioskInfo(token: string, ip: string) {
  const kiosk = await kioskByToken(token);
  await seen(kiosk, ip);
  const rows = await enrolled();
  return { name: kiosk.name as string, location: (kiosk.location as string) ?? null, hospital: orgInfo().name, enrolled: rows.length, matchDistance: MATCH_DISTANCE };
}

/** Requests per kiosk per minute; a kiosk sends at most one every couple of seconds. */
const RATE_LIMIT = 40;
const hits = new Map<string, number[]>();
function limited(key: string) {
  const now = Date.now();
  const recent = (hits.get(key) ?? []).filter((t) => now - t < 60_000);
  recent.push(now);
  hits.set(key, recent);
  if (hits.size > 500) hits.clear();
  return recent.length > RATE_LIMIT;
}

/** { descriptor: number[128] } from the kiosk camera → the employee it matches and their punch. */
export async function kioskPunch(token: string, body: Record<string, unknown>, ip: string) {
  const kiosk = await kioskByToken(token);
  if (limited(String(kiosk._id))) throw new ApiError(429, "Too many attempts. Wait a moment.");
  const probe = descriptor(body.descriptor);
  if (!probe) throw new ApiError(400, "Face data could not be read");
  await seen(kiosk, ip);

  const { best, next } = closest(await enrolled(), probe);
  if (!best || best.distance > MATCH_DISTANCE) return { matched: false as const, reason: "not-enrolled" as const };
  if (next && next.distance - best.distance < MATCH_MARGIN) return { matched: false as const, reason: "unsure" as const };

  const at = wallNow();
  const result = await recordKioskPunch(best.staff, { id: kiosk._id, name: kiosk.name as string }, at, best.distance, REPEAT_MS);
  if (result.inserted) {
    await FaceKiosk.updateOne({ _id: kiosk._id }, { $inc: { punchCount: 1 }, $max: { lastPunchAt: at } });
  }
  return { matched: true as const, ...result };
}
