import "server-only";
import mongoose, { Schema, type InferSchemaType, type Model } from "mongoose";
import { defineModel } from "./define";
import { modelName } from "./records";

/**
 * Biometric attendance machines (ZKTeco / eSSL and other ADMS "push" devices)
 * and the raw punches they send. Punches are turned into daily attendance
 * marks by lib/biometric.ts.
 *
 * Machines report local wall-clock time with no zone, so `punchAt` stores that
 * wall-clock time as if it were UTC — the same convention as the attendance
 * register, whose dates are UTC midnights and times are "HH:MM" strings.
 */

export const DEVICE_STATUSES = ["Pending", "Active", "Disabled"] as const;
export const PUNCH_SOURCES = ["Device", "Import", "Kiosk"] as const;
export const KIOSK_STATUSES = ["Active", "Disabled"] as const;

const DeviceSchema = new Schema(
  {
    serialNo: { type: String, required: true, unique: true, trim: true },
    name: { type: String, trim: true },
    location: { type: String, trim: true },
    status: { type: String, enum: DEVICE_STATUSES, default: "Pending" },
    lastSeenAt: Date,
    lastIp: String,
    lastPunchAt: Date,
    /** Last ATTLOG stamp the machine reported; sent back so it does not re-upload old logs. */
    attlogStamp: String,
    punchCount: { type: Number, default: 0 },
    approvedByName: String,
  },
  { timestamps: true, collection: "hr_biometric_devices" }
);

export const BiometricDevice: Model<InferSchemaType<typeof DeviceSchema>> =
  mongoose.models.HrBiometricDevice ?? mongoose.model("HrBiometricDevice", DeviceSchema);

const PunchSchema = new Schema(
  {
    /** User ID enrolled on the machine; matched to the employee's Biometric ID. */
    pin: { type: String, required: true },
    punchAt: { type: Date, required: true },
    /** Attendance day the punch counts towards (night-shift morning punches belong to the day before). */
    workDate: Date,
    staff: { type: Schema.Types.ObjectId, ref: modelName("hr", "staff") },
    staffName: String,
    staffCode: String,
    device: { type: Schema.Types.ObjectId, ref: "HrBiometricDevice" },
    deviceSerial: String,
    deviceName: String,
    verifyMode: String,
    state: String,
    source: { type: String, enum: PUNCH_SOURCES, default: "Device" },
    /** Face kiosk punches: the kiosk, and how close the face was to the enrolled one (lower is closer). */
    kiosk: { type: Schema.Types.ObjectId, ref: "HrFaceKiosk" },
    faceDistance: Number,
    /** Why the punch did not update attendance (unknown ID, manual mark kept, payroll locked…); empty when applied. */
    note: String,
  },
  { timestamps: true, collection: "hr_biometric_punches" }
);
// A machine re-sends logs it thinks were not received; the same person cannot punch twice in one second.
PunchSchema.index({ pin: 1, punchAt: 1 }, { unique: true });
PunchSchema.index({ punchAt: -1 });
PunchSchema.index({ staff: 1, workDate: 1 });

export const BiometricPunch: Model<InferSchemaType<typeof PunchSchema>> =
  defineModel("HrBiometricPunch", PunchSchema);

/**
 * Face kiosks: a browser with a camera (tablet or PC at the gate) opened at /kiosk/<token>.
 * The token in the link is the kiosk's only credential; HR can disable it or issue a new link.
 */
const KioskSchema = new Schema(
  {
    name: { type: String, required: true, trim: true },
    location: { type: String, trim: true },
    token: { type: String, required: true, unique: true },
    status: { type: String, enum: KIOSK_STATUSES, default: "Active" },
    lastSeenAt: Date,
    lastIp: String,
    lastPunchAt: Date,
    punchCount: { type: Number, default: 0 },
    createdByName: String,
  },
  { timestamps: true, collection: "hr_face_kiosks" }
);

export const FaceKiosk = defineModel("HrFaceKiosk", KioskSchema);

/**
 * An employee's enrolled face: a few 128-number descriptors computed in the browser
 * by face-api. No photo is stored; the numbers cannot be turned back into a picture.
 */
const FaceProfileSchema = new Schema(
  {
    staff: { type: Schema.Types.ObjectId, ref: modelName("hr", "staff"), required: true, unique: true },
    descriptors: { type: [[Number]], required: true },
    enrolledByName: String,
  },
  { timestamps: true, collection: "hr_face_profiles" }
);

export const FaceProfile = defineModel("HrFaceProfile", FaceProfileSchema);
