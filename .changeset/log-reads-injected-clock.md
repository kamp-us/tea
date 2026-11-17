---
"@demlik/tea": patch
---

Use the run's `clock` option to stamp durable log records too, so runs with an injected clock and caller-provided message IDs produce deterministic logs.
