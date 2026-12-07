import { test } from "node:test";
import assert from "node:assert/strict";
import { viewRow } from "../relay/views-rules.ts";

const iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
const mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

test("a view keeps the site, the page without its query, where it came from, and the kind of browser", () => {
  assert.deepEqual(viewRow({ site: "beep", path: "/beep/?k=secret#debug", ref: "https://news.ycombinator.com/item?id=1" }, iphone), { site: "beep", path: "/beep/", referrer: "news.ycombinator.com/item", device: "phone", browser: "Safari" });
  assert.deepEqual(viewRow({ site: "kealjones.com", path: "/", ref: "https://www.linkedin.com/" }, mac), { site: "kealjones.com", path: "/", referrer: "www.linkedin.com", device: "computer", browser: "Chrome" });
  // A click from one of the site's own pages, or no referrer, isn't a source.
  assert.equal(viewRow({ site: "beep", path: "/beep/blog/", ref: "https://kealjones.com/beep/" }, mac)?.referrer, "");
  assert.equal(viewRow({ site: "beep", path: "/x", ref: "javascript:alert(1)" }, mac)?.referrer, "");
});

test("bots, unknown sites and junk aren't counted", () => {
  assert.equal(viewRow({ site: "beep", path: "/" }, "Mozilla/5.0 (compatible; Googlebot/2.1)"), undefined);
  assert.equal(viewRow({ site: "evil.com", path: "/" }, mac), undefined);
  assert.equal(viewRow(null, mac), undefined);
  assert.equal(viewRow({ site: "beep", path: "/" }, ""), undefined);
  assert.equal(viewRow({ site: "beep", path: "https://evil.com/" }, mac)?.path, "/");
});
