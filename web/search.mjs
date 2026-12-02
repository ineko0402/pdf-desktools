const normalize = text => text.normalize('NFKC').toLocaleLowerCase();

export function findText(items, query) {
  const needle = normalize(query).replace(/\s+/gu, ' ').trim();
  if (!needle) return [];
  let haystack = '';
  const locations = [];
  const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  let span = 0;
  function append(text, location) {
    for (const character of text) {
      if (/\s/u.test(character)) {
        if (!haystack || haystack.endsWith(' ')) continue;
        haystack += ' ';
      } else haystack += character;
      for (let unit = 0; unit < character.length; unit++) locations.push(location);
    }
  }
  for (const item of items) {
    if (item.str === undefined) continue;
    if (item.str.length) {
      for (const { segment, index } of segmenter.segment(item.str)) {
        append(normalize(segment), { span, start: index, end: index + segment.length });
      }
    }
    span++;
    if (item.hasEOL) append(' ', undefined);
  }
  const hits = [];
  for (let index = haystack.indexOf(needle); index >= 0; index = haystack.indexOf(needle, index + needle.length)) {
    const start = locations[index];
    const end = locations[index + needle.length - 1];
    if (start && end) hits.push({ start, end });
  }
  return hits;
}

export function hitRange(layer, hit) {
  const start = layer.textDivs[hit.start.span]?.firstChild;
  const end = layer.textDivs[hit.end.span]?.firstChild;
  if (!start || !end) return undefined;
  const range = document.createRange();
  range.setStart(start, hit.start.start);
  range.setEnd(end, hit.end.end);
  return range;
}
