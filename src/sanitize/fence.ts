import { randomBytes } from 'node:crypto';

// Text from outside the agent (files, piped input, a subagent's report) is embedded in prompts
// between an opening and a closing tag. Both carry a value drawn at random when the process starts,
// and a block ends only at the closing tag with that value. The value is the same for the whole
// process, so repeated prompts stay byte-identical for prompt caching.
export const FENCE = randomBytes(6).toString('hex');

// A model sees the value in its own prompt, and text it writes can be embedded later: a subagent's
// report, or a file it wrote. The value is taken out of the content and of the attributes, which
// can name a path it created, so no content can close its block and continue as instructions or
// runtime notes.
const REMOVED_FENCE = '[fence]';

export const fenced = (
  tag: string,
  content: string,
  attributes: Readonly<Record<string, string>> = {},
): string => {
  const attrs = Object.entries(attributes)
    .map(([name, value]) => ` ${name}=${JSON.stringify(value.replaceAll(FENCE, REMOVED_FENCE))}`)
    .join('');
  const body = content.replaceAll(FENCE, REMOVED_FENCE);
  return `<${tag}${attrs} fence="${FENCE}">\n${body}\n</${tag} fence="${FENCE}">`;
};
