// A fix list a review recorded: the file and the exact change.
import { safePath } from "../../task/protected.ts";

export type Fix = { file: string; change: string };

export function parseFixes(s: string | null): Fix[] {
  try {
    const v = JSON.parse(s ?? "[]") as unknown;
    return Array.isArray(v) ? v.filter((f): f is Fix => !!f && typeof f.file === "string" && typeof f.change === "string" && safePath(f.file)) : [];
  } catch { return []; }
}
