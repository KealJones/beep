import MarkdownIt from "markdown-it";

// Raw HTML off, so anything a message writes as a tag comes out as plain text; markdown-it also
// refuses javascript:, vbscript: and data: links on its own. Images show only from data: URIs (a
// logo the model just drew), so a message still can't make the page fetch a URL; any other image
// is its alt text. SVG is safe here: an <img> never runs its scripts. breaks keeps single newlines
// as line breaks, like a chat.
const md = new MarkdownIt({ html: false, linkify: true, breaks: true });
const INLINE_IMAGE = /^data:image\/(?:png|jpeg|gif|webp|svg\+xml);base64,[a-z0-9+/=\s]+$/i;
const validate = md.validateLink.bind(md);
md.validateLink = (url) => validate(url) || INLINE_IMAGE.test(url);
const image = md.renderer.rules.image!;
md.renderer.rules.image = (tokens, i, options, env, self) =>
  INLINE_IMAGE.test(String(tokens[i]!.attrGet("src") ?? "")) ? image(tokens, i, options, env, self) : md.utils.escapeHtml(self.renderInlineAsText(tokens[i]!.children ?? [], options, env));

const linkOpen = md.renderer.rules.link_open ?? ((tokens, i, options, _env, self) => self.renderToken(tokens, i, options));
md.renderer.rules.link_open = (tokens, i, options, env, self) => {
  tokens[i]!.attrSet("target", "_blank");
  tokens[i]!.attrSet("rel", "noopener noreferrer");
  return linkOpen(tokens, i, options, env, self);
};

/** Message markdown as an HTML string that's safe to drop into innerHTML. */
export const renderMarkdown = (text: string) => md.render(text);
