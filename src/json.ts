// Helpers for reading untyped JSON from devices without `any`.

export type JsonObject = { [key: string]: unknown };

export const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Read a nested value, returning undefined when any step is missing. */
export const field = (value: unknown, ...path: (string | number)[]): unknown => {
  let current = value;
  for (const step of path) {
    if (typeof step === "number") {
      if (!Array.isArray(current)) return undefined;
      current = current[step];
    } else {
      if (!isObject(current)) return undefined;
      current = current[step];
    }
  }
  return current;
};

// Converters keep `undefined` (field absent, so no update) apart from `null` (present but unknown).

export const asNumber = (value: unknown): number | null | undefined => {
  if (value === undefined) return undefined;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
};

export const asInteger = (value: unknown): number | null | undefined => {
  const n = asNumber(value);
  return typeof n === "number" ? Math.round(n) : n;
};

export const asBoolean = (value: unknown): boolean | null | undefined => {
  if (value === undefined) return undefined;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  return null;
};

export const asString = (value: unknown): string | null | undefined => {
  if (value === undefined) return undefined;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return null;
};

export const asStringOrNull = (value: unknown): string | null => (typeof value === "string" ? value : null);

const hexByte = (n: number): string =>
  Math.max(0, Math.min(255, Math.round(n)))
    .toString(16)
    .padStart(2, "0");

export const rgbToHex = (r: unknown, g: unknown, b: unknown): string | null => {
  if (typeof r !== "number" || typeof g !== "number" || typeof b !== "number") return null;
  return `${hexByte(r)}${hexByte(g)}${hexByte(b)}`;
};

export const hexToRgb = (hex: string): [number, number, number] => {
  const n = parseInt(hex.replace(/^#/, ""), 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
};

/** Recursively merge `source` into `target`, like Shelly's partial NotifyStatus updates. */
export const mergeInto = (target: JsonObject, source: JsonObject): void => {
  for (const [key, value] of Object.entries(source)) {
    const existing = target[key];
    if (isObject(existing) && isObject(value)) mergeInto(existing, value);
    else target[key] = value;
  }
};
