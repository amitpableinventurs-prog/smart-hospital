import mongoose, { type Schema } from "mongoose";

/**
 * Registers a Mongoose model once per process. In development, a hot reload re-registers it,
 * so a field added to the schema is saved straight away: a model cached from before the edit
 * would silently drop the new field (strict mode) until the dev server was restarted.
 */
export function defineModel(name: string, schema: Schema) {
  if (mongoose.models[name] && process.env.NODE_ENV !== "production") mongoose.deleteModel(name);
  return mongoose.models[name] ?? mongoose.model(name, schema);
}
