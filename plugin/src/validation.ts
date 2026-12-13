// ./plugin/src/validation.ts

export function as_record(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
}


export function is_list(value: unknown): value is unknown[] {
  return Array.isArray(value);
}


export function is_natural(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}


export function null_record<T>(values?: Record<string, T>): Record<string, T> {
  const record = Object.create(null) as Record<string, T>;
  return values ? Object.assign(record, values) : record;
}
