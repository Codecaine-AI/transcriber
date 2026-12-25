// The 30-day local delete, as a dry run only. It lists the archive records that the delete gate
// would let go, and why each other record stays. It never deletes, moves or changes a file: there
// is no delete in this client. A record is deletable only when all of these hold:
//   - its recorded_at is more than 30 days old
//   - it has a stored confirm, and its texts and its source WAV still match that confirm: the WAV
//     is hashed again, a 0-frame WAV counts as no audio (the sync sent it text-only), and the hub
//     checks that its FLAC was made from a WAV of that SHA-256
//   - the hub's reconfirm of the stored hashes is ok (the hub hashes the FLAC on the share again)
//   - its channel result is not "differs" (the mono FLAC drops extra channels with other audio)
//   - the hub holds audio for it, or every audio file of the record is empty: the sync sends only
//     the source WAV, so a take can hold other audio that the hub never got
//   - it holds no second source WAV with audio: the sync sends only the first one
//   - its artifacts folder holds no file that is unlisted or of an unknown kind. An export file counts
//     as text only when the export lists it under a transcript key alone, and it is a .txt with text
import { isUtf8 } from "node:buffer";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { Cause, Effect } from "effect";
import { attempt, codeOf, type IoError, type JobError } from "../../../Hub/src/errors.ts";
import type { Sha256 } from "../../../Hub/src/record.ts";
import {
  readRecord,
  recordDirs,
  transcriptNames,
  type ArchiveRecord,
  type SourceWav,
} from "./archive.ts";
import { scanWav } from "./audio.ts";
import type { ConfirmStore } from "./confirms.ts";
import { HubClient, StopRun, type HubTarget, type Stop } from "./hub-client.ts";
import { clientWindowOpen, message } from "./sync.ts";

export const REASONS = [
  "unreadable", // metadata.json or a text file cannot be read
  "no_time", // a Wispr Flow row without a timestamp: its age is unknown
  "too_new",
  "not_confirmed",
  "local_changed", // the record's texts or source WAV differ from what was confirmed
  "reconfirm_failed",
  "channels_differ",
  "audio_not_on_hub", // it holds audio, or a file that could be audio, that the hub does not hold
  "deletable",
] as const;
export type Reason = (typeof REASONS)[number];

// DryRunEntry stays a TypeScript type: it uses Reason, which stays a TypeScript type.
export type DryRunEntry = {
  recording_id: string | null;
  dir: string;
  recorded_at: string | null;
  reason: Reason;
  detail?: unknown;
};

// DryRunResult stays a TypeScript type: it uses Reason, which stays a TypeScript type.
export type DryRunResult = {
  cutoff: string;
  counts: Record<Reason, number>;
  unchecked: number; // records the run did not reach because it stopped
  stopped: Stop | null;
  hub: string | null;
  entries: DryRunEntry[];
};

export const DAY_MS = 24 * 60 * 60 * 1000;

/// The SHA-256 of the record's source WAV as it is now, null when it holds no audio (no WAV, or a
/// WAV of 0 frames), or "differs" when the file does not hash to the sha256 metadata.json lists.
const localSource = (
  wav: SourceWav | null,
): Effect.Effect<Sha256 | null | "differs", JobError | IoError> =>
  wav === null
    ? Effect.succeed(null)
    : scanWav(wav.path).pipe(
        Effect.map((scan) =>
          scan.sha256 !== wav.sha256
            ? "differs"
            : Math.floor(scan.layout.dataBytes / scan.layout.blockAlign) === 0
              ? null
              : scan.sha256,
        ),
      );

/// Whether an audio artifact verifiably holds no audio: a file with no bytes, an empty JSON list of
/// Opus chunks, or a WAV that ends where its samples would start. A wrong header can count 0 frames
/// while sound follows. A file that cannot be read is not empty.
const isEmptyAudio = (kind: unknown, path: string): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    if ((yield* attempt(() => stat(path))).size === 0) return true;
    if (kind === "opus")
      return /^\s*\[\s*\]\s*$/.test(yield* attempt(() => readFile(path, "utf8")));
    const { layout, bytes } = yield* scanWav(path);
    return layout.dataBytes === 0 && bytes === layout.dataOffset;
  }).pipe(Effect.catchCause(() => Effect.succeed(false))); // parseWavHeader throws on a cut header

/// Whether a file is a .txt that holds text: UTF-8 with no zero byte.
const isText = (path: string): Effect.Effect<boolean> =>
  /\.txt$/i.test(path)
    ? attempt(() => readFile(path)).pipe(
        Effect.map((data) => isUtf8(data) && !data.includes(0)),
        Effect.catchCause(() => Effect.succeed(false)),
      )
    : Effect.succeed(false);

/// The kinds of audio artifact that archive.py writes.
const AUDIO_KINDS: unknown[] = ["audio", "original-audio", "opus"];

