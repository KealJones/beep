// Demo mode: a made-up month of chats, answered by Claude Haiku 5.5 on the site's own key through the demo worker
// (relay/demo.ts), so someone without a key can see what Beep does with a past. Only offered on a fresh setup; it never
// syncs, and leaving it deletes everything. The worker caps what it spends; DEMO_MESSAGES is the friendly limit here.
import { REMEMBERED, newTurn, sessionsOf, type LogTurn, type Note } from "@beep/core";
import type { LookBack } from "./remembered.ts";

/** The worker's Messages endpoint, when the build has one (VITE_DEMO_URL). No URL, no demo. */
export const DEMO_URL: string | undefined = import.meta.env?.VITE_DEMO_URL;
export const DEMO_MODEL = "claude-haiku-5-5";
/** The same worker's feedback endpoint. */
export const FEEDBACK_URL = DEMO_URL?.replace(/\/v1\/messages$/, "/feedback");
/** Framing only: it says this is a demo and keeps replies short. It never tells the model anything the packet should find. */
export const DEMO_NOTE =
  "This is Beep's public demo. The person typing is a visitor trying Beep, and the chat before today is a made-up month of chats about their pottery shop, Kiln & Co: answer as if it's theirs. Their shop's site is a local git repo at /repos/kiln-and-co with no remote: commit your work there, but don't push or bring up pushing unless they sign in to GitHub and ask for it. `preview /repos/kiln-and-co` shows them the site, and `download /repos/kiln-and-co` gives them a zip. Keep replies short. If they ask what this is or how it works, say it in a sentence or two and point them to the packet under their message.";
/** Messages a visitor can send before the demo asks for a key. */
export const DEMO_MESSAGES = 10;
export const DEMO_KEY = "beep:demo";
const LEFT_KEY = "beep:demo-left";
export const SEEN_PACKET_KEY = "beep:demo-seen-packet";

/**
 * The made-up chat, by days before now and time of day: a pottery shop's site, a sister, a dog, and an open offer. A few
 * notes are saved (demoChat), and some things only ever come up in passing (the kiln's name, the fair booth, Shopify
 * turned down), so the suggested prompts show the packet finding both.
 */
const SCRIPT: [daysAgo: number, time: string, user: string, reply: string][] = [
  [31, "19:40", "ok I'm finally rebuilding the shop site. Kiln & Co, it's just me selling mugs and planters. the current one is a squarespace template I hate",
    "Nice, a small shop site is a good weekend project. What do you want out of the rebuild: something faster, something that looks more like you, or easier to update when you add pieces?"],
  [31, "19:44", "all three honestly. I want to add new pieces from my phone in like 2 minutes",
    "Then I'd keep it plain: one HTML page, a stylesheet, and a small pieces file with each piece's photo, name and price, so adding one is a few lines. No build step, nothing to install, and it runs anywhere."],
  [31, "19:51", "plain html then. and from now on when you change code just show me the diff, not the whole file. I lose track otherwise",
    "Got it: diffs from here on, not whole files. Plain HTML it is. The pieces live in `pieces.js`, one entry per piece with `name`, `price`, `photo` and `sold`, and `shop.js` draws the grid from them. The project lives in `kiln-and-co/`."],
  [29, "13:10", "wait should I just use shopify instead of building it",
    "You could. Shopify gets you checkout, inventory and taxes on day one. The tradeoff is the monthly plan plus transaction fees, and less control over how it looks. For a handful of mugs a week, a static site with a Stripe payment link per piece is much cheaper."],
  [29, "13:14", "no shopify, the fees are brutal for how little I sell. stripe links it is. oh and I grabbed kilnandco.studio",
    "Stripe payment links it is: one link per piece, set in its entry in `pieces.js`. And nice domain. Point it at the site once it's deployed and you're set."],
  [28, "20:15", "my sister Lena drew the logo!! a little kiln with steam that's actually a heart. she wants terracotta and cream for colors",
    "That's lovely, and the colors fit pottery perfectly. I'd make terracotta the accent (something like #c2562e) and cream the background (#f6efe4), with a warm dark brown for text so it doesn't look harsh. Want the logo in the header at about 40px tall?"],
  [28, "20:19", "yes. also biscuit just knocked a bowl off the table lol. he's a corgi menace",
    "Classic corgi. Hope it wasn't one of the good ones. Header diff with the logo at 40px:\n\n```diff\n- <a class=\"brand\" href=\"index.html\">Kiln &amp; Co</a>\n+ <a class=\"brand\" href=\"index.html\"><img src=\"logo.svg\" alt=\"Kiln & Co\" height=\"40\"></a>\n```"],
  [25, "12:05", "the product page is slow on my phone, the photos are huge",
    "That's the photos straight off the camera, about 4 MB each, all loading at once. Loading each one only as it scrolls into view fixes most of it:\n\n```diff\n   img.alt = piece.name;\n+  img.loading = \"lazy\";\n```\n\nAnd save them about 800px wide before they go in `photos/`: that takes the grid from around 30 MB to about 1 MB."],
  [25, "12:31", "wow ok that's way faster. thank you",
    "Nice. Keep new photos around 800px wide and it'll stay fast."],
  [23, "08:45", "craft fair at the Hollis Street market on {fair}! I'm in booth 14. need a sign with a QR code to the shop",
    "Fun. A QR code to the home page works, but one to a short \"fair\" page is better: today's pieces, prices, and the Stripe links, so people can buy right from the booth. Print it at least 3 inches wide so it scans from a few feet away."],
  [23, "08:52", "love that. also big bertha (my kiln lol) finally hit cone 6 evenly so the speckled oatmeal glaze came out perfect. that one's my bestseller",
    "Congrats to Big Bertha. Even heat at cone 6 is a big deal for a speckled glaze. Since the speckled oatmeal sells best, put it first on the fair page and on the home page grid."],
  [21, "21:02", "can we do dark mode? like the cream turns into a dark brown and terracotta stays",
    "Yes. I'd do it with CSS variables so each part only changes in one place. Three spots need it: the header (logo needs a light version), the product cards, and the footer. I'd start with the header since the logo is the trickiest."],
  [21, "21:06", "actually not tonight, Lena's here. later",
    "No problem, enjoy the visit. Want me to start on the dark-mode fix when you're back, starting with the header?"],
  [19, "10:20", "what should I charge for shipping? mugs are like 1 lb packed",
    "A flat rate is easiest for a small shop. For a packed mug around 1 lb, ground shipping in the US is usually $6 to $10, so a flat $8 covers most orders. Plenty of small shops add free shipping over a set amount to nudge people to buy two."],
  [19, "10:26", "flat $8, free over $60. done",
    "Locked in: $8 flat, free over $60. Worth putting on the cart page and in the footer so nobody's surprised at checkout. And the dark-mode fix is still waiting whenever you want it, starting with the header."],
];

