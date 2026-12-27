---
"@kampus/tea": patch
---

Add a guide, "Import once with a saved answer", with a runnable program beside it in `docs/how-to/`, for an Effect handler that must not repeat an import after a lost acknowledgement. The handler reads answer part 1 before it imports. On a wake that finds no part 1, it imports only if State still waits for that delivery. No API or runtime change.
