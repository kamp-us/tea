---
"@kampus/tea": patch
---

Add a guide, "Import once with a numbered receipt", and a runnable example for an Effect handler that must not repeat an import after a lost acknowledgement. The handler reads `Cmd.answers(ctx).kept(1)` before it imports and saves a success as part 1. On a wake, where a checkpoint can have dropped that part, it also checks State. No API or runtime change.
