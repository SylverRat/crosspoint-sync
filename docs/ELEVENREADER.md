# ElevenReader integration (unofficial beta)

[Back to the README](../README.md#elevenreader-fork) · [API reference](API.md#elevenreader-beta)

## Linking and synchronization

Use the link form in Settings or send `{"credential":{"token":"<Firebase refresh token>"}}`
to `PUT /api/v1/connectors/elevenreader`. This unofficial integration uses your
ElevenReader web session. The token grants account access. Use HTTPS on a
trusted server, keep the token out of logs and unlink before switching accounts.

Choose **Sync now** to match existing books by title and author. For duplicate
uploads, pick the right read ID under **Connected services** on the book.
A reader can also supply `metadata.elevenreader_id`.

The server checks matched books hourly and when a reader requests progress.
The first sync keeps the furthest position. After both sides agree, a change
on one side (including a rewind or explicit zero) follows that side. The
last agreement is saved per match and is cleared on relink or rematch; a
changed text length requires a new agreement. If both sides moved, the
further position wins. A new reader opening at the cover or a known reader
replaying its previous place cannot reset the listening position. An active
reader or a known reader making a distinguishable backward move can rewind.
Avoid simultaneous playback and sync: ElevenReader has no reliable position
timestamp or atomic compare-and-set API. Identical replays without a client
timestamp cannot always be distinguished from actual navigation.

Progress is converted between the reader's percentage and ElevenReader's
character offset. Page boundaries may differ between the two apps.

## Optional EPUB alignment

To match words instead of estimating the page
from the listening percentage, run this once with the same EPUB on the server,
using its `DATABASE_PATH` and `TOKEN_ENC_KEY` environment settings.

```sh
node dist/elevenreader-map.js USERNAME BOOK.epub [DOCUMENT]
```

If several books are matched, the command lists their document IDs. It compares
the local EPUB with ElevenReader's processed text without uploading the file
or changing progress. The saved map contains only paths, offsets, document ID
and length. If the map cannot locate a position, sync falls back to the
percentage. Reimport it if you change editions.

The import prints matched word starts for the whole EPUB and ElevenReader text,
and for each EPUB spine item (one XHTML file, not necessarily one chapter).
Only unique, in-order matches count; chapter aliases are not counted twice.
The numbers describe alignment coverage, not a measured reading accuracy.
A low-coverage spine can occur even if the whole-book 60% minimum is met.
Inspect these reports before relying on a new map for an unfamiliar edition.
The import still rejects a map that fails the original whole-book threshold.
Reports contain counts, not book text or chapter titles; they are not saved
in the mapping or database.

For chapter openings with a direct paragraph heading, run
`node dist/elevenreader-map.js --chapter-code BOOK.epub` where the EPUB is stored.
Use the resulting `chapters:…` code instead of the filename on the server.
Keep it private. It contains short fingerprints of chapter openings and paragraph
numbers. Arabic numerals, uppercase Roman numerals up to 99 (larger with an explicit
chapter prefix), supported written English,
German and Hungarian numbers, and titles corroborated by EPUB NAV/NCX
entries at the opening are recognized. A full EPUB import can also recognize
a direct `h1`–`h6` heading followed by prose. Nested or ambiguous headings
and navigation entries pointing further into a file are not guessed.
The compact `chapters:` format remains unchanged and is limited to direct
paragraph headings. Its report counts matched openings, not words.
This import never replaces a full word map.

## Protocol references

Protocol references for this independent implementation are
[MIt9/mcp-elevenreader](https://github.com/MIt9/mcp-elevenreader/blob/38a5c5e074e4b6da6f3e852c6c45d572b6ea6c40/src/mcp_elevenreader/server.py)
(Firebase, collection paging, read details and completion) and
[gastonmorixe/elevenlabs-reader-cli](https://github.com/gastonmorixe/elevenlabs-reader-cli/blob/3f830fde90d3d108c4cb653edfe091c05b10a4e0/elevenlabs_tts_client.py)
(position PATCH with `marked_as_unread`). These private endpoints may change.

## Installation and updates

The default `elevenreader` branch contains the connector and optional EPUB
alignment. The update workflow merges upstream directly; no local mirror branch
or server-side updater is required.

For an existing Docker Compose installation, change only the service's image to
`ghcr.io/sylverrat/crosspoint-sync:elevenreader` (linux/amd64). Keep the existing
environment, data volume or bind mount, and especially the original
`TOKEN_ENC_KEY`. Before the first switch, stop the service and back up the
entire data directory (including any SQLite WAL files), Compose configuration
and encryption key securely. The portable account JSON export omits connector
credentials, matches and EPUB maps; it is not a full backup. Never use
`docker compose down -v`.

The workflow checks upstream hourly, skips testing and building when both
published tags already match the merged revision, and otherwise tests the
server and web app, builds and smoke-tests the image before publishing.
Conflicts or failed checks leave the last published image available. Check
[Actions](https://github.com/SylverRat/crosspoint-sync/actions/workflows/elevenreader.yml)
if an update fails; resolve conflicts manually and rerun after fixing them.
GitHub may suspend scheduled runs after prolonged repository inactivity.

For rollback, record the currently running image digest before updating.
Pin a known-good digest (or the corresponding `elevenreader-<commit SHA>` tag)
in Compose and recreate the service. If a newer version migrated the database,
stop the service and restore the matching pre-update data backup and key
before starting the older image. A rollback to a backup can lose subsequent
reading activity. Pause any automatic updater while rolling back.
