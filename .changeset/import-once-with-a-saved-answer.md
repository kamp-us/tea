---
"@kampus/tea": patch
---

Add a guide, "Import once with a saved answer", for an Effect handler that must not repeat an import after a lost acknowledgement. The package now ships its runnable program, `examples/import-once-with-a-saved-answer.ts`. The handler reads answer part 1 before it imports. On a wake that finds no part 1, it imports only if State still waits for that delivery. The guide also shows how to refuse an import id that `z.record` drops from State, and how to audit an older log that may have used it. No API or runtime change.
