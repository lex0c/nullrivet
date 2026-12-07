// The first key repeated in one object of `text`, which is valid JSON. JSON.parse keeps the last
// of two equal keys and drops the first without a word: a second "deny" would empty the first.
export const repeatedKey = (text: string): string | null => {
  // The keys of each object open around the current position; null for an array.
  const open: (Set<string> | null)[] = [];
  let atKey = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (char === '"') {
      let end = i + 1;
      while (text[end] !== '"') end += text[end] === '\\' ? 2 : 1;
      const keys = open.at(-1);
      if (atKey && keys) {
        const key = JSON.parse(text.slice(i, end + 1)) as string;
        if (keys.has(key)) return key;
        keys.add(key);
      }
      atKey = false;
      i = end;
    } else if (char === '{') {
      open.push(new Set());
      atKey = true;
    } else if (char === '[') {
      open.push(null);
    } else if (char === '}' || char === ']') {
      open.pop();
    } else if (char === ',') {
      atKey = open.at(-1) instanceof Set;
    }
  }
  return null;
};
