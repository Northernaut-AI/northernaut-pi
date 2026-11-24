# Apache-2.0 licence and DCO sign-off for the public release

## Context

The repo is to be open source. Its LICENSE said "All rights reserved", so nobody outside the owners could use, copy or change the code. The owner asked for a public-ready licence and docs, and did not name a licence.

## Decision

- License the repo under the Apache License, Version 2.0, with a NOTICE file. Set `"license": "Apache-2.0"` in `package.json`.
- Ask contributors to sign off each commit (`git commit -s`, Developer Certificate of Origin). No CLA.

## Alternatives rejected

- MIT: shorter, but has no patent grant. Apache-2.0 gives users and contributors an explicit patent licence, which matters for a security tool that companies may run.
- GPL-3.0 or AGPL-3.0: would keep forks open, but many companies do not allow copyleft tools, and the hosted runner that uses this code would have to follow the same terms.
- A CLA: lets the owners relicense later, but it is a barrier for first-time contributors. The owners can still add one before the first outside contribution if they plan a closed version.

## Why

Apache-2.0 is permissive, has a patent grant, and fits every dependency licence (all MIT, Apache-2.0, BSD or 0BSD). DCO is the lightest way to record that a contributor has the right to submit a change.

## Consequences

- Anyone can use, change and sell the code, if they keep the licence and NOTICE and mark their changes.
- The owners cannot take the open-source licence back from code already published.
- The owner can choose another licence before the repo goes public: replace LICENSE and NOTICE, change `package.json`, and mark this file "Superseded by <new file>".
