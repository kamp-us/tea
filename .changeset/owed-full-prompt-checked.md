---
"@kampus/tea": patch
---

An agent run written by 0.41 or 0.42 no longer asks the model again for a call it stopped waiting on. Those versions logged each owed model call with its whole prompt, and a wake handed such a call to the model as written, even when the run had been cancelled while the call was in flight: the model was asked once more and its answer dropped. A wake now checks a logged full prompt's call id against the call the run is waiting on, as it already did for a prompt kept in the shorter form since 0.43. A call still waited on is made once, with exactly the prompt the log holds. Any other is confirmed without asking the model. The same now holds for a compaction summary (`compact_run`), which every version logs whole: a run cancelled while its summary was being written asked for it again on a wake.
