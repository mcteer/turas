import { encode } from 'gpt-tokenizer/encoding/cl100k_base';

/** Count untrusted source data literally, including provider control strings. */
export function countTokens(text: string) {
  return encode(text, { disallowedSpecial: new Set<string>() }).length;
}