/// What a delete could lose, by artifact kind: audio when the hub holds none for the take, a second
/// WAV of the source WAV's kind, and everything that is not known to be something else. archive.py
/// files any unknown export file as "source-text", so a file counts as text only when each name it
/// had is listed in the export under a transcript key alone, and it is a .txt that holds text. A
/// copy that failed before the metadata was saved leaves a file that metadata.json does not list.
const unsentKinds = Effect.fn("unsentKinds")(function* (
  record: ArchiveRecord,
  hubHasAudio: boolean,
) {
  const folder = join(record.dir, "artifacts");
  const files = yield* attempt(() => readdir(folder)).pipe(
    Effect.catchIf(
      (error) => codeOf(error) === "ENOENT",
      () => Effect.succeed<string[]>([]),
    ),
  );
  const known = new Set(record.artifacts.map((a) => a.path));
  const out = files.some((name) => name !== ".DS_Store" && !known.has(join(folder, name)))
    ? ["unlisted"]
    : [];
  const transcripts = yield* transcriptNames(record.exports);
  const source = record.sourceWav;
  for (const { kind, path, names } of record.artifacts) {
    if (kind === "screenshot") continue;
    const listed = names.length > 0 && names.every((name) => transcripts.has(name));
    if (kind === "source-text" && listed && path && (yield* isText(path))) continue;
    const second = source !== null && kind === source.kind && path !== source.path;
    const held = hubHasAudio && !second; // the hub holds this audio, or audio of the same take
    if (AUDIO_KINDS.includes(kind) && (held || (path && (yield* isEmptyAudio(kind, path)))))
      continue;
    out.push(typeof kind === "string" ? kind : "unknown");
  }
  return out;
});

export const deleteDryRun = Effect.fn("deleteDryRun")(function* (opts: {
  archiveRoot: string;
  store: ConfirmStore;
  target: HubTarget;
  days?: number;
  now?: () => Date;
}) {
  const now = opts.now ?? (() => new Date());
  const cutoff = new Date(now().getTime() - (opts.days ?? 30) * DAY_MS).toISOString();
  const dirs = yield* recordDirs(opts.archiveRoot);
  const counts = Object.fromEntries(REASONS.map((r) => [r, 0])) as Record<Reason, number>;
  const result: DryRunResult = {
    cutoff,
    counts,
    unchecked: 0,
    stopped: null,
    hub: null,
    entries: [],
  };
  const hub = new HubClient(opts.target);
  const add = (e: DryRunEntry) => {
    counts[e.reason]++;
    result.entries.push(e);
  };

  for (const [i, dir] of dirs.entries()) {
    const read = yield* Effect.exit(readRecord(dir));
    if (read._tag === "Failure") {
      add({
        recording_id: null,
        dir,
        recorded_at: null,
        reason: "unreadable",
        detail: message(Cause.squash(read.cause)),
      });
      continue;
    }
    const record = read.value;
    const base = { recording_id: record.recordingId, dir, recorded_at: record.recordedAt };
    if (record.recordedAt === null) {
      add({ ...base, reason: "no_time" });
      continue;
    }
    if (record.recordedAt >= cutoff) {
      add({ ...base, reason: "too_new" });
      continue;
    }
    const confirm = opts.store.get(record.recordingId);
    if (!confirm) {
      add({ ...base, reason: "not_confirmed" });
      continue;
    }
    const scanned = yield* Effect.exit(localSource(record.sourceWav));
    if (scanned._tag === "Failure") {
      add({ ...base, reason: "unreadable", detail: message(Cause.squash(scanned.cause)) });
      continue;
    }
    const source = scanned.value;
    const changed = [
      ["raw", confirm.raw_sha256, record.textSha256.raw],
      ["clean", confirm.clean_sha256, record.textSha256.clean],
      ["audio", confirm.flac_sha256 !== null, source !== null],
    ].flatMap(([field, confirmed, local]) => (confirmed === local ? [] : [field]));
    if (source === "differs") changed.push("audio_file");
    if (changed.length) {
      add({ ...base, reason: "local_changed", detail: changed });
      continue;
    }
    const asked = yield* Effect.result(
      Effect.gen(function* () {
        yield* clientWindowOpen(now());
        result.hub ??= yield* hub.connect();
        return yield* hub.reconfirm(record.recordingId, {
          flac_sha256: confirm.flac_sha256,
          text_sha256: { raw: confirm.raw_sha256, clean: confirm.clean_sha256 },
          source_sha256: source === "differs" ? null : source,
        });
      }),
    );
    if (asked._tag === "Failure") {
      const error = asked.failure;
      if (error instanceof StopRun) {
        result.stopped = error.stop;
        result.unchecked = dirs.length - i;
        break;
      }
      add({
        ...base,
        reason: "reconfirm_failed",
        detail: { status: error.status, code: error.code },
      });
      continue;
    }
    const reply: unknown = asked.success;
    const ok =
      typeof reply === "object" && reply !== null && (reply as { ok?: unknown }).ok === true;
    // The hub's FLAC came from another WAV than the one in the folder now.
    const fields = mismatchFields(reply);
    if (!ok && fields.length === 1 && fields[0] === "source") {
      add({ ...base, reason: "local_changed", detail: ["audio_source"] });
      continue;
    }
    if (!ok) {
      add({ ...base, reason: "reconfirm_failed", detail: reply });
      continue;
    }
    if (confirm.channels?.differing.length) {
      add({ ...base, reason: "channels_differ", detail: confirm.channels });
      continue;
    }
    const unsent = yield* unsentKinds(record, confirm.flac_sha256 !== null).pipe(
      Effect.catchCause(() => Effect.succeed(["unreadable"])),
    );
    if (unsent.length) {
      add({ ...base, reason: "audio_not_on_hub", detail: unsent });
      continue;
    }
    add({ ...base, reason: "deletable" });
  }
  return result;
});

/// The mismatch field names of a reconfirm reply ({ ok: false, mismatches: [{ field }] }).
function mismatchFields(reply: unknown): string[] {
  if (typeof reply !== "object" || reply === null || !("mismatches" in reply)) return [];
  const list: unknown = reply.mismatches;
  if (!Array.isArray(list)) return [];
  return list.map((m: unknown) =>
    typeof m === "object" && m !== null && "field" in m ? String(m.field) : "",
  );
}
