// Turns npm dependencies into esm.sh URLs for the JavaScript sandbox. The sandbox
// Worker runs classic scripts with no import maps, so bare imports get rewritten
// in the code itself. Only ESM-capable packages load; CommonJS-only ones will fail.

export const ESM_CDN = "https://esm.sh";

/** Splits "pkg/sub" or "@scope/pkg/sub" into the package name and the subpath ("" if none). */
export function splitSpecifier(spec: string): { name: string; sub: string } {
  const parts = spec.split("/");
  const n = spec.startsWith("@") ? 2 : 1;
  return { name: parts.slice(0, n).join("/"), sub: parts.slice(n).join("/") };
}

/** A semver range like "^1.2.3" becomes "1.2.3"; anything else is left as written. */
export function pinnedVersion(range: string): string {
  return range.trim().replace(/^[\^~=v]+/, "");
}

/** Where one dependency lives on the CDN, e.g. https://esm.sh/lodash@4.17.21. */
export function cdnUrl(name: string, range: string, cdn = ESM_CDN): string {
  const version = pinnedVersion(range);
  return `${cdn}/${name}${version ? "@" + version : ""}`;
}

/** Rewrites bare specifiers in `from "x"`, `import "x"` and `import("x")` to CDN URLs. Unlisted names stay as they are. */
export function rewriteBareImports(code: string, deps: Record<string, string>, cdn = ESM_CDN): string {
  const pattern = /(\bfrom\s*|\bimport\s*\(?\s*|\bimport\s+)(["'])([^"'\n]+)\2/g;
  return code.replace(pattern, (whole, lead: string, quote: string, spec: string) => {
    if (/^(\.{0,2}\/|https?:|data:|blob:|node:)/.test(spec)) return whole;
    const { name, sub } = splitSpecifier(spec);
    if (!(name in deps)) return whole;
    const base = cdnUrl(name, deps[name], cdn);
    return `${lead}${quote}${sub ? `${base}/${sub}` : base}${quote}`;
  });
}
