---
"@strutvane/activity-log": patch
---

`node strut activity:prune` no longer answers "Unknown command", and the daily scheduled prune now runs. The CLI only finds package commands through `strutvane.commands` in package.json, which was missing. The package now ships that module; the command boots the app it runs in and shuts it down afterwards, and says how to switch the activity log on when it is off. A test compares the commands with every one the README, the code and the schedule name, so they can't drift apart again.
