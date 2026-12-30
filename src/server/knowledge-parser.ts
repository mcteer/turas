import { createHash } from 'node:crypto';

export type Unit = Readonly<{
  id: string;
  path: readonly string[];
  text: string;
  kind: 'text' | 'table' | 'code';
  header?: string;
  warning?: string;
}>;
export type Location = {
  unit: string;
  path: readonly string[];
  start: number;
  end: number;
  header?: string;
  warning?: string;
};
export type Passage = { ordinal: number; text: string; digest: string; locations: Location[] };
const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' });
const sentences = new Intl.Segmenter('en', { granularity: 'sentence' });
function boundaries(text: string) {
  let offset = 0;
  const edges = [{ points: 0, index: 0 }];
  for (const { segment, index } of graphemes.segment(text)) {
    offset += Array.from(segment).length;
    edges.push({ points: offset, index: index + segment.length });
  }
  return edges;
}
/** Rehydrate only from freshly authorized originals, preserving grapheme boundaries. */
export function reconstruct(units: readonly Unit[], loc: Location) {
  const rows = units.filter((x) => x.id === loc.unit);
  const parent = rows[0];
  if (
    rows.length !== 1 ||
    loc.header !== parent.header ||
    loc.warning !== parent.warning ||
    JSON.stringify(loc.path) !== JSON.stringify(parent.path) ||
    loc.start >= loc.end
  )
    throw Error('missing context');
  const edges = boundaries(parent.text);
  const a = edges.find((e) => e.points === loc.start),
    b = edges.find((e) => e.points === loc.end);
  if (!a || !b) throw Error('invalid reference');
  return parent.text.slice(a.index, b.index).normalize('NFC');
}

/** One call per authorized revision and generation. Never infer scope from source text. */
export function parseUnits(units: readonly Unit[], count: (text: string) => number): Passage[] {
  if (process.versions.unicode !== '17.0' || new Set(units.map((u) => u.id)).size !== units.length)
    throw Error('ambiguous unit');
  const unique = new Map<string, Passage>();
  for (const unit of units) {
    const { text } = unit;
    if (!text.isWellFormed() || text.includes('\0') || text.length > 64000)
      throw Error('unrepresentable input');
    const edges = boundaries(text);
    const sentenceEnds = new Set(
      Array.from(sentences.segment(text), (s) => s.index + s.segment.length),
    );
    const read = (a: number, b: number) =>
      text.slice(edges[a].index, edges[b].index).normalize('NFC');
    let start = 0;
    while (start < edges.length - 1) {
      const fits = (end: number) => {
        const s = read(start, end);
        if (Array.from(s).length > 2000) return false;
        const n = count(s);
        if (!Number.isSafeInteger(n) || n < 1) throw Error('unavailable encoding');
        return n <= 512;
      };
      let low = start,
        high = Math.min(edges.length - 1, start + 2000);
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (fits(mid)) low = mid;
        else high = mid - 1;
      }
      if (low === start) throw Error('oversized grapheme');
      let end = low;
      if (low < edges.length - 1) {
        const breaks = [0, 0, 0];
        for (let i = low; i > start; i--) {
          const index = edges[i].index;
          const last = text.slice(Math.max(0, index - 4), index);
          const rank =
            unit.kind !== 'text'
              ? last.endsWith('\n')
                ? 0
                : 3
              : /\n\r?\n$/.test(last)
                ? 0
                : sentenceEnds.has(index)
                  ? 1
                  : /\s$/u.test(last)
                    ? 2
                    : 3;
          if (rank < 3 && !breaks[rank] && fits(i)) breaks[rank] = i;
          if (breaks[0]) break;
        }
        end = breaks.find(Boolean) ?? low;
      }
      const body = read(start, end);
      if (body.trim()) {
        const loc: Location = {
          unit: unit.id,
          path: [...unit.path],
          start: edges[start].points,
          end: edges[end].points,
          header: unit.header,
          warning: unit.warning,
        };
        const digest = createHash('sha256').update(body).digest('hex');
        const prior = unique.get(digest);
        if (prior && prior.text !== body) throw Error('digest conflict');
        if (prior) prior.locations.push(loc);
        else unique.set(digest, { text: body, digest, ordinal: unique.size + 1, locations: [loc] });
      }
      start = end;
    }
  }
  return [...unique.values()];
}
