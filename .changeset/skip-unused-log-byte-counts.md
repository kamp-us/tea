---
"@kampus/tea": patch
---

`convertDoLog` skips temporary UTF-8 copies used only to count the size of
legacy recording frames and messages. It still checks that the parts of a
split cell add up to the recorded byte count.
