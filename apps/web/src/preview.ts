// The preview card under a reply (ui/transcript.ts previewCard): an HTML page from the shell's files, made into one document a
// sandboxed frame can show with no server. Its stylesheets and scripts from the same files go inline, pictures become
// data URLs, and a click on a link to another of its pages asks the app to show that page, since a frame made from
// srcdoc has no address to resolve links against.

/** The line the shell's `preview` prints; the app shows the page named after it. */
export const PREVIEW_MARK = "Shown to the user as a live preview under your reply:";

/** The marked pages in a command's output. */
export const previewsIn = (output: string) => [...output.matchAll(/^Shown to the user as a live preview under your reply: (\/\S+)$/gm)].map((m) => m[1]!);

export interface PreviewFiles {
  text(path: string): Promise<string>;
  bytes(path: string): Promise<Uint8Array>;
  /** Every file under a folder, as full paths, without .git and node_modules. */
  list(dir: string): Promise<string[]>;
}

const MIME: Record<string, string> = { json: "application/json", txt: "text/plain", csv: "text/csv", md: "text/markdown", svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif", ico: "image/x-icon", woff2: "font/woff2", woff: "font/woff", ttf: "font/ttf" };
const AWAY = /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i;

/** The project a previewed page's folder is in (a clone, or a folder under /home): how far out "../" may reach. */
export const siteOf = (root: string) => /^\/(?:repos|home)\/[^/]+/.exec(root)?.[0] ?? root;
/** Whether a path in the project is, or sits in, a dotfile (one the previewed folder is itself under doesn't count). */
const hidden = (path: string, root: string) => path.slice((path.startsWith(`${root}/`) ? root : siteOf(root)).length).includes("/.");

/**
 * The file a reference in page `from` points to, or undefined when it leaves the files (another site, a data: URL, an
 * #anchor) or names one outside the project (siteOf), or a dotfile (.env, .git), since the page's scripts can read
 * and send what they get. A path starting with / starts at `root`, the folder previewed, as a site's would; a folder means its index.html.
 */
export function previewTarget(from: string, ref: string | null | undefined, root: string): string | undefined {
  const clean = ref?.trim().split(/[?#]/)[0];
  // A browser reads %2e, %2f and %5c as path characters; no reference needs them, so they're refused, not decoded.
  if (!clean || AWAY.test(ref!.trim()) || /%(?:2e|2f|5c)/i.test(clean)) return undefined;
  const out: string[] = [];
  const base = clean.startsWith("/") ? root : from.slice(0, from.lastIndexOf("/"));
  for (const part of [...base.split("/"), ...clean.split("/")]) {
    if (part === "..") out.pop();
    else if (part && part !== ".") out.push(part);
  }
  const path = `/${out.join("/")}`;
  if (!`${path}/`.startsWith(`${siteOf(root)}/`) || hidden(path, root)) return undefined;
  return clean.endsWith("/") || !/\.[a-z0-9]+$/i.test(path) ? `${path}/index.html` : path;
}

function base64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

// What a page's scripts may load at run time (a picture they add, a JSON file they fetch) goes in as data URLs, up to these sizes.
const ASSET_BYTES = 1_000_000;
const ASSETS_BYTES = 8_000_000;

/**
 * Runs first in the frame: points pictures and fetches the page's scripts make at the files they name (FILES, by full
 * path), resolving them the way previewTarget does.
 */
const SHIM = `(function(){var F=__FILES__,D=__DIR__,R=__ROOT__;function t(r){if(!r)return;r=String(r).trim();if(${AWAY}.test(r))return;var c=r.split(/[?#]/)[0];if(!c)return;var o=[];((c.charAt(0)==="/"?R:D)+"/"+c).split("/").forEach(function(p){if(p==="..")o.pop();else if(p&&p!==".")o.push(p)});return F["/"+o.join("/")]}function x(e){if(e.tagName==="A")return;["src","poster","href"].forEach(function(a){if(e.hasAttribute&&e.hasAttribute(a)){var u=t(e.getAttribute(a));if(u)e.setAttribute(a,u)}});if(e.hasAttribute&&e.hasAttribute("srcset")){var s=e.getAttribute("srcset"),n=s.split(/,\\s+/).map(function(p){var q=p.trim().split(/\\s+/),u=t(q[0]);if(u)q[0]=u;return q.join(" ")}).join(", ");if(n!==s)e.setAttribute("srcset",n)}}new MutationObserver(function(ms){ms.forEach(function(m){if(m.type==="attributes")x(m.target);else m.addedNodes.forEach(function(n){if(n.nodeType===1){x(n);n.querySelectorAll("[src],[srcset],[poster],link[href]").forEach(x)}})})}).observe(document.documentElement,{subtree:true,childList:true,attributes:true,attributeFilter:["src","srcset","poster","href"]});var f=window.fetch;window.fetch=function(i,o){return f((typeof i==="string"&&t(i))||i,o)}})();`;

/** Opens links to other sites in a new tab, and asks the app to show the files' own pages. */
const NAV = `document.addEventListener("click",function(e){var a=e.target.closest&&e.target.closest("a[href]");if(!a)return;var h=a.getAttribute("href");if(!h||h.charAt(0)==="#")return;if(${AWAY}.test(h)){a.target="_blank";a.rel="noopener";return}e.preventDefault();parent.postMessage({beepPreview:h},"*")},true);`;

/** Page `file` as one self-contained document: what's missing shows as an error in the frame's console, not a failure. */
// shortcut: module scripts that import other files won't run inlined; bundle them with esbuild if a project needs that.
export async function previewPage(file: string, root: string, files: PreviewFiles): Promise<string> {
  const local = (from: string, ref: string | null) => previewTarget(from, ref, root);
  const dataUrl = async (p: string) => `data:${MIME[p.split(".").pop()!.toLowerCase()] ?? "application/octet-stream"};base64,${base64(await files.bytes(p))}`;
  const cssUrls = async (css: string, from: string) => {
    let out = css;
    for (const m of css.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g)) {
      const p = local(from, m[2]!);
      if (p) out = out.replace(m[0], `url("${await dataUrl(p).catch(() => m[2]!)}")`);
    }
    return out;
  };
  const doc = new DOMParser().parseFromString(await files.text(file), "text/html");
  for (const link of [...doc.querySelectorAll('link[rel~="stylesheet"][href]')]) {
    const p = local(file, link.getAttribute("href"));
    if (!p) continue;
    const style = doc.createElement("style");
    style.textContent = await files.text(p).then((css) => cssUrls(css, p), () => `/* preview: no file ${p} */`);
    link.replaceWith(style);
  }
  for (const style of [...doc.querySelectorAll("style")]) style.textContent = await cssUrls(style.textContent ?? "", file);
  for (const script of [...doc.querySelectorAll("script[src]")]) {
    const p = local(file, script.getAttribute("src"));
    if (!p) continue;
    const code = await files.text(p).catch(() => `console.error(${JSON.stringify(`preview: no file ${p}`)})`);
    script.removeAttribute("src");
    script.textContent = code.replace(/<\/script/gi, "<\\/script");
  }
  for (const node of [...doc.querySelectorAll("img[src], source[src], link[rel~='icon'][href], video[poster]")]) {
    const attr = node.hasAttribute("src") ? "src" : node.hasAttribute("poster") ? "poster" : "href";
    const p = local(file, node.getAttribute(attr));
    if (p) node.setAttribute(attr, await dataUrl(p).catch(() => node.getAttribute(attr)!));
  }
  // srcset ("a.png 1x, b.png 2x"), on an <img> or a <picture>'s <source>: each picture that's in the files.
  for (const node of [...doc.querySelectorAll("[srcset]")]) {
    const parts = await Promise.all(
      node.getAttribute("srcset")!.split(/,\s+/).map(async (part) => {
        const [url, ...rest] = part.trim().split(/\s+/);
        const p = local(file, url!);
        return [p ? await dataUrl(p).catch(() => url!) : url!, ...rest].join(" ");
      }),
    );
    node.setAttribute("srcset", parts.join(", "));
  }
  const assets: Record<string, string> = {};
  let total = 0;
  // The previewed folder's own first, since the rest of the project may not fit.
  const listed = await files.list(siteOf(root)).catch(() => []);
  const near = (p: string) => p.startsWith(`${root}/`);
  for (const p of [...listed.filter(near), ...listed.filter((p) => !near(p))]) {
    if (hidden(p, root) || !MIME[p.split(".").pop()!.toLowerCase()] || total > ASSETS_BYTES) continue;
    const bytes = await files.bytes(p).catch(() => undefined);
    if (!bytes || bytes.length > ASSET_BYTES) continue;
    total += bytes.length;
    assets[p] = await dataUrl(p);
  }
  const nav = doc.createElement("script");
  const json = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c");
  nav.textContent = SHIM.replace("__FILES__", () => json(assets)).replace("__DIR__", () => json(file.slice(0, file.lastIndexOf("/")))).replace("__ROOT__", () => json(root)) + NAV;
  doc.head.prepend(nav);
  return `<!doctype html>\n${doc.documentElement.outerHTML}`;
}
