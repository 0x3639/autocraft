// What a change to one package.json does to the settings that decide how the repository is checked and installed: the
// `scripts` (the gate and CI run them), `engines` and `packageManager`. Dependencies are not among them: the gate's dependency
// step checks those. Pure, no Node imports: the automatic merge rule (src/core/sensitive.ts) reads it too.

/** A guarded setting the change adds, removes or changes: `key` is `scripts.<name>`, `engines` or `packageManager`. */
export type PackageJsonChange = { key: string; names: string[] };

const read = (t: string | null): Record<string, unknown> | null => {
  if (t === null) return {};
  try {
    const v: unknown = JSON.parse(t.replace(/^\uFEFF/, ""));
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/**
 * The guarded settings that differ between the two sides (null: no such file), each with the names an instruction may use
 * for it (a script by its name or `scripts.<name>`); null when a side is not a JSON object. A new package.json counts
 * only for the scripts, engines and packageManager it sets.
 */
export function packageJsonChanges(before: string | null, after: string | null): PackageJsonChange[] | null {
  const was = read(before), now = read(after);
  if (!was || !now) return null;
  const out: PackageJsonChange[] = [];
  const ws = obj(was["scripts"]), ns = obj(now["scripts"]);
  for (const k of new Set([...Object.keys(ws), ...Object.keys(ns)]))
    if (JSON.stringify(ws[k]) !== JSON.stringify(ns[k])) out.push({ key: `scripts.${k}`, names: [`scripts.${k}`, k] });
  for (const k of ["engines", "packageManager"])
    if (JSON.stringify(was[k]) !== JSON.stringify(now[k])) out.push({ key: k, names: [k] });
  return out;
}
