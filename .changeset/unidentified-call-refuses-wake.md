---
"@kampus/tea": patch
---

An agent run whose log owes a model call with no call id, as 0.40.1 wrote them, now refuses to wake with a `StoreRefusedError` instead of asking the model again. Without the id nothing says whether the run still waits on that call. The wake asked the model anyway, dropped the answer for the id it lacked and confirmed the call, so an active run was left `running` with nothing owed. The refusal comes before anything is replayed or written: the log keeps every byte, the call stays owed, and `logLedger` and `logUpdates` still read it. The error names the delivery and says how to reconcile it: keep the log, read the owed call, check with the model provider whether it was answered, and carry the work on in a new run. The refusal holds when an app has two installs of tea and runs an agent built by one on the engine of the other.
