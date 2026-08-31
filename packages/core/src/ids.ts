import { randomUUID } from "node:crypto";

export function createId(prefix: string): string {
  return `${prefix}_${randomUUID()}`;
}

export function shortId(id: string): string {
  const separator = id.indexOf("_");
  const value = separator >= 0 ? id.slice(separator + 1) : id;
  return value.slice(0, 8);
}
