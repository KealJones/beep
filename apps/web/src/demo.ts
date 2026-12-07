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
  "This is Beep's public demo. The person typing is a visitor trying Beep, and the chat before today is a made-up month of chats about their pottery shop, Kiln & Co: answer as if it's theirs. Their shop's site is a local git repo at /repos/kiln-and-co (no remote). Keep replies short. If they ask what this is or how it works, say it in a sentence or two and point them to the packet under their message.";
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
    "Then I'd go with a static site plus a simple content folder: each piece is one small file with a photo, name and price. Astro or Eleventy both do that well. Astro is the easier one if you ever want a little interactivity, like a cart drawer."],
  [31, "19:51", "astro then. and from now on when you change code just show me the diff, not the whole file. I lose track otherwise",
    "Got it: diffs from here on, not whole files. Astro it is. First step is the content folder: `src/content/pieces/`, one Markdown file per piece with `name`, `price`, `photo` and `sold` at the top. The project lives in `kiln-and-co/`."],
  [29, "13:10", "wait should I just use shopify instead of building it",
    "You could. Shopify gets you checkout, inventory and taxes on day one. The tradeoff is the monthly plan plus transaction fees, and less control over how it looks. For a handful of mugs a week, a static site with a Stripe payment link per piece is much cheaper."],
  [29, "13:14", "no shopify, the fees are brutal for how little I sell. stripe links it is. oh and I grabbed kilnandco.studio",
    "Stripe payment links it is: one link per piece, set in each piece's file. And nice domain. Point it at the site once it's deployed and you're set."],
  [28, "20:15", "my sister Lena drew the logo!! a little kiln with steam that's actually a heart. she wants terracotta and cream for colors",
    "That's lovely, and the colors fit pottery perfectly. I'd make terracotta the accent (something like #c2562e) and cream the background (#f6efe4), with a warm dark brown for text so it doesn't look harsh. Want the logo in the header at about 40px tall?"],
  [28, "20:19", "yes. also biscuit just knocked a bowl off the table lol. he's a corgi menace",
    "Classic corgi. Hope it wasn't one of the good ones. Header diff with the logo at 40px:\n\n```diff\n- <a class=\"brand\" href=\"/\">Kiln &amp; Co</a>\n+ <a class=\"brand\" href=\"/\"><img src=\"/logo.svg\" alt=\"Kiln & Co\" height=\"40\"></a>\n```"],
  [25, "12:05", "the product page is slow on my phone, the photos are huge",
    "That's the photos straight off the camera, about 4 MB each. Astro's `<Image>` can make smaller copies and pick the right one for the screen:\n\n```diff\n- <img src={piece.photo} alt={piece.name}>\n+ <Image src={piece.photo} alt={piece.name} widths={[400, 800, 1200]} sizes=\"(max-width: 700px) 100vw, 400px\" />\n```\n\nThat should take a phone from around 30 MB down to about 1 MB for the grid."],
  [25, "12:31", "wow ok that's way faster. thank you",
    "Nice. If you ever add a lot of pieces, lazy-loading the grid is the next easy win, but you don't need it yet."],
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
  "README.md": "# Kiln & Co\n\nThe shop site: Astro, one Markdown file per piece in src/content/pieces, Stripe payment links for checkout.\n",
  "src/styles/global.css": `:root {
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

.card {
  background: #fffaf3;
  border-radius: 12px;
  box-shadow: 0 1px 3px rgb(59 42 34 / 0.12);
}

.site-footer {
  padding: 32px 24px;
  background: #efe4d3;
  font-size: 0.9rem;
}
`,
  "src/components/Header.astro": `---
import "../styles/global.css";
---
<header class="site-header">
  <a class="brand" href="/"><img src="/logo.svg" alt="Kiln & Co" height="40"></a>
  <nav>
    <a href="/">Shop</a>
    <a href="/about">About</a>
    <a href="/cart">Cart</a>
  </nav>
</header>
`,
  "src/components/Footer.astro": `<footer class="site-footer">
  <p>Handmade in small batches. Questions? hello@kilnandco.studio</p>
</footer>
`,
  "src/pages/index.astro": `---
import { Image } from "astro:assets";
import { getCollection } from "astro:content";
import Header from "../components/Header.astro";
import Footer from "../components/Footer.astro";
const pieces = (await getCollection("pieces")).filter((p) => !p.data.sold);
---
<Header />
<main class="grid">
  {pieces.map((piece) => (
    <a class="card" href={piece.data.stripe}>
      <Image src={piece.data.photo} alt={piece.data.name} widths={[400, 800, 1200]} sizes="(max-width: 700px) 100vw, 400px" />
      <h2>{piece.data.name}</h2>
      <p>\${piece.data.price}</p>
    </a>
  ))}
</main>
<Footer />
`,
  "src/pages/cart.astro": `---
import Header from "../components/Header.astro";
import Footer from "../components/Footer.astro";
---
<Header />
<main class="cart">
  <h1>Your cart</h1>
  <div id="cart-items"></div>
</main>
<Footer />
`,
  "src/content/pieces/speckled-oatmeal-mug.md": "---\nname: Speckled oatmeal mug\nprice: 32\nphoto: ./speckled-oatmeal-mug.jpg\nsold: false\nstripe: https://buy.stripe.com/test_oatmeal\n---\n\n12 oz, cone 6 stoneware. Dishwasher safe.\n",
  "src/content/pieces/terracotta-planter.md": "---\nname: Terracotta planter, small\nprice: 28\nphoto: ./terracotta-planter.jpg\nsold: false\nstripe: https://buy.stripe.com/test_planter\n---\n\n4 inch, with a drainage hole and saucer.\n",
};

/** Prompts that each show the packet doing something different. */
export const SUGGESTIONS: { prompt: string; shows: string }[] = [
  { prompt: "ok, go", shows: "picks up an offer from 3 weeks ago" },
  { prompt: "what did I name my kiln again?", shows: "something said once, in passing" },
  { prompt: "should I just move the shop to Shopify?", shows: "remembers what you turned down" },
  { prompt: "what booth am I at for the fair?", shows: "an old detail, no notes needed" },
  { prompt: "add a free-shipping banner to the header", shows: "your shipping deal and your diff rule" },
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
        note(0, 4, "shop", "Kiln & Co: sells handmade mugs and planters; rebuilding its site with Astro"),
        note(2, 0, "Lena", "the user's sister; drew the Kiln & Co logo (a kiln whose steam is a heart)"),
        note(2, 2, "dog", "Biscuit, a corgi"),
        note(6, 2, "shipping", "flat $8, free over $60"),
      ],
    },
  };
}

/** Demo messages left on this browser. */
export const demoLeft = () => Number(localStorage.getItem(LEFT_KEY) ?? DEMO_MESSAGES);
export const useDemoMessage = () => localStorage.setItem(LEFT_KEY, String(Math.max(0, demoLeft() - 1)));
export const clearDemo = () => (localStorage.removeItem(DEMO_KEY), localStorage.removeItem(LEFT_KEY));

/** fetch with Claude calls sent to the demo worker instead, without a key; anything else goes as it would. */
export const demoFetch: typeof fetch = (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!DEMO_URL || url !== "https://api.anthropic.com/v1/messages") return fetch(input, init);
  const headers = new Headers(init?.headers);
  headers.delete("x-api-key");
  headers.delete("anthropic-dangerous-direct-browser-access");
  return fetch(DEMO_URL, { ...init, headers });
};
