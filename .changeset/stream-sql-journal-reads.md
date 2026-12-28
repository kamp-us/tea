---
"@kampus/tea": patch
---

Read a Durable Object journal one record at a time from SQLite so that large reads can release earlier records’ raw parts as they go. The entries, the stream head and the stored format stay the same.
