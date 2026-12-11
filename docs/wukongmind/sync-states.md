# Damaged and half-saved state

iCloud sync reads a record that is in its baseline and not in the app as
deleted. These rules keep a damaged or half-saved state from looking like that.

## Launch

| `state.json` | Sync |
|---|---|
| Loads | As usual. |
| Cannot be read for now, or cannot be decoded and no copy could be written (the store refuses saves) | Does not start, sends and receives nothing, leaves its files as they are. No orphan tab files are pruned. When the file reads again, sync starts with its old baseline. |
| Cannot be decoded, a `state.unreadable-*` copy is kept | Forgets the baseline and joins as a new device: the server's copy wins, settings included. No orphan tab files are pruned while a copy exists. |

## Records

Writes happen in this order; a kill or a failed write between two steps is safe.

| Record | Order | After a kill or failed write |
|---|---|---|
| Live (in `state.json`) | | Always wins over a pruned mark, which is dropped. |
| Evicted (retention, caps) | archive file, key in `cloudsync-pruned.json`, `state.json` without it, baseline with its pruned mark, key cleared | Before `state.json`: still live. After it: the key keeps it from becoming a delete. A key that cannot be written keeps the record in the app. |
| Deleted by the user | key in `cloudsync-deletions.json`, `state.json`, tombstone | The delete keeps its time. |
| Just received | `state.json`, then the baseline | Before the baseline: received again. |

A large eviction runs in batches of 25 (`AppModel.evictionBatch`): each batch
takes these steps for its own items before the app does anything else, and
`state.json` is saved after it.

Deleting an archived item or clearing history logs a deletion key too, and a
delete from another device removes the archive file.

A record in the baseline and not in the app is, in this order: deleted if it
has a deletion key, evicted if it has a pruned key or mark, otherwise deleted.
