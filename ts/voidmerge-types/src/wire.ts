/**
 * Internal helpers for reading `rmp-serde` *named* MessagePack maps.
 *
 * Fields that have a Rust `#[serde(default)]` are read with the `opt*`
 * helpers (missing values fall back to defaults). Fields without a default are
 * read with the `require*` helpers and raise on missing/mismatched values.
 */

/**
 * Ensure a decoded MessagePack value is a map (plain object).
 */
export function expectWireObject(
  value: unknown,
  name: string,
): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`invalid ${name}: expected a MessagePack map`);
  }
  return value as Record<string, unknown>;
}

/**
 * Check the internally-tagged enum discriminant.
 */
export function requireType(
  wire: Record<string, unknown>,
  expected: string,
  name: string,
): void {
  if (wire.type !== expected) {
    throw new Error(`invalid ${name}: expected type "${expected}"`);
  }
}

/**
 * Read a required string field.
 */
export function requireStr(
  wire: Record<string, unknown>,
  key: string,
  name: string,
): string {
  const value = wire[key];
  if (typeof value !== "string") {
    throw new Error(`invalid ${name}: "${key}" must be a string`);
  }
  return value;
}

/**
 * Read an optional string field.
 */
export function optStr(
  wire: Record<string, unknown>,
  key: string,
  def = "",
): string {
  const value = wire[key];
  return typeof value === "string" ? value : def;
}

/**
 * Read an optional boolean field.
 */
export function optBool(
  wire: Record<string, unknown>,
  key: string,
  def = false,
): boolean {
  const value = wire[key];
  return typeof value === "boolean" ? value : def;
}

/**
 * Read an optional number field.
 */
export function optNum(
  wire: Record<string, unknown>,
  key: string,
  def: number,
): number {
  const value = wire[key];
  return typeof value === "number" ? value : def;
}

/**
 * Read an optional array-of-strings field.
 */
export function optStrArray(
  wire: Record<string, unknown>,
  key: string,
): string[] {
  const value = wire[key];
  if (!Array.isArray(value)) {
    return [];
  }
  return value as string[];
}

/**
 * Read a required array-of-strings field.
 */
export function requireStrArray(
  wire: Record<string, unknown>,
  key: string,
  name: string,
): string[] {
  const value = wire[key];
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) {
    throw new Error(`invalid ${name}: "${key}" must be an array of strings`);
  }
  return value as string[];
}

/**
 * Read a required MessagePack `bin` field.
 */
export function requireBytes(
  wire: Record<string, unknown>,
  key: string,
  name: string,
): Uint8Array {
  const value = wire[key];
  if (!(value instanceof Uint8Array)) {
    throw new Error(`invalid ${name}: "${key}" must be MessagePack bin`);
  }
  return value;
}

/**
 * Read an optional arbitrary JSON field. Missing values become `null`,
 * matching a Rust `serde_json::Value` that was not present.
 */
export function optJson(wire: Record<string, unknown>, key: string): unknown {
  const value = wire[key];
  return value === undefined ? null : value;
}
