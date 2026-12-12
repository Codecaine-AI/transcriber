import type { DictionaryEntry, PersonalDictionary } from "../api.ts";
import { deepgramKeyterms } from "../inference/deepgram.ts";
import {
  dictionaryEntryValidationError,
  dictionaryKey,
  dictionaryValidationError,
  dictionaryVocabularyTerms,
  maximumDictionaryEntries,
} from "./dictionary.ts";

/** The list the import adds to. */
export const importListID = "personal";
/** An entry with this id prefix came from an import. Every other entry is a hand entry. */
export const importedEntryPrefix = "vocabulary:";
const maximumAliases = 8;

export interface VocabularyAlias {
  spelling: string;
  count: number;
}

/** One approved term: its spelling, how often it was said, and its approved heard-as spellings. */
export interface VocabularyTerm {
  term: string;
  count: number;
  aliases: VocabularyAlias[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) >= 0;

function decodePairs(value: unknown): VocabularyAlias[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const pairs: VocabularyAlias[] = [];
  for (const pair of value as unknown[]) {
    if (!isRecord(pair) || typeof pair.heard_as !== "string" || !isCount(pair.count))
      return undefined;
    pairs.push({ spelling: pair.heard_as, count: pair.count });
  }
  return pairs;
}

/** Read a vocabulary file of the personal-model run, returning errors as values.
 * Only "replace" spellings become aliases: a "hint" spelling is right only some of the time.
 * The count of a term is the takes that hold it, in its own spelling or a heard-as spelling.
 */
export function decodeVocabulary(
  value: unknown,
): { value: VocabularyTerm[]; error?: never } | { error: string; value?: never } {
  if (!isRecord(value) || !Array.isArray(value.terms))
    return { error: "The vocabulary file needs a terms array." };
  const terms: VocabularyTerm[] = [];
  const seen = new Set<string>();
  for (const entry of value.terms as unknown[]) {
    if (!isRecord(entry) || typeof entry.term !== "string" || !isCount(entry.train_count))
      return { error: "Each vocabulary term needs a term and a train_count." };
    const heardAs = entry.heard_as;
    const replace = isRecord(heardAs) ? decodePairs(heardAs.replace) : undefined;
    const hint = isRecord(heardAs) ? decodePairs(heardAs.hint) : undefined;
    if (replace === undefined || hint === undefined)
      return { error: `${entry.term} needs heard_as.replace and heard_as.hint lists.` };
    const key = dictionaryKey(entry.term);
    if (seen.has(key)) return { error: `${entry.term} is in the vocabulary file twice.` };
    seen.add(key);
    const count = [...replace, ...hint].reduce((sum, pair) => sum + pair.count, entry.train_count);
    terms.push({ term: entry.term, count, aliases: replace });
  }
  return { value: terms };
}

const suffixes: [string, string][] = [
  ["ies", "y"],
  ["es", ""],
  ["s", ""],
  ["ed", ""],
  ["ed", "e"],
  ["ing", ""],
  ["ing", "e"],
  ["er", ""],
  ["er", "e"],
  ["ers", ""],
  ["ers", "e"],
  ["ly", ""],
];

// A contraction such as "can't" is a word, with either apostrophe.
const wordKey = (word: string) => dictionaryKey(word).replaceAll("\u2019", "'");

/** Build the English-word test from word-list text, one word per line.
 * Names in the list count as words, and plain suffixes are stripped on lookup.
 */
export function englishWordTest(wordList: string) {
  const words = new Set<string>();
  for (const line of wordList.split(/\r?\n/u)) {
    const word = line.trim();
    if (word !== "") words.add(wordKey(word));
  }
  return (spelling: string) => {
    const word = wordKey(spelling);
    return (
      words.has(word) ||
      suffixes.some(
        ([suffix, add]) =>
          word.length > suffix.length + 2 &&
          word.endsWith(suffix) &&
          words.has(`${word.slice(0, -suffix.length)}${add}`),
      )
    );
  };
}

export interface VocabularyImportPlan {
  /** The dictionary after the import. Hand entries are the same objects in the same order. */
  dictionary: PersonalDictionary;
  /** New entries, in the order they join the list: highest count first. */
  added: { term: string; aliases: string[] }[];
  /** Entries of an earlier import that gain aliases. */
  extended: { term: string; aliases: string[] }[];
  /** Terms the dictionary already holds, with nothing new to add. */
  present: string[];
  skippedTerms: { term: string; reason: string }[];
  skippedAliases: { term: string; alias: string; reason: string }[];
  /** Vocabulary terms that Deepgram does not get, because earlier terms fill its limit. */
  beyondKeytermLimit: string[];
}

const sameSpelling = (left: string, right: string) =>
  left.normalize("NFC") === right.normalize("NFC");
const byCount = <Item extends { count: number }>(text: (item: Item) => string) => {
  return (left: Item, right: Item) =>
    right.count - left.count || (text(left) < text(right) ? -1 : text(left) > text(right) ? 1 : 0);
};

/** Plan the import of approved terms into the Personal list.
 * A hand entry is never removed, edited or moved. An imported entry only gains aliases.
 * A term that a hand entry already holds keeps the hand spelling, and its new aliases go
 * into a separate imported entry for that same spelling.
 */
export function planVocabularyImport(
  current: PersonalDictionary,
  vocabulary: VocabularyTerm[],
  isEnglishWord: (spelling: string) => boolean,
): { value: VocabularyImportPlan; error?: never } | { error: string; value?: never } {
  const invalid = dictionaryValidationError(current);
  if (invalid !== undefined) return { error: invalid };
  const dictionary: PersonalDictionary = {
    lists: current.lists.map((list) => ({ ...list, entries: [...list.entries] })),
  };
  const personal = dictionary.lists.find((list) => list.id === importListID);
  if (personal === undefined) return { error: "The dictionary has no Personal list." };

  // Each spelling has one preferred word across all lists, so one map holds them all.
  const preferred = new Map<string, string>();
  const entries = () => dictionary.lists.flatMap((list) => list.entries);
  for (const entry of entries())
    for (const spelling of [entry.term, ...entry.aliases])
      preferred.set(dictionaryKey(spelling), entry.term);
  let entryCount = entries().length;

  const plan: VocabularyImportPlan = {
    dictionary,
    added: [],
    extended: [],
    present: [],
    skippedTerms: [],
    skippedAliases: [],
    beyondKeytermLimit: [],
  };
  const held: string[] = [];

  for (const item of vocabulary.toSorted(byCount((term) => term.term))) {
    const termKey = dictionaryKey(item.term);
    const id = `${importedEntryPrefix}${termKey}`;
    const termError = dictionaryEntryValidationError({
      id,
      term: item.term,
      aliases: [],
      isPriority: false,
    });
    if (termError !== undefined) {
      plan.skippedTerms.push({ term: item.term, reason: termError });
      continue;
    }
    const holder = preferred.get(termKey);
    if (holder !== undefined && dictionaryKey(holder) !== termKey) {
      plan.skippedTerms.push({
        term: item.term,
        reason: `The dictionary already corrects this spelling to ${holder}.`,
      });
      continue;
    }
    // The spelling the dictionary already has stands.
    const term = holder ?? item.term;
    const idOwner = entries().find((entry) => entry.id.normalize("NFC") === id.normalize("NFC"));
    if (idOwner !== undefined && !sameSpelling(idOwner.term, term)) {
      plan.skippedTerms.push({
        term: item.term,
        reason: `Its imported entry now holds ${idOwner.term}.`,
      });
      continue;
    }

    const accepted: string[] = [];
    const skip = (alias: string, reason: string) =>
      plan.skippedAliases.push({ term: item.term, alias, reason });
    let room = maximumAliases - (idOwner?.aliases.length ?? 0);
    for (const alias of item.aliases.toSorted(byCount((pair) => pair.spelling))) {
      const spelling = alias.spelling;
      const key = dictionaryKey(spelling);
      const aliasError = dictionaryEntryValidationError({
        id,
        term,
        aliases: [spelling],
        isPriority: false,
      });
      const owner = preferred.get(key);
      if (key === termKey) continue; // Capitalization is corrected without an alias.
      if (aliasError !== undefined) skip(spelling, aliasError);
      else if (owner !== undefined && sameSpelling(owner, term)) continue;
      else if (owner !== undefined) skip(spelling, `The dictionary corrects it to ${owner}.`);
      // A phrase of several words is kept: Ford approved each pair, and most heard-as
      // spellings are a name split into plain words, such as "tail scale".
      else if (!/\p{White_Space}/u.test(spelling) && isEnglishWord(spelling))
        skip(spelling, "It is an English word.");
      else if (room <= 0) skip(spelling, `An entry holds at most ${maximumAliases} corrections.`);
      else {
        accepted.push(spelling);
        preferred.set(key, term);
        room -= 1;
      }
    }

    if (idOwner !== undefined) {
      if (accepted.length === 0) plan.present.push(term);
      else {
        const next: DictionaryEntry = { ...idOwner, aliases: [...idOwner.aliases, ...accepted] };
        for (const list of dictionary.lists)
          list.entries = list.entries.map((entry) => (entry === idOwner ? next : entry));
        plan.extended.push({ term, aliases: accepted });
      }
      held.push(term);
      continue;
    }
    if (holder !== undefined && accepted.length === 0) {
      plan.present.push(term);
      held.push(term);
      continue;
    }
    if (entryCount >= maximumDictionaryEntries) {
      for (const spelling of accepted) preferred.delete(dictionaryKey(spelling));
      plan.skippedTerms.push({
        term: item.term,
        reason: `The dictionary is full at ${maximumDictionaryEntries} words.`,
      });
      continue;
    }
    personal.entries.push({ id, term, aliases: accepted, isPriority: false });
    preferred.set(termKey, term);
    entryCount += 1;
    plan.added.push({ term, aliases: accepted });
    held.push(term);
  }

  const error = dictionaryValidationError(dictionary);
  if (error !== undefined) return { error };
  const sent = new Set(deepgramKeyterms(dictionaryVocabularyTerms(dictionary)).map(dictionaryKey));
  plan.beyondKeytermLimit = held.filter((term) => !sent.has(dictionaryKey(term)));
  return { value: plan };
}
