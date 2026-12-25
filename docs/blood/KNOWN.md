# Known, and left

What this version does not do or cannot know, when that happens, and why it was left. What nobody can promise about
a write is in [DESIGN.md](DESIGN.md), "Exceptions, by name". What stays readable in a log is in the
[README](../../README.md), "What is hidden and what is not".

| What | When it happens | Why it was left |
|---|---|---|
| Two writes where one was meant | A project's `check` says "nothing started" about a write that was, or a request lands after the settle time | Only the step can know. The README says how to write it |
| The journal is lost | A GitHub runner dies before it has uploaded its artifact | Nothing outside the runner has it. The log lines remain, and a new `ship` asks `check` first |
| A wait for a call that has long ended, for the rest of its time limit and the settle time | A release is carried on elsewhere, after a restart, or after a kill on macOS | Nobody can see there whether the call has ended |
| `previous-write-not-cleared`: a person has to remove a file | v1.3.8 to v1.3.15 was killed together with its supervisor during a write | Only that version could clear it. v1.3.15 asks for the same |
| A new `ship` is refused until the old release is mended or superseded | A rollback has failed and the bad version is still live | Meant so. `next` names both ways on |
| `rolledBack` although the bad version is live | The rollback step says done and does nothing, and `read_live` answers with an empty list at that moment, for a service that the release brought in | One wrong answer cannot be told from a true one. v1.3.15 says the same |
| `rolledBack` although the bad version is live | The rollback step does nothing, and `read_live` names one service twice, the old version last | Only the last one is read, as in v1.3.15. No provider lists a service twice on purpose |
| A rollback takes away what somebody else deployed | They deployed the same commit during the release, and its `upload` found it there and wrote nothing | What `check` of the upload names counts as the release's own, as in v1.3.15 |
| The same, and stderr calls it a conclusion | They deployed the same commit, and an upload of the release gave no answer or was made more than once | Nobody can tell the two apart, and a bad version of our own left live is the worse mistake |
| A version of somebody else is lost | They deploy another commit between the last look and the upload. The rollback goes back to the version before theirs | The look comes right before the first write, as in v1.3.15. Two people should not deploy one service at once |
| `rolledBack` with a word on stderr that nobody can tell | A provider that gives every deployment the same name, or a release of settings only that is deployed anew to go back | `read_live` shows no difference |
| Base64 of a secret inside Base64, and other forms that the README lists, stay readable | A step prints a credential in such a form | The forms that logs usually show are covered, and there is no end to the others |
| A change in a script that a step calls is not noticed | Somebody edits it between the rehearsal and the write | Only the step files themselves are compared, as the README says |
| The forms the README calls unusual stay covered: Base64 broken across lines of 20 letters or more, a number written another way, a key file in another layout, three encodings one inside another | A step prints a credential in one of those forms | They are the contract, not a guess. v1.3.12 hides a number and a key file by what they mean; 4f8655b and 935f445 hide a value through the encodings its next reader undoes. `contract/spellings.jsonl` holds 288 of those spellings from Python, Node, jq, Perl and OpenSSL. `contract/mistakes.jsonl` plants each rule, so taking one out fails a known mistake. No incident names one of them, and none was dropped: the README promises each, and a project on 1.4.0 already relies on it. Plain text and JSON stay covered with them |
| The bridge for a launcher from before 1.4.0 stays | A project pins a number from before 1.4.0 | `bridge/bridge.mjs` is what that launcher downloads and runs. On 25 Dec 2026 Assisted Lives LMS still pins `v1.1.0` in both environments of `deploy.json` (`projects/assisted-lives/al-lm1`, decision D8, 20 Dec 2026). No other `deploy.json` under the estate's projects pins a number, and no workflow uses `estate-release@` before `v1`. The bridge goes in 2.0.0, with the rest named in AGENTS.md, once that pin has moved |
| A changed step is not tried before the write | Two step files are changed after the first write, and `resume` tries one of them. All are then taken as tried | One changed step is always tried. Nothing is written twice or lost by it |
| Each save copies the answers of its own release's writes once more | Every save | Only the record at hand is copied, never the history |
| A changed step can still run | It is changed in the few milliseconds between the keeper's last look at it and its start | The system offers no way to start exactly the bytes that were read |
| The memory for a route whose old releases hold very large answers is not measured | A journal with thousands of such releases | An old answer is read and not kept. 10,000 ordinary releases take 22 MB |
| macOS and Linux arm64 are not tried on each commit, nor is the action | A fault that only shows there | Only GitHub has those machines. The candidate run before each tag tries them |
