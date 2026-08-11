/**
 * Anthropic provider — kept alongside Gemini so the two can be compared on the
 * same recordings. Answer quality in Kazakh and Mongolian is exactly the kind
 * of thing that is worth measuring rather than assuming.
 *
 * It parses the same tagged format, but never returns a link: search grounding
 * here would need Anthropic's own web_search tool, and links must come from
 * real search results rather than model memory. So on this provider SOURCE is
 * always ignored and the "open" button never appears.
 */

import Anthropic from '@anthropic-ai/sdk';
import { parseTaggedOutput } from './llm-gemini.js';

export const DEFAULT_MODEL = 'claude-opus-5';

/**
 * `max_tokens` caps thinking *and* visible text together on Claude Opus 5,
 * where thinking is on by default. Keep it generous so a long think cannot
 * truncate the answer — brevity comes from the prompt, not this ceiling.
 */
const MAX_TOKENS = 4000;

export async function generate({ systemPrompt, transcript, apiKey, effort = 'low', model = DEFAULT_MODEL }) {
  const client = new Anthropic({ apiKey });

  const response = await client.beta.messages.create({
    model,
    max_tokens: MAX_TOKENS,

    // Safety classifiers can decline a request outright. Server-side fallbacks
    // re-serve it on a suitable model within the same call instead of failing.
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',

    // Thinking stays on (recommended on Opus 5); low effort keeps latency down,
    // which matters more here than depth for everyday spoken questions.
    thinking: { type: 'adaptive' },
    output_config: { effort },

    system: systemPrompt,
    messages: [{ role: 'user', content: transcript }],
  });

  // Check stop_reason before touching content: on a refusal it may be empty.
  const refused = response.stop_reason === 'refusal';

  const text = response.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('')
    .trim();

  const parsed = parseTaggedOutput(text);

  return {
    text: parsed.spoken,
    displayText: parsed.display || parsed.spoken,
    link: null,       // no grounding on this provider — see the note above
    grounded: false,
    refused,
    stopReason: response.stop_reason,
    stopDetails: response.stop_details ?? null,
    servedBy: response.model,
    usage: {
      input_tokens: response.usage?.input_tokens ?? 0,
      output_tokens: response.usage?.output_tokens ?? 0,
    },
  };
}
