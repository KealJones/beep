// The tools' fetch in the terminal chat (curl, wiki, git, gh). A browser page can't read a local server or the LAN
// (CORS stops it), but Node can, so a prompt-injected page could have curl read localhost, the LAN or a cloud metadata
// endpoint and send it on. This fetch checks every address a host resolves to as it connects (so a DNS answer that
// changes between a check and the connection can't slip past), and asks before any call that would reach a loopback,
// private, link-local or metadata address. Redirects are followed one hop at a time, each checked the same way.

import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { Readable } from "node:stream";

// Two lists: Node checks an IPv4 address against IPv4-mapped IPv6 rules too, which would block every IPv4 address.
const LOCAL = new net.BlockList();
const LOCAL6 = new net.BlockList();
for (const [a, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 3]] as const)
  LOCAL.addSubnet(a, bits, "ipv4");
// ::/96 covers :: and ::1; ::ffff:0:0/96 is every IPv4-mapped address, which public DNS never hands out.
for (const [a, bits] of [["::", 96], ["::ffff:0:0", 96], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]] as const) LOCAL6.addSubnet(a, bits, "ipv6");

/** Whether an address is loopback, private, link-local (cloud metadata lives there), multicast or unspecified. */
export function localAddress(ip: string): boolean {
  if (net.isIPv4(ip)) return LOCAL.check(ip, "ipv4");
  if (!net.isIPv6(ip)) return true;
  // NAT64 (64:ff9b::/96) carries an IPv4 address in its last 32 bits: judge that one.
  const nat = /^64:ff9b::([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(new URL(`http://[${ip}]`).hostname.slice(1, -1));
  if (nat) {
    const [hi, lo] = [parseInt(nat[1]!, 16), parseInt(nat[2]!, 16)];
    return LOCAL.check(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`, "ipv4");
  }
  return LOCAL6.check(ip, "ipv6");
}

/** Asked before a call to a local address; true allows that one call. */
export type AskLocal = (url: string, address: string) => Promise<boolean>;

export function guardedFetch(ask: AskLocal): typeof fetch {
  return (async (input: string | URL | Request, init: RequestInit = {}) => {
    let url = new URL(input instanceof Request ? input.url : String(input));
    let method = (init.method ?? "GET").toUpperCase();
    let body = init.body as string | Uint8Array | undefined;
    // Some sites (Wikipedia) refuse a request with no user agent; Node's own fetch sends one too.
    const headers: Record<string, string> = { "user-agent": "beep-chat", ...Object.fromEntries(new Headers(init.headers)) };
    for (let hop = 0; hop < 10; hop++) {
      const res = await checked(url, method, headers, body, ask, init.signal);
      const next = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
      if (!next || init.redirect === "manual") return res;
      await res.body?.cancel();
      const from = url.origin;
      url = new URL(next, url);
      // What was sent for one site isn't for the one it points to, as in any browser.
      if (url.origin !== from) for (const h of ["authorization", "cookie", "proxy-authorization"]) delete headers[h];
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) [method, body] = ["GET", undefined];
    }
    throw new TypeError("fetch failed: too many redirects");
  }) as typeof fetch;
}

async function checked(url: URL, method: string, headers: Record<string, string>, body: string | Uint8Array | undefined, ask: AskLocal, signal?: AbortSignal | null): Promise<Response> {
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new TypeError(`fetch failed: ${url.protocol} isn't supported`);
  try {
    return await request(url, method, headers, body, false, signal);
  } catch (e) {
    const err = e as Error & { code?: string; address?: string };
    if (err.code !== "LOCAL_ADDRESS" || !(await ask(url.href, err.address!))) throw err;
    return request(url, method, headers, body, true, signal);
  }
}

const refusal = (url: URL, address: string) =>
  Object.assign(new Error(`${url.host} is a local or private network address (${address}), and the user didn't allow this call.`), { code: "LOCAL_ADDRESS", address });

function request(url: URL, method: string, headers: Record<string, string>, body: string | Uint8Array | undefined, allowLocal: boolean, signal?: AbortSignal | null): Promise<Response> {
  return new Promise((resolve, reject) => {
    const host = url.hostname.replace(/^\[|\]$/g, "");
    // An address typed as a number isn't looked up, so it's checked here.
    if (!allowLocal && net.isIP(host) && localAddress(host)) return reject(refusal(url, host));
    const lookup = ((hostname: string, opts: dns.LookupOptions, cb: (err: Error | null, address?: unknown, family?: number) => void) =>
      dns.lookup(hostname, opts, (err, address, family) => {
        if (err) return cb(err);
        const all = Array.isArray(address) ? (address as dns.LookupAddress[]) : [{ address: address as string, family }];
        const bad = allowLocal ? undefined : all.find((a) => localAddress(a.address));
        if (bad) cb(refusal(url, bad.address));
        else cb(null, address, family);
      })) as unknown as typeof dns.lookup;
    const req = (url.protocol === "https:" ? https : http).request(url, { method, headers, lookup, signal: signal ?? undefined }, (res) => {
      const h = new Headers();
      for (const [k, v] of Object.entries(res.headers)) for (const x of [v ?? []].flat()) h.append(k, x);
      const status = res.statusCode ?? 502;
      const empty = method === "HEAD" || [204, 205, 304].includes(status);
      if (empty) res.resume();
      resolve(new Response(empty ? null : (Readable.toWeb(res) as ReadableStream), { status, statusText: res.statusMessage, headers: h }));
    });
    req.on("error", (e) => reject(signal?.aborted ? signal.reason : e));
    req.end(body);
  });
}
