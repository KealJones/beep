import MarkdownIt from "markdown-it";

// Raw HTML off, so anything a message writes as a tag comes out as plain text; markdown-it also
// refuses javascript:, vbscript: and data: links on its own. Images are off so a message can't
// make the page fetch a remote URL. breaks keeps single newlines as line breaks, like a chat.
const md = new MarkdownIt({ html: false, linkify: true, breaks: true });
md.disable("image");

const linkOpen = md.renderer.rules.link_open ?? ((tokens, i, options, _env, self) => self.renderToken(tokens, i, options));
md.renderer.rules.link_open = (tokens, i, options, env, self) => {
  tokens[i]!.attrSet("target", "_blank");
  tokens[i]!.attrSet("rel", "noopener noreferrer");
  return linkOpen(tokens, i, options, env, self);
};

/** Message markdown as an HTML string that's safe to drop into innerHTML. */
export const renderMarkdown = (text: string) => md.render(text);