/** The shop's site as the made-up chat left it, a git repo at /repos/kiln-and-co (DEMO_REPO), so a reply can read the real files, commit and show a diff. */
export const DEMO_REPO = "kiln-and-co";
export const DEMO_FILES: Record<string, string> = {
  "README.md": "# Kiln & Co\n\nThe shop site: plain HTML and CSS, no build step. Pieces are in `pieces.js` (one entry each) and `shop.js` draws the grid from them. Checkout is a Stripe payment link per piece. `photos/` has stand-in drawings until the real photos are shot.\n",
  "index.html": `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Kiln & Co</title>
  <link rel="stylesheet" href="styles.css">
</head>
<body>
  <header class="site-header">
    <a class="brand" href="index.html"><img src="logo.svg" alt="Kiln & Co" height="40"></a>
    <nav>
      <a href="index.html">Shop</a>
      <a href="cart.html">Cart</a>
    </nav>
  </header>
  <main>
    <p class="intro">Handmade mugs and planters, fired in small batches.</p>
    <div id="grid" class="grid"></div>
  </main>
  <footer class="site-footer">
    <p>Handmade in small batches. Questions? hello@kilnandco.studio</p>
  </footer>
  <script src="pieces.js"></script>
  <script src="shop.js"></script>
</body>
</html>
`,
  "cart.html": `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Cart · Kiln & Co</title>
  <link rel="stylesheet" href="styles.css">
</head>
<body>
  <header class="site-header">
    <a class="brand" href="index.html"><img src="logo.svg" alt="Kiln & Co" height="40"></a>
    <nav>
      <a href="index.html">Shop</a>
      <a href="cart.html">Cart</a>
    </nav>
  </header>
  <main class="cart">
    <h1>Your cart</h1>
    <p>Each piece checks out on its own Stripe page, so there's nothing to hold here yet.</p>
    <p><a href="index.html">Back to the shop</a></p>
  </main>
  <footer class="site-footer">
    <p>Handmade in small batches. Questions? hello@kilnandco.studio</p>
  </footer>
</body>
</html>
`,
  "styles.css": `:root {
  --cream: #f6efe4;
  --terracotta: #c2562e;
  --ink: #3b2a22;
}

body {
  margin: 0;
  background: var(--cream);
  color: var(--ink);
  font-family: "Jost", system-ui, sans-serif;
}

a { color: var(--terracotta); }

.site-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 16px 24px;
  background: var(--cream);
  border-bottom: 1px solid #e3d6c4;
}

.site-header nav a {
  margin-left: 16px;
  text-decoration: none;
  font-weight: 600;
}

main {
  max-width: 960px;
  margin: 0 auto;
  padding: 24px;
}

.intro { font-size: 1.1rem; }

.grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
  gap: 20px;
}

.card {
  display: block;
  padding: 12px;
  background: #fffaf3;
  border-radius: 12px;
  box-shadow: 0 1px 3px rgb(59 42 34 / 0.12);
  color: inherit;
  text-decoration: none;
}

.card img { width: 100%; aspect-ratio: 1; border-radius: 8px; background: #efe4d3; }
.card h2 { margin: 10px 0 2px; font-size: 1rem; }
.card p { margin: 0; color: var(--terracotta); font-weight: 600; }
.card.sold { opacity: 0.55; }

.site-footer {
  padding: 32px 24px;
  background: #efe4d3;
  font-size: 0.9rem;
}
`,
  "pieces.js": `// One entry per piece. To add one: copy an entry, change it, and put its photo in photos/.
window.PIECES = [
  { name: "Speckled oatmeal mug", price: 32, photo: "photos/speckled-oatmeal-mug.svg", sold: false, stripe: "https://buy.stripe.com/test_oatmeal", about: "12 oz, cone 6 stoneware. Dishwasher safe." },
  { name: "Terracotta planter, small", price: 28, photo: "photos/terracotta-planter.svg", sold: false, stripe: "https://buy.stripe.com/test_planter", about: "4 inch, with a drainage hole and saucer." },
  { name: "Celadon bud vase", price: 24, photo: "photos/celadon-bud-vase.svg", sold: true, stripe: "https://buy.stripe.com/test_vase", about: "5 inch, celadon glaze." },
];
`,
  "shop.js": `// Draws the shop grid from pieces.js. A sold piece stays on the page, greyed out, with no link.
const grid = document.getElementById("grid");
for (const piece of window.PIECES) {
  const card = document.createElement(piece.sold ? "div" : "a");
  card.className = piece.sold ? "card sold" : "card";
  if (!piece.sold) card.href = piece.stripe;
  const img = document.createElement("img");
  img.src = piece.photo;
  img.alt = piece.name;
  img.loading = "lazy";
  const name = document.createElement("h2");
  name.textContent = piece.name;
  const price = document.createElement("p");
  price.textContent = piece.sold ? "Sold out" : "$" + piece.price;
  card.append(img, name, price);
  grid.append(card);
}
`,
  "logo.svg": `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 48"><path d="M24 14c-3-4 1-8 4-5 3-3 7 1 4 5l-4 4z" fill="#c2562e"/><path d="M8 44V30a20 14 0 0 1 40 0v14z" fill="#c2562e"/><rect x="20" y="34" width="16" height="10" rx="3" fill="#f6efe4"/><text x="58" y="34" font-family="Georgia, serif" font-size="22" fill="#3b2a22">Kiln &amp; Co</text></svg>
`,
  "photos/speckled-oatmeal-mug.svg": `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200"><rect width="200" height="200" fill="#efe4d3"/><path d="M128 82h12a20 20 0 0 1 0 40h-12" fill="none" stroke="#d9c8a9" stroke-width="10"/><rect x="56" y="62" width="76" height="90" rx="10" fill="#e6d7bb"/><g fill="#8a7458"><circle cx="72" cy="84" r="2"/><circle cx="96" cy="76" r="1.6"/><circle cx="114" cy="96" r="2"/><circle cx="84" cy="112" r="1.6"/><circle cx="108" cy="128" r="2"/><circle cx="70" cy="136" r="1.6"/><circle cx="120" cy="140" r="1.6"/></g></svg>
`,
  "photos/terracotta-planter.svg": `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200"><rect width="200" height="200" fill="#efe4d3"/><path d="M100 70c-6-20-28-24-34-14 14 0 24 6 34 14zm0 0c6-22 30-26 36-14-14 0-26 6-36 14z" fill="#6f8f5a"/><path d="M58 78h84l-10 74H68z" fill="#c2562e"/><rect x="52" y="72" width="96" height="14" rx="4" fill="#a94824"/><rect x="60" y="152" width="80" height="8" rx="4" fill="#a94824"/></svg>
`,
  "photos/celadon-bud-vase.svg": `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200"><rect width="200" height="200" fill="#efe4d3"/><path d="M92 50h16v18c22 10 30 30 26 52-4 22-16 32-34 32s-30-10-34-32c-4-22 4-42 26-52z" fill="#a9c4b0"/><rect x="88" y="44" width="24" height="8" rx="3" fill="#94b39c"/></svg>
`,
};

