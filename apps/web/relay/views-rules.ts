// The page-view counter's rules (views.ts), apart so tests can import them: a worker module exports only its handler.

/** The sites that count views, by the name their snippet sends. */
export const SITES = ["kealjones.com", "beep"] as const;
export const VIEW_ORIGINS = ["https://kealjones.com", "http://localhost:4173"];
/** Most views one visitor counts in a day, so a loop can't flood the table. */
export const VIEWS_PER_DAY = 300;

const BOT = /bot|crawl|spider|slurp|preview|headless|lighthouse|monitor|curl|wget|python|go-http|scrapy|facebookexternalhit|embedly|vercel|uptime/i;

/** A browser's view as it's stored: which site and page, and where it came from. Undefined for a bot or a bad post. */
export function viewRow(body: unknown, ua: string, self = "kealjones.com"): { site: string; path: string; referrer: string; device: string; browser: string } | undefined {
  const b = (body ?? {}) as Record<string, unknown>;
  if (!SITES.includes(b.site as never) || !ua || BOT.test(ua)) return undefined;
  const path = typeof b.path === "string" && b.path.startsWith("/") ? b.path.split(/[?#]/)[0]!.slice(0, 200) : "/";
  let referrer = "";
  try {
    const r = new URL(String(b.ref ?? ""));
    // A click between pages of the same site isn't where anyone came from.
    if (/^https?:$/.test(r.protocol) && r.hostname !== self) referrer = `${r.hostname}${r.pathname === "/" ? "" : r.pathname}`.slice(0, 200);
  } catch {
    referrer = "";
  }
  const device = /iPad|Tablet/i.test(ua) ? "tablet" : /Mobi|iPhone|Android/i.test(ua) ? "phone" : "computer";
  const browser = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "other";
  return { site: b.site as string, path, referrer, device, browser };
}
