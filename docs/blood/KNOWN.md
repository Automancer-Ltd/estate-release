# Known, and left

What this version does not do or cannot know, when that happens, and why it was left. What nobody can promise about
a write is in [DESIGN.md](DESIGN.md), "Exceptions, by name". What stays readable in a log is in the
[README](../../README.md), "What is hidden and what is not".

| What | When it happens | Why it was left |
|---|---|---|
| Two writes where one was meant | A project's `check` says "nothing started" about a write that was, or a request lands after the settle time | Only the step can know. The README says how to write it |
| The journal is lost | A GitHub runner dies before it has uploaded its artifact | Nothing outside the runner has it. The log lines remain, and a new `ship` asks `check` first |
| A wait for a call that has long ended, for the rest of its time limit and the settle time | A release is carried on elsewhere, after a restart, or after a kill on macOS | Nobody can see there whether the call has ended |
| `previous-write-not-cleared`: a person has to remove a file | v1.3.8 to v1.3.14 was killed together with its supervisor during a write | Only that version could clear it. v1.3.14 asks for the same |
| A new `ship` is refused until the old release is mended or superseded | A rollback has failed and the bad version is still live | Meant so. `next` names both ways on |
| `rolledBack` with a word on stderr that nobody can tell | A provider that gives every deployment the same name, or a release of settings only that is deployed anew to go back | `read_live` shows no difference |
| Base64 of a secret inside Base64, and other forms that the README lists, stay readable | A step prints a credential in such a form | The forms that logs usually show are covered, and there is no end to the others |
| A change in a script that a step calls is not noticed | Somebody edits it between the rehearsal and the write | Only the step files themselves are compared, as the README says |
| A changed step can still run | It is changed in the few milliseconds between the keeper's last look at it and its start | The system offers no way to start exactly the bytes that were read |
| The memory for a route whose old releases hold very large answers is not measured | A journal with thousands of such releases | An old answer is read and not kept. 10,000 ordinary releases take 22 MB |
| macOS and Linux arm64 are not tried on each commit, nor is the action | A fault that only shows there | Only GitHub has those machines. The candidate run before each tag tries them |