/** Prompts that each show the packet doing something different. */
export const SUGGESTIONS: { prompt: string; shows: string }[] = [
  { prompt: "ok, go", shows: "picks up an offer from 3 weeks ago" },
  { prompt: "what did I name my kiln again?", shows: "something said once, in passing" },
  { prompt: "should I just move the shop to Shopify?", shows: "remembers what you turned down" },
  { prompt: "what booth am I at for the fair?", shows: "an old detail, no notes needed" },
  { prompt: "add a free-shipping banner to the header", shows: "your shipping deal and your diff rule" },
  { prompt: "show me the site", shows: "runs it right here in the chat" },
];

/** The fair is always still ahead: 12 days from now, as "the 19th". */
function fairDay(now: Date): string {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 12).getDate();
  const suffix = d % 10 === 1 && d !== 11 ? "st" : d % 10 === 2 && d !== 12 ? "nd" : d % 10 === 3 && d !== 13 ? "rd" : "th";
  return `the ${d}${suffix}`;
}

/** The demo chat as log turns dated back from `now`, and what the look-back would have saved from it. */
export function demoChat(now = new Date()): { log: LogTurn[]; lookBack: LookBack } {
  const log: LogTurn[] = [];
  for (const [daysAgo, time, user, reply] of SCRIPT) {
    const [h = 0, m = 0] = time.split(":").map(Number);
    const at = new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo, h, m);
    const q = newTurn("user", user.replace("{fair}", fairDay(now)), at);
    log.push(q, newTurn("assistant", reply, new Date(at.getTime() + 20_000), q.id));
  }
  const sessions = sessionsOf(log);
  const note = (s: number, turn: number, topic: string, value: string): Note =>
    ({ topic, value, cue: REMEMBERED, date: sessions[s]!.date?.slice(0, 10), from: { sessionId: sessions[s]!.id, turn } });
  return {
    log,
    lookBack: {
      done: sessions.map((s) => s.id),
      notes: [
        note(0, 4, "shop", "Kiln & Co: sells handmade mugs and planters; rebuilding its site as plain HTML"),
        note(2, 0, "Lena", "the user's sister; drew the Kiln & Co logo (a kiln whose steam is a heart)"),
        note(2, 2, "dog", "Biscuit, a corgi"),
        note(6, 2, "shipping", "flat $8, free over $60"),
      ],
    },
  };
}

