---
"@kampus/tea": patch
---

Add a guide, "Import once with a saved answer", for an Effect handler that must not repeat an import after a lost acknowledgement. The package now ships its runnable program, `examples/import-once-with-a-saved-answer.ts`. The handler saves the notes as answer part 1, and its cell declares `hold`, so a wake never imports again. The host closes a delivery that State already answers, and reports one it still waits for. The guide also shows how to refuse an import id that `z.record` drops from State, and how to audit an older log that may have used it. No API or runtime change.
