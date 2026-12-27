---
"@kampus/tea": patch
---

`stepLoopMachine`'s update table no longer compiles inside tea unless every phase says what `deadline_passed` does, so a phase added later cannot leave a drive's deadline refused with `NoCellError`. What the machine decides, and its published types, are unchanged.
