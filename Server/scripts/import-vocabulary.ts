import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import type { PreferencesSnapshot } from "../src/api.ts";
import { decodePersonalDictionary } from "../src/domain/dictionary.ts";
import {
  decodeVocabulary,
  englishWordTest,
  planVocabularyImport,
} from "../src/domain/vocabulary-import.ts";

const projectDirectory = resolve(import.meta.dirname, "../..");
const usage = `bun run import:vocabulary -- --vocabulary PATH [--apply]
  [--server http://127.0.0.1:8393] [--token-file .local/dev-server/token]
  [--words /usr/share/dict/words] [--backup-dir .local/vocabulary-import]

Adds the approved terms of a personal-model vocabulary.json to the Personal list of a
running server. Without --apply it prints the plan and changes nothing.
A hand entry is never removed, edited or moved. A one-word alias that is an English word is
skipped. With --apply the preferences from before the import are saved in --backup-dir first.`;

const fail = (message: string): never => {
  console.error(message);
  process.exit(1);
};

const { values } = parseArgs({
  options: {
    vocabulary: { type: "string" },
    server: { type: "string", default: "http://127.0.0.1:8393" },
    "token-file": { type: "string", default: resolve(projectDirectory, ".local/dev-server/token") },
    words: { type: "string", default: "/usr/share/dict/words" },
    "backup-dir": {
      type: "string",
      default: resolve(projectDirectory, ".local/vocabulary-import"),
    },
    apply: { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});

if (values.help || values.vocabulary === undefined) {
  console.log(usage);
  process.exit(values.help ? 0 : 1);
}

const read = (path: string, what: string) =>
  readFile(path, "utf8").catch(() => fail(`Cannot read the ${what} at ${path}.`));

// A missing word list stops the import: without it an English-word alias would get in.
const isEnglishWord = englishWordTest(await read(values.words, "English word list"));
let vocabularyJSON: unknown;
try {
  vocabularyJSON = JSON.parse(await read(values.vocabulary, "vocabulary file"));
} catch {
  fail("The vocabulary file is not JSON.");
}
const vocabulary = decodeVocabulary(vocabularyJSON);
if (vocabulary.error !== undefined) fail(vocabulary.error);

const token = (await read(values["token-file"], "server token")).trim();
const endpoint = new URL("/v1/preferences", values.server);
const request = async (body?: string) => {
  const response = await fetch(endpoint, {
    method: body === undefined ? "GET" : "PUT",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body }),
  }).catch(() => fail(`Cannot reach the server at ${endpoint.origin}.`));
  const text = await response.text();
  if (!response.ok) fail(`The server answered ${response.status}: ${text.slice(0, 300)}`);
  return text;
};

const before = await request();
const snapshot = JSON.parse(before) as PreferencesSnapshot;
const current = decodePersonalDictionary(snapshot.preferences.dictionary);
if (current.error !== undefined) fail(current.error);
const planned = planVocabularyImport(current.value!, vocabulary.value!, isEnglishWord);
if (planned.error !== undefined) fail(planned.error);
const plan = planned.value!;

const withAliases = (entry: { term: string; aliases: string[] }) =>
  entry.aliases.length === 0 ? entry.term : `${entry.term} <= ${entry.aliases.join(", ")}`;
const section = (title: string, lines: string[]) => {
  console.log(`\n${title}: ${lines.length}`);
  for (const line of lines) console.log(`  ${line}`);
};
section("New entries, highest count first", plan.added.map(withAliases));
section("Imported entries that gain aliases", plan.extended.map(withAliases));
section("Already in the dictionary", plan.present);
section(
  "Terms skipped",
  plan.skippedTerms.map((skipped) => `${skipped.term}: ${skipped.reason}`),
);
section(
  "Aliases skipped",
  plan.skippedAliases.map((skipped) => `${skipped.alias} (${skipped.term}): ${skipped.reason}`),
);
section("Terms that Deepgram does not get, past its keyterm limit", plan.beyondKeytermLimit);

const changes = plan.added.length + plan.extended.length;
if (changes === 0) console.log("\nNothing to import.");
else if (!values.apply) console.log("\nDry run. Pass --apply to write these changes.");
else {
  await mkdir(values["backup-dir"], { recursive: true, mode: 0o700 });
  const backup = resolve(values["backup-dir"], `preferences-r${snapshot.revision}.json`);
  await writeFile(backup, before, { mode: 0o600 });
  // The revision makes the server refuse this write if the preferences changed meanwhile.
  const update: PreferencesSnapshot = {
    revision: snapshot.revision,
    preferences: { ...snapshot.preferences, dictionary: plan.dictionary },
  };
  const after = JSON.parse(await request(JSON.stringify(update))) as PreferencesSnapshot;
  console.log(`\nImported. Preferences revision ${after.revision}. Backup: ${backup}`);
}
