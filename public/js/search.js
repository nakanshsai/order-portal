/**
 * Product search. Every word typed has to fit the product somewhere: its name, brand, category,
 * pack size or codes. Words can be unfinished, in any order, and misspelt.
 */

const UNITS = {
  kg: 'kg', kgs: 'kg', kilo: 'kg', g: 'g', gm: 'g', gms: 'g', gram: 'g', grams: 'g',
  l: 'l', lt: 'l', ltr: 'l', litre: 'l', litres: 'l', liter: 'l', ml: 'ml', p: 'p',
};
const SIZE = new RegExp(`(\\d+(?:\\.\\d+)?)\\s*(${Object.keys(UNITS).sort((a, b) => b.length - a.length).join('|')})(?![a-z])`, 'g');

/** Splits text into words. "150 GM", "150g" and "150 g" all become "150g". */
export function words(text) {
  return String(text).toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(SIZE, (match, number, unit) => ` ${Number(number)}${UNITS[unit]} `)
    .replace(/(^|\D)\.+/g, '$1 ') // A dot only counts between two digits, as in 1.5.
    .split(/[^\p{L}\p{N}.]+|\.(?!\d)/u).filter(Boolean);
}

/** How a word sounds, so jeera and jira, or masoori and masuri, are the same. */
const sound = (word) => word
  .replace(/ee/g, 'i').replace(/oo/g, 'u').replace(/y$/, 'i')
  .replace(/([tdbkgs])h/g, '$1').replace(/ph/g, 'f').replace(/w/g, 'v').replace(/z/g, 's')
  .replace(/(.)\1+/g, '$1');

/** The fewest typing mistakes between `typed` and the start of `word`, or `word` as a whole. */
function mistakes(typed, word) {
  let before = [];
  let last = Array.from({ length: word.length + 1 }, (_, i) => i);
  for (let i = 1; i <= typed.length; i += 1) {
    const row = [i];
    for (let j = 1; j <= word.length; j += 1) {
      row[j] = Math.min(last[j] + 1, row[j - 1] + 1, last[j - 1] + (typed[i - 1] === word[j - 1] ? 0 : 1));
      const swapped = i > 1 && j > 1 && typed[i - 1] === word[j - 2] && typed[i - 2] === word[j - 1];
      if (swapped) row[j] = Math.min(row[j], before[j - 2] + 1);
    }
    before = last;
    last = row;
  }
  return Math.min(...last);
}

const allowed = (length) => (length < 3 ? 0 : length < 8 ? 1 : 2);

// A number is never guessed at: 5kg must not find 1kg.
const guessable = (typed, word) => !typed.number && !word.number && typed.sound.length > 1;

// From strictest to loosest. Each gives how well one typed word fits one word of a product, 0 for not at all.
const WAYS = [
  (typed, word) => (word.text === typed.text ? 1 : word.text.startsWith(typed.text) ? 0.8
    : typed.text.length > 2 && !word.joined && word.text.includes(typed.text) ? 0.5 : 0),
  (typed, word) => (!guessable(typed, word) ? 0 : word.sound.startsWith(typed.sound) ? 0.6
    : typed.sound.length > 3 && !word.joined && word.sound.includes(typed.sound) ? 0.4 : 0),
  (typed, word) => {
    if (!guessable(typed, word)) return 0;
    // Short words have so many near misses that the first letter has to be right.
    if (typed.sound.length < 5 && typed.sound[0] !== word.sound[0]) return 0;
    const count = mistakes(typed.sound, word.sound);
    return count <= allowed(typed.sound.length) ? 0.4 - count * 0.1 : 0;
  },
];

const readWord = (text) => ({ text, sound: sound(text), number: /\d/.test(text) });
const FIELDS = [['name', 3], ['brand', 2], ['category', 2], ['sap_sku', 2], ['sku', 2], ['pack_size', 1]];

/** Each word of a text, and each pair of neighbours joined, so "mysorepak" finds "Mysore Pak". */
function readField(text, weight) {
  const list = words(text);
  return [
    ...list.map((word) => ({ ...readWord(word), weight })),
    ...list.slice(1).map((word, i) => ({ ...readWord(list[i] + word), weight: weight / 2, joined: true })),
  ];
}

/** Prepares a list for searching. `search(typed)` returns the items that fit, best first. */
export function createSearch(items, fields = FIELDS) {
  const entries = items.map((item) => ({
    item,
    words: fields.flatMap(([field, weight]) => readField(item[field] ?? '', weight)),
  }));

  function find(typed, waysFor) {
    let left = entries.map((entry) => ({ entry, score: 0 }));
    for (const word of typed) {
      const ways = waysFor(word);
      left = left.flatMap(({ entry, score }) => {
        const best = Math.max(0, ...entry.words.map((other) => Math.max(0, ...ways.map((way) => way(word, other))) * other.weight));
        return best ? [{ entry, score: score + best }] : [];
      });
    }
    return left;
  }

  return function search(text) {
    const typed = words(text).map(readWord);
    // A word counts as misspelt only when no product has it as typed.
    const strict = (word) => WAYS.filter((way) => entries.some((entry) => entry.words.some((other) => way(word, other)))).slice(0, 1);
    let found = find(typed, strict);
    // Each word exists but no product has them all, as in "supr you", so allow for mistakes in every word.
    if (!found.length) found = find(typed, () => WAYS);
    return found.sort((a, b) => b.score - a.score).map(({ entry }) => entry.item);
  };
}