/** Demo messages left on this browser. */
export const demoLeft = () => Number(localStorage.getItem(LEFT_KEY) ?? DEMO_MESSAGES);
// With a tester's pass (below) messages aren't used up.
export const useDemoMessage = () => {
  // Every request for this message carries its name, so the worker counts the message once, however many rounds it takes.
  messageId = crypto.randomUUID();
  if (!pass()) localStorage.setItem(LEFT_KEY, String(Math.max(0, demoLeft() - 1)));
};
let messageId: string | undefined;
export const clearDemo = () => (localStorage.removeItem(DEMO_KEY), localStorage.removeItem(LEFT_KEY));

/** fetch with Claude calls sent to the demo worker instead, without a key; anything else goes as it would. */
export const demoFetch: typeof fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!DEMO_URL || url !== "https://api.anthropic.com/v1/messages") return fetch(input, init);
  const headers = new Headers(init?.headers);
  headers.delete("x-api-key");
  headers.delete("anthropic-dangerous-direct-browser-access");
  if (pass()) headers.set("x-demo-pass", pass()!);
  if (messageId) headers.set("x-demo-turn", messageId);
  const res = await fetch(DEMO_URL, { ...init, headers });
  // The worker's own count says today's messages are used (a cleared browser forgot them): this one has none left either.
  if (res.status === 429) localStorage.setItem(LEFT_KEY, "0");
  return res;
};

/** A tester's pass past the per-visitor limits, set by hand: localStorage["demo-pass"] (not a beep: key, so leaving the demo keeps it). */
const pass = () => globalThis.localStorage?.getItem("demo-pass") ?? undefined;
const STATUS_URL = DEMO_URL?.replace(/\/v1\/messages$/, "/v1/status");
/** Today's demo messages this visitor has left by the worker's count, which clearing the browser doesn't reset; undefined when it can't say. */
export async function demoStatus(): Promise<number | undefined> {
  if (!STATUS_URL) return undefined;
  try {
    const res = await fetch(STATUS_URL, pass() ? { headers: { "x-demo-pass": pass()! } } : undefined);
    return res.ok ? Number(((await res.json()) as { left?: number }).left ?? DEMO_MESSAGES) : undefined;
  } catch {
    return undefined;
  }
}
/** Takes the worker's count when it's lower than this browser's. */
export const syncDemoLeft = (left: number) => localStorage.setItem(LEFT_KEY, String(Math.min(demoLeft(), left)));
