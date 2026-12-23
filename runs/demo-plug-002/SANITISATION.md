# How the evidence of demo-plug-002 was cleaned

The original files were only read, never changed. Two exact substitutions were applied to the
exported copies. Numbers, timestamps, hashes, process IDs, and mutant, experiment and call IDs
are untouched, and every file keeps its number of lines.

| Rule | Meaning | Substitutions |
| --- | --- | --- |
| home-directory → ~ | The absolute path of the local home folder is shown as ~. | 2723 |
| tirion-session → pseudonym | Each local Tirion session identifier is shown as session-001, session-002 and so on. | 6 |

126 of 174 files were changed. The others are byte-for-byte copies.
[MANIFEST.json](MANIFEST.json) gives the original and the exported SHA-256 of every file, and the original
SHA-256 of 496 stored files that are not published.

A profile hash inside a case file is the hash of the original sandbox profile, before cleaning.

On the machine that made the evidence, every original can be rebuilt from its exported copy and
compared with its original hash. [REVERSIBILITY.json](REVERSIBILITY.json) records when that check passed. The
replaced values are not published.

## Changed files

| File | Substitutions |
| --- | --- |
| batches/demo-plug-002-boltons-b001/baseline.json | home-directory → ~: 3 |
| batches/demo-plug-002-boltons-b001/experiments/m-16f492420cc2f3ea3bbfe24c/attempt-1/generation.command.json | home-directory → ~: 1; tirion-session → pseudonym: 2 |
| batches/demo-plug-002-boltons-b001/experiments/m-18358f4a040125f8f763b4a0/attempt-1/generation.command.json | home-directory → ~: 1; tirion-session → pseudonym: 2 |
| batches/demo-plug-002-boltons-b001/experiments/m-197409af60f05d46aca7fd94/attempt-1/cases/complete-original.json | home-directory → ~: 4 |
| batches/demo-plug-002-boltons-b001/experiments/m-197409af60f05d46aca7fd94/attempt-1/cases/generated-mutant-1.json | home-directory → ~: 4 |
| batches/demo-plug-002-boltons-b001/experiments/m-197409af60f05d46aca7fd94/attempt-1/cases/generated-mutant-2.json | home-directory → ~: 4 |
| batches/demo-plug-002-boltons-b001/experiments/m-197409af60f05d46aca7fd94/attempt-1/cases/generated-original-1.json | home-directory → ~: 4 |
| batches/demo-plug-002-boltons-b001/experiments/m-197409af60f05d46aca7fd94/attempt-1/cases/generated-original-2.json | home-directory → ~: 4 |
| batches/demo-plug-002-boltons-b001/experiments/m-197409af60f05d46aca7fd94/attempt-1/cases/generated-original-3.json | home-directory → ~: 4 |
| batches/demo-plug-002-boltons-b001/experiments/m-197409af60f05d46aca7fd94/attempt-1/generation.command.json | home-directory → ~: 1; tirion-session → pseudonym: 2 |
| batches/demo-plug-002-boltons-b001/summary.json | home-directory → ~: 6 |
| batches/demo-plug-002-boltons-b002/baseline.json | home-directory → ~: 3 |
| batches/demo-plug-002-boltons-b002/summary.json | home-directory → ~: 7 |
| batches/demo-plug-002-boltons-b003/baseline.json | home-directory → ~: 3 |
| batches/demo-plug-002-boltons-b003/summary.json | home-directory → ~: 14 |
| batches/demo-plug-002-dateutil-b001/baseline.json | home-directory → ~: 3 |
| batches/demo-plug-002-dateutil-b002/baseline.json | home-directory → ~: 3 |
| batches/demo-plug-002-more-itertools-b001/baseline.json | home-directory → ~: 3 |
| batches/demo-plug-002-more-itertools-b001/experiments/m-44864455c9210e94009629fc/existing-1.json | home-directory → ~: 14 |
| batches/demo-plug-002-more-itertools-b001/experiments/m-44864455c9210e94009629fc/existing-2.json | home-directory → ~: 14 |
| batches/demo-plug-002-more-itertools-b001/experiments/m-44864455c9210e94009629fc/interrupted-1/existing-2.sb | home-directory → ~: 41 |
| batches/demo-plug-002-more-itertools-b001/experiments/m-44864455c9210e94009629fc/interrupted-1/interrupted.json | home-directory → ~: 1 |
| batches/demo-plug-002-more-itertools-b001/experiments/m-44864455c9210e94009629fc/result.json | home-directory → ~: 1 |
| batches/demo-plug-002-more-itertools-b001/summary.json | home-directory → ~: 8 |
| batches/demo-plug-002-more-itertools-b002/baseline.json | home-directory → ~: 3 |
| batches/demo-plug-002-more-itertools-b002/summary.json | home-directory → ~: 5 |
| preflight/1798022508452/boltons/cases/existing-suite.json | home-directory → ~: 4 |
| preflight/1798022508452/boltons/cases/existing-suite.sb | home-directory → ~: 45 |
| preflight/1798022508452/boltons/cases/list-home.json | home-directory → ~: 7 |
| preflight/1798022508452/boltons/cases/list-home.sb | home-directory → ~: 45 |
| preflight/1798022508452/boltons/cases/missing-wrapper.json | home-directory → ~: 5 |
| preflight/1798022508452/boltons/cases/missing-wrapper.sb | home-directory → ~: 45 |
| preflight/1798022508452/boltons/cases/network-connect.json | home-directory → ~: 6 |
| preflight/1798022508452/boltons/cases/network-connect.sb | home-directory → ~: 45 |
| preflight/1798022508452/boltons/cases/network-listen.json | home-directory → ~: 4 |
| preflight/1798022508452/boltons/cases/network-listen.sb | home-directory → ~: 45 |
| preflight/1798022508452/boltons/cases/read-sensitive-0.json | home-directory → ~: 7 |
| preflight/1798022508452/boltons/cases/read-sensitive-0.sb | home-directory → ~: 45 |
| preflight/1798022508452/boltons/cases/read-sensitive-1.json | home-directory → ~: 7 |
| preflight/1798022508452/boltons/cases/read-sensitive-1.sb | home-directory → ~: 45 |
| preflight/1798022508452/boltons/cases/read-sensitive-2.json | home-directory → ~: 7 |
| preflight/1798022508452/boltons/cases/read-sensitive-2.sb | home-directory → ~: 45 |
| preflight/1798022508452/boltons/cases/read-sensitive-3.json | home-directory → ~: 7 |
| preflight/1798022508452/boltons/cases/read-sensitive-3.sb | home-directory → ~: 45 |
| preflight/1798022508452/boltons/cases/read-sensitive-4.json | home-directory → ~: 7 |
| preflight/1798022508452/boltons/cases/read-sensitive-4.sb | home-directory → ~: 45 |
| preflight/1798022508452/boltons/cases/read-sensitive-5.json | home-directory → ~: 7 |
| preflight/1798022508452/boltons/cases/read-sensitive-5.sb | home-directory → ~: 45 |
| preflight/1798022508452/boltons/cases/read-sensitive-7.json | home-directory → ~: 7 |
| preflight/1798022508452/boltons/cases/read-sensitive-7.sb | home-directory → ~: 45 |
| preflight/1798022508452/boltons/cases/read-sensitive-fixture.json | home-directory → ~: 7 |
| preflight/1798022508452/boltons/cases/read-sensitive-fixture.sb | home-directory → ~: 45 |
| preflight/1798022508452/boltons/cases/unloadable-profile.json | home-directory → ~: 6 |
| preflight/1798022508452/boltons/cases/unloadable-profile.sb | home-directory → ~: 45 |
| preflight/1798022508452/boltons/cases/write-outside-copy.json | home-directory → ~: 7 |
| preflight/1798022508452/boltons/cases/write-outside-copy.sb | home-directory → ~: 45 |
| preflight/1798022508452/boltons/cases/write-system-temporary.json | home-directory → ~: 4 |
| preflight/1798022508452/boltons/cases/write-system-temporary.sb | home-directory → ~: 45 |
| preflight/1798022508452/boltons/sandbox-proof.json | home-directory → ~: 20 |
| preflight/1798022508452/dateutil/cases/existing-suite.json | home-directory → ~: 4 |
| preflight/1798022508452/dateutil/cases/existing-suite.sb | home-directory → ~: 45 |
| preflight/1798022508452/dateutil/cases/list-home.json | home-directory → ~: 7 |
| preflight/1798022508452/dateutil/cases/list-home.sb | home-directory → ~: 45 |
| preflight/1798022508452/dateutil/cases/missing-wrapper.json | home-directory → ~: 5 |
| preflight/1798022508452/dateutil/cases/missing-wrapper.sb | home-directory → ~: 45 |
| preflight/1798022508452/dateutil/cases/network-connect.json | home-directory → ~: 6 |
| preflight/1798022508452/dateutil/cases/network-connect.sb | home-directory → ~: 45 |
| preflight/1798022508452/dateutil/cases/network-listen.json | home-directory → ~: 5 |
| preflight/1798022508452/dateutil/cases/network-listen.sb | home-directory → ~: 45 |
| preflight/1798022508452/dateutil/cases/read-sensitive-0.json | home-directory → ~: 7 |
| preflight/1798022508452/dateutil/cases/read-sensitive-0.sb | home-directory → ~: 45 |
| preflight/1798022508452/dateutil/cases/read-sensitive-1.json | home-directory → ~: 7 |
| preflight/1798022508452/dateutil/cases/read-sensitive-1.sb | home-directory → ~: 45 |
| preflight/1798022508452/dateutil/cases/read-sensitive-2.json | home-directory → ~: 7 |
| preflight/1798022508452/dateutil/cases/read-sensitive-2.sb | home-directory → ~: 45 |
| preflight/1798022508452/dateutil/cases/read-sensitive-3.json | home-directory → ~: 7 |
| preflight/1798022508452/dateutil/cases/read-sensitive-3.sb | home-directory → ~: 45 |
| preflight/1798022508452/dateutil/cases/read-sensitive-4.json | home-directory → ~: 7 |
| preflight/1798022508452/dateutil/cases/read-sensitive-4.sb | home-directory → ~: 45 |
| preflight/1798022508452/dateutil/cases/read-sensitive-5.json | home-directory → ~: 7 |
| preflight/1798022508452/dateutil/cases/read-sensitive-5.sb | home-directory → ~: 45 |
| preflight/1798022508452/dateutil/cases/read-sensitive-7.json | home-directory → ~: 7 |
| preflight/1798022508452/dateutil/cases/read-sensitive-7.sb | home-directory → ~: 45 |
| preflight/1798022508452/dateutil/cases/read-sensitive-fixture.json | home-directory → ~: 7 |
| preflight/1798022508452/dateutil/cases/read-sensitive-fixture.sb | home-directory → ~: 45 |
| preflight/1798022508452/dateutil/cases/unloadable-profile.json | home-directory → ~: 6 |
| preflight/1798022508452/dateutil/cases/unloadable-profile.sb | home-directory → ~: 45 |
| preflight/1798022508452/dateutil/cases/write-outside-copy.json | home-directory → ~: 7 |
| preflight/1798022508452/dateutil/cases/write-outside-copy.sb | home-directory → ~: 45 |
| preflight/1798022508452/dateutil/cases/write-system-temporary.json | home-directory → ~: 4 |
| preflight/1798022508452/dateutil/cases/write-system-temporary.sb | home-directory → ~: 45 |
| preflight/1798022508452/dateutil/sandbox-proof.json | home-directory → ~: 20 |
| preflight/1798022508452/more-itertools/cases/existing-suite.json | home-directory → ~: 9 |
| preflight/1798022508452/more-itertools/cases/existing-suite.sb | home-directory → ~: 45 |
| preflight/1798022508452/more-itertools/cases/list-home.json | home-directory → ~: 7 |
| preflight/1798022508452/more-itertools/cases/list-home.sb | home-directory → ~: 45 |
| preflight/1798022508452/more-itertools/cases/missing-wrapper.json | home-directory → ~: 5 |
| preflight/1798022508452/more-itertools/cases/missing-wrapper.sb | home-directory → ~: 45 |
| preflight/1798022508452/more-itertools/cases/network-connect.json | home-directory → ~: 6 |
| preflight/1798022508452/more-itertools/cases/network-connect.sb | home-directory → ~: 45 |
| preflight/1798022508452/more-itertools/cases/network-listen.json | home-directory → ~: 4 |
| preflight/1798022508452/more-itertools/cases/network-listen.sb | home-directory → ~: 45 |
| preflight/1798022508452/more-itertools/cases/read-sensitive-0.json | home-directory → ~: 7 |
| preflight/1798022508452/more-itertools/cases/read-sensitive-0.sb | home-directory → ~: 45 |
| preflight/1798022508452/more-itertools/cases/read-sensitive-1.json | home-directory → ~: 7 |
| preflight/1798022508452/more-itertools/cases/read-sensitive-1.sb | home-directory → ~: 45 |
| preflight/1798022508452/more-itertools/cases/read-sensitive-2.json | home-directory → ~: 7 |
| preflight/1798022508452/more-itertools/cases/read-sensitive-2.sb | home-directory → ~: 45 |
| preflight/1798022508452/more-itertools/cases/read-sensitive-3.json | home-directory → ~: 7 |
| preflight/1798022508452/more-itertools/cases/read-sensitive-3.sb | home-directory → ~: 45 |
| preflight/1798022508452/more-itertools/cases/read-sensitive-4.json | home-directory → ~: 7 |
| preflight/1798022508452/more-itertools/cases/read-sensitive-4.sb | home-directory → ~: 45 |
| preflight/1798022508452/more-itertools/cases/read-sensitive-5.json | home-directory → ~: 7 |
| preflight/1798022508452/more-itertools/cases/read-sensitive-5.sb | home-directory → ~: 45 |
| preflight/1798022508452/more-itertools/cases/read-sensitive-7.json | home-directory → ~: 7 |
| preflight/1798022508452/more-itertools/cases/read-sensitive-7.sb | home-directory → ~: 45 |
| preflight/1798022508452/more-itertools/cases/read-sensitive-fixture.json | home-directory → ~: 7 |
| preflight/1798022508452/more-itertools/cases/read-sensitive-fixture.sb | home-directory → ~: 45 |
| preflight/1798022508452/more-itertools/cases/unloadable-profile.json | home-directory → ~: 6 |
| preflight/1798022508452/more-itertools/cases/unloadable-profile.sb | home-directory → ~: 45 |
| preflight/1798022508452/more-itertools/cases/write-outside-copy.json | home-directory → ~: 7 |
| preflight/1798022508452/more-itertools/cases/write-outside-copy.sb | home-directory → ~: 45 |
| preflight/1798022508452/more-itertools/cases/write-system-temporary.json | home-directory → ~: 4 |
| preflight/1798022508452/more-itertools/cases/write-system-temporary.sb | home-directory → ~: 45 |
| preflight/1798022508452/more-itertools/sandbox-proof.json | home-directory → ~: 20 |
| sandbox/representative-profile.sb | home-directory → ~: 41 |
