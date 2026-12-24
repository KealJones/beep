import MarkdownIt from "markdown-it";

// Raw HTML off, so anything a message writes as a tag comes out as plain text. Links go only to
// http:, https:, mailto: or a relative address: a blob: or filesystem: page made by code the shell's
// `node` ran would open on the app's own origin and could read its keys. Images show only from data:
// URIs (a logo the model just drew), so a message still can't make the page fetch a URL; any other
// image is its alt text. SVG is safe here: an <img> never runs its scripts. breaks keeps single
// newlines as line breaks, like a chat.
const md = new MarkdownIt({ html: false, linkify: true, breaks: true });
const INLINE_IMAGE = /^data:image\/(?:png|jpeg|gif|webp|svg\+xml);base64,[a-z0-9+/=\s]+$/i;
const LINK = /^(?:https?:|mailto:|(?![a-z][a-z0-9+.-]*:))/i;
md.validateLink = (url) => LINK.test(url.trim()) || INLINE_IMAGE.test(url);
const image = md.renderer.rules.image!;
md.renderer.rules.image = (tokens, i, options, env, self) =>
  INLINE_IMAGE.test(String(tokens[i]!.attrGet("src") ?? "")) ? image(tokens, i, options, env, self) : md.utils.escapeHtml(self.renderInlineAsText(tokens[i]!.children ?? [], options, env));

const linkOpen = md.renderer.rules.link_open ?? ((tokens, i, options, _env, self) => self.renderToken(tokens, i, options));
md.renderer.rules.link_open = (tokens, i, options, env, self) => {
  if (!LINK.test(String(tokens[i]!.attrGet("href") ?? ""))) return "<a>"; // validateLink lets data: images through, for ![]() only
  tokens[i]!.attrSet("target", "_blank");
  tokens[i]!.attrSet("rel", "noopener noreferrer");
  return linkOpen(tokens, i, options, env, self);
};

/** Message markdown as an HTML string that's safe to drop into innerHTML. */
export const renderMarkdown = (text: string) => md.render(text);
