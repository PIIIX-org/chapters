# Premise benchmark

[← Back to Main Repository](../README.md)

Elara exists so agents find information faster, more accurately and with
fewer tokens. This benchmark measures exactly that, on every change that can
move it: **how many tokens and tool calls a scripted agent needs to reach
the evidence for a question**, using Elara's MCP tools, compared with the
same agent using ripgrep and ranged reads on a checkout of the same commit.
It is the release gate for retrieval and token changes (#570, #572).

**These are the only benchmark numbers that may be published for Elara.**
A number is publishable when a run of `benchmarks/run.ts` in the `bench`
job of `.github/workflows/elara-lab.yml` produced it, its run is linked, and
it is recorded in [`baseline.json`](baseline.json) (or shown as a delta by
the gate). Numbers of real AI agents doing tasks come only from the
scheduled [agent trial](#agent-trial) (#571). Nothing measured against
production, by an unmerged runner, or by hand. The TP-01 to TP-15 results
that used to be listed here, the reports
under [`docs/benchmarks/`](../docs/benchmarks/README.md) and the artifacts
in `runs/` are **retracted**: their runners were never merged, they ran
against production, and some results are impossible (TP-01 reported
NDCG@10 = 1.37; NDCG cannot exceed 1). Do not cite them. Evidence: Elara
vault note `audit/2026-10-14-ai-performance-study`.

## Method

| part | file |
|---|---|
| questions, pinned repositories, gold evidence, grep keywords | [`questions/*.json`](questions/) |
| metrics (hit@k, MRR, NDCG@10, line precision/recall, tokens) | [`lib/metrics.ts`](lib/metrics.ts) |
| the two scripted agents and their caps | [`lib/policies.ts`](lib/policies.ts) |
| ripgrep and ranged reads | [`lib/ripgrep.ts`](lib/ripgrep.ts) |
| production guard | [`lib/guard.ts`](lib/guard.ts) |
| runner (lab instance, checkouts, indexing, both policies) | [`run.ts`](run.ts) |
| gate, baseline writer, run comparison | [`../.github/scripts/bench-gate.mjs`](../.github/scripts/bench-gate.mjs) |

**Instance.** The `bench` job builds Elara from the commit under test with
the lab's compose files and bootstraps it (`docs/agents/lab.md`). The runner
refuses any base URL that is not `http://localhost|127.0.0.1|[::1]:<port>`,
so it cannot be pointed at production.

**Corpora.** Every suite pins a public repository to a full commit SHA. The
runner fetches exactly that commit, deletes `.git`, copies the tree into the
app container and connects it as a `local_path` repository (a git URL
connection follows the upstream head and re-polls every 5 minutes, so it
cannot be pinned). It waits until every file is embedded before the first
question, so indexing never competes with the measured calls. The grep
agent searches the same tree on the runner.

| suite | repository @ commit | questions | from |
|---|---|---|---|
| `chapters` | PIIIX-org/chapters @ `345f1db` | 29: 14 where-is, 15 exact identifier | study round 1 (A1-A14, S1-S15) |
| `diagram-design` | cathrynlavery/diagram-design @ `11b08ea` | 20: where, how, name, why, install | study round 2, `/elara-map` |
| `vectorcraft` | storytold/vectorcraft @ `a067177` | 20: where, how, identifier, architecture, build | study round 2 |
| `context-mode` | mksglu/context-mode @ `dbec980` | 20: where, flow, identifier, architecture, config | study round 2 |
| `rea` | PIIIX-org/rea-snapshot @ `c527772` (tree of upstream morluto/rea `ca7450b`) | 20: where, flow, identifier, architecture, config | study round 2 |
| `holdout` | prometheus/node_exporter @ `3af7d9f` | 20: where, how, identifier, architecture, config | written for #1059; held out, see below |

The round-1 note questions (N1-N10) are not included: their corpus is the
production Chapters and ELara vaults, which must not be queried by a
benchmark or copied into this public repository. `rea-snapshot` must stay
public and unchanged while the `rea` suite uses it (fix-list item 191).

**Questions.** Each question has: the text (the Elara agent's search
query), `relevant` files (graded 1; the ranking metrics use these),
`gold` evidence as `path:line` / `path:start-end` (verified at the pinned
commit; the runner fails if a range is past the end of its file), and
`keywords` for the grep agent: ripgrep regexes taken from the question's own
words or identifiers (or a word form of them: `fused` → `fus(e|ed|es|ion)`),
never from the answer. Evidence that names a whole file without lines counts
as relevant but not as gold.

**The two agents.** No language model is involved; each agent is a fixed
procedure, so a run is deterministic up to the index Elara builds.

| | Elara agent | grep agent |
|---|---|---|
| ranking calls | MCP `search {query: question, repositoryId, limit: 10}` (default budget), following `truncated.cursor` within the same episode caps until the ranking ends or the gold is already shown; the agent reads `results` in server order (score, then path, then id, #441), a hit down the budget's ladder as its path | `rg --count -i -e <keywords>` over the checkout, files sorted by matching lines (ties by path), first 50 shown |
| where in the files | (the `search` response itself) | one `rg -n -i -m 5 -e <keywords> -- <top 10 files>`: the first 5 matching lines of each, each line cut at 200 characters |
| reads, best hit first | the first hit, when it returns a location (`startLine`/`endLine`, or a `path#La-Lb` location string), is read as that span: MCP `read_file` `targets: [{lines}]` (#416) over the same window the grep agent reads, 10 lines before and 30 after (#1058), following `next` for what a page left, and skipped when those lines are already in context; when the gold is not in the span, and for a hit without a location, the file is read page by page from line 1 (the default 4,000-token budget, #420), following `truncated.cursor` until the gold is seen or the file ends | up to 2 ranged reads per file of 41 lines (10 before, 30 after a match the earlier read did not show) |
| lines put in context | the lines of the pages read (a line split across pages counts on the page where it ends); for `search` symbol hits, the snippet's lines (file hits carry a keyword headline without line numbers, so they show none) | the `rg -n` lines and the ranged reads |

Note that the grep ranking lists up to 50 files and Elara's at most 10
hits; hit@k, MRR and NDCG are cut at 10, so this does not favour either.

Both stop as soon as every gold range has been in their context (an oracle
stop, identical for both, so the benchmark measures retrieval and not answer
judgment), or at a cap: 15 calls, no new call after 40,000 tokens, at most
10 files of the ranking, and every response cut at 100,000 characters
(25,000 tokens, what an agent harness shows of one tool result). Tokens are
characters / 4 of what the agent was shown (no tokenizer is installed in the
runner; the same estimate applies to both agents). An MCP answer is every
text block of its `content`, joined by a newline (the lab client's `text`):
a tool that sends a text after its JSON block (read_note's body, #445) is
counted whole.

**Metrics** (per suite, means over questions):

| metric | meaning |
|---|---|
| `hit1`, `hit5`, `hit10` | a relevant file is among the first 1/5/10 distinct files of the ranking call |
| `exact1`, `exact5` | the first / one of the first 5 returned **locations** (a result's `path` and its `startLine`-`endLine`, or a `path#La-Lb` location) overlaps a gold range of the question: the answer names the evidence itself, with no read (#1058). A result without lines (a file or note hit today) never counts. The first-hit `hit1` is about files, `exact1` about lines |
| `mrr` | 1 / rank of the first relevant file (0 when none) |
| `ndcg10` | DCG@10 of the distinct ranked files over the ideal DCG@10 of the judged relevances (gain / log2(rank + 1)); a file counts once; always in [0, 1] |
| `goldReached`, `goldReachedRate` | questions where the first gold range was fully seen, and that over the suite's questions |
| `routed`, `exact1Routed` | fraction taking an actual nonconceptual route (`identifier`, `path`, `structural`), and `exact1` there; `no_match`/ambiguity remain zeroes, not successes |
| `identifier*`, `path*`, `structural*`, `conceptual*` | fixed numeric fields per actual route: `Questions`, `Exact1`, `Hit1`; `Fallbacks` counts misses by `attempted_route`. `Attempts` includes those misses; `Exact1Attempts` gives failed lookups zero credit. Conceptual fallback preserves actual channels in `underlying_retrieval_mode` |
| `identifierCohortQuestions`, `identifierCohortExact1` | #1060 acceptance denominator: **all** questions independently labelled `category: identifier`, regardless of actual route, fallback, miss or ambiguity (an abstention is zero). A suite with no such labels has count 0 and cannot establish the ≥0.95 criterion; never substitute the successful-route subset |
| `abstained` | the fraction of questions where `search` answered `no_match` or `ambiguous` instead of a first hit: not a pass, not a wrong answer either (reported, not gated) |
| `tokensToGold`, `tokensToGoldMedian` | tokens received until the first gold range was fully seen; a miss counts as 65,000 (the most an episode can spend: budget + one capped response) |
| `tokensToGoldReached` | the same, mean over the questions this agent reached (misses left out) |
| paired (job summary, `paired` in results) | mean tokens-to-gold of both agents on the questions **both** reached: the like-for-like cost |
| `callsToGold` | calls until then; a miss counts as 15 |
| `linePrecision`, `lineRecall` | gold lines seen / lines seen, gold lines seen / gold lines, at the end of the episode |
| `tokens`, `calls` | spent per question (whole episode) |
| `msMedian` | median wall time of an episode: MCP round trips for Elara, ripgrep and file reads for grep (not comparable across machines; reported, never gated) |

Unit tests: `node --test 'benchmarks/lib/*.test.ts'` (CI `checks` job),
including the NDCG properties (in [0, 1] over 2,000 random graded rankings,
perfect ranking = 1, a document returned several times counts once, the
ideal comes from all the judgments: the TP-01 runner hardcoded an ideal DCG
for one exact match while it credited relevance to every file in the same
folder, which is how it reported 1.37) and the production guard.

## Gate

Every bench run is **three instances** (three `bench` jobs, three lab
instances of the same build); `bench-gate` takes the per-metric median of
the three and compares it with [`baseline.json`](baseline.json)
(`.github/scripts/bench-gate.mjs`), and prints the delta table in the job
summary: per suite the paired Elara ÷ grep token ratio and the questions that are not exact (id, outcome, tokens, first returned location). Gated: the Elara agent's `hit5`, `exact1`, `goldReachedRate`, `tokensToGold` and `goldReached`, per suite.

- **Regression** (red): `hit5`, `exact1` or `goldReachedRate` drops by more than
  1 question of the suite, or `tokensToGold` rises by more than 10 %. On a pull request the reference
  is the **base commit's** baseline, judged by the base commit's copy of the
  gate.
- **Suite changed** (red on a PR): the suite's `fingerprint` covers the
  questions, keywords, policy configuration **and the harness source**
  (`benchmarks/run.ts`, `benchmarks/lib/*.ts`). When it differs from the base
  baseline's, the base cannot judge the run, so the gate fails unless the PR
  carries the label `bench-suite-change` and a line
  `Bench-suite-change: <why>` in its body. The summary then shows the base
  baseline, the PR's baseline and the run side by side for the reviewer.
- **Baseline lowered** (red on a PR): the PR's `baseline.json` records a
  worse `hit5` or `tokensToGold` than the base's. Needs the label
  `bench-baseline-lowered` and a line `Bench-baseline-lowered: <why>`. So
  the bar only goes down by an owner decision, never one tolerance per PR.
  The same holds for a promotion to `prod`, whose base is `prod`'s baseline.
- **Stale baseline** (red): the run differs from the PR's `baseline.json`
  by more than the tolerance in either direction (an improvement must be
  recorded in the same PR), or its fingerprint or index outcome differs.
- **Golds lost** (red on every path, #1138): `goldReached` drops by any
  amount, or a previously reached question becomes a miss or disappears,
  even when the suite's aggregate improves. The gate checks actual combined
  results against the base (the committed baseline without a PR base), and
  **every changed baseline entry** against the base, including suites not
  selected in this run. Fingerprint/harness changes and `GOLDS=false` do not
  reset this evidence. Missing evidence or a count drop whose lost IDs cannot
  be identified fails closed.
  An owner exception uses `bench-baseline-lowered` plus a
  `Bench-baseline-lowered: <reason>` naming **every exact qualified ID**,
  for example `` `rea/Q18`, `vectorcraft/Q07`, `vectorcraft/Q08` ``.
  Generic suite reasons, bare IDs and partial lists do not approve a loss.
  Other metric guards still apply, and held-out ranking losses have no waiver.
  `--require-golds` additionally requires every base suite to appear in the run.
- **Missing instance** (red, at once): a `bench-results-<n>` artifact has
  no `results.json` (that instance failed, timed out or was cancelled). The
  gate stops before evaluating anything and names the artifact; the
  `bench` matrix is fail-fast, so one lost instance cancels the others
  instead of the gate waiting for them.

The job summary opens with one row per suite (tokens-to-gold, golds,
hit@5, MRR, reference -> run, verdict), then the full delta table of each
suite.

A reference recorded before a metric existed (`exact1`, `goldReachedRate`,
#1058) does not judge it; the PR that first runs it records it, and from then on
it is gated.

The [#1138 audit](https://github.com/PIIIX-org/chapters/issues/1138) found
[18430794](https://github.com/PIIIX-org/chapters/commit/18430794fde6837324924e4d075aaefd9bd31b09)
recorded lost golds on rea/Q18 and vectorcraft/Q07/Q08, and
[d409c47f](https://github.com/PIIIX-org/chapters/commit/d409c47f78b3b6f8eac855f4d44a12266d0a2307)
lost context-mode/W3 despite a net gold gain. The historical cost approval
did not name those losses. The owner's later Before/Now recheck must inspect
those questions and retain all three instances and raw traces; this gate
fix does not run or replace that measurement.

### The held-out suite and ranking changes (#1059)

`holdout` (`questions/holdout.json`: 20 questions on a pinned Go service,
prometheus/node_exporter) is a sixth suite whose questions are **never used to
tune a ranking constant**. Because a PR records its own baseline, nothing else
would notice a change that memorises the other five. So:

- A PR that touches `server/src/search/**`, `server/src/mcp/{response,read-targets,session-reads}.ts`, the extraction path or
  `benchmarks/lib/policies.ts` cannot write or lower the `holdout` entry of
  `baseline.json` (the gate fails if the entry differs from the base's), and a
  regression on `holdout` is red with **no label escape**
  (`bench-suite-change` and `bench-baseline-lowered` are not read for it). A
  harness change moves every suite's `fingerprint`; `holdout` is then judged
  against the base's entry as long as its `suiteFingerprint` (the questions and
  the repository, without the harness) is unchanged.
- An improvement on `holdout` is recorded by a separate `bench:` PR that touches
  none of those paths and only updates the baseline, so the improvement is
  attributed, not absorbed.
- **A PR that changes a ranking constant or a fusion rule shows the all-suite
  pair** against its base in its Evidence section: all six suites, same base,
  median of 3 instances, `exact1`, `goldReachedRate` and the paired tokens per
  suite, and it must not lose a gold on any suite. Evidence from one suite is
  not enough for a ranking change.
- **Rotation.** When `holdout` has been in use for three months it joins the
  tuned set and a new held-out corpus is added, so the held-out set stays unseen.
  `holdout` was added in November 2026; the next rotation is due in February 2027.

For [#1127](https://github.com/PIIIX-org/chapters/issues/1127), the held-out
reference comes from the existing unchanged-dev
[run 42629452299](https://github.com/PIIIX-org/chapters/actions/runs/42629452299)
at `12f4db3b4cfecf761930a229b6362ea41d63b612`, median of three instances.
The paired [head run 42631905536](https://github.com/PIIIX-org/chapters/actions/runs/42631905536)
has the same held-out accuracy: 20/20 golds, exact@1 0.35, hit@5 0.95.
Both used harness `e64a4937640aabc8`, holdout fingerprint
`403184d375ae50bf` and question/repository fingerprint `f170a3448a6cf5a4`;
the refresh changes no harness or questions. The recorded commit and run
remain those measured, not the baseline-update PR's head. The holdout mean
tokens-to-gold changes from 4,136 to the measured 4,170; exact@1 rises from
0.30 to 0.35 and golds stay at 20. The separate baseline refresh preserves
the other five references and does not rerun either completed benchmark.

### Phase-3 exit criteria

The product goal is an exact answer, at least 99 % of the time, for fewer
tokens than grep (#1058). Phase 3 is done when, on every suite:

- `goldReachedRate` is at least 0.99;
- `exact1` is not lower than the suite's previous baseline;
- the paired Elara ÷ grep tokens-to-gold ratio is at most 1.

Where the suites stand is the table under [Current numbers](#current-numbers)
and, per run, the gate summary.

Labels and the PR body are read when the gate runs: after adding an
override, re-run the `bench-gate` job. The gate and its tolerances come
from the base commit, but the workflow file comes from the PR, so a PR
could still edit the job itself. `bench-gate` is a required check (#574),
so the job cannot simply be dropped, but an edited job can still pass:
reviewers read every change to `benchmarks/`, the gate and the workflow.
There are no code owners: with one account, a code-owner review could
never be given.

Thresholds: hit@5 one question = the measured noise of one instance (none
since #462/#623, see [Noise](#noise)) plus one question of margin;
tokens-to-gold 10 % against at most 5.6 % measured (0.9 % before #623, none
after).

| tier | when | suites |
|---|---|---|
| all | PRs to `dev` that touch `server/src/search/`, `server/src/mcp/{response,read-targets,session-reads}.ts` (the budget ladder and the reads: they change the tokens every suite measures), the extraction path (`server/src/repositories/{extraction,code-blocks,code-edge,outline,import-resolution,language}*`, `server/src/text/{blocks,lines,targets}.ts`, `server/src/notes/note-blocks.ts`, `server/src/config.ts`) or the benchmark's premise inputs (`benchmarks/run.ts`, `lib/`, `questions/`, `baseline.json`): the gate also requires every suite's golds; nightly on `dev`, every PR to `prod` (promotion), by hand | all six |
| chapters | PRs to `dev` that touch the rest of `server/src/repositories/`, `server/src/db/`, `server/src/{index,app}.ts`, `server/drizzle/`, `server/package.json`, `pnpm-lock.yaml`, `Dockerfile`, `docker-compose.yml`, the lab plumbing it uses, the workflow, the plan or the gate | `chapters` |

The path rules are `.github/scripts/lab-plan.mjs` (unit tests next to it).
Budgets: `bench` jobs have 45 min for `chapters` (4 to 10 measured) and
240 for `all` (80 to 175 measured; embedding throughput differs between
runners), `bench-gate` 15.

`bench-gate` is a required status check on `dev` and `prod` (#574); it is
skipped, which passes, when no suite applies.

## Run it

```sh
gh workflow run elara-lab.yml -R PIIIX-org/chapters --ref <branch> -f tier=none -f bench=chapters   # or bench=all
gh run download <run-id> -R PIIIX-org/chapters -p 'bench-results-*' -D runs
```

`tier=none` skips the lab tests; each bench job builds its own instance.
Locally (Linux, Docker, bun, ripgrep): bring the lab up as in
`docs/agents/lab.md` (`docker compose -f docker-compose.yml -f
lab/docker-compose.lab.yml up -d --build`, `bun lab/bootstrap.ts`), then
`BENCH_SUITES=chapters bun benchmarks/run.ts`.

Record a run as the baseline (only from a CI run of the PR's head, all
three instances, linked in the PR):

```sh
node .github/scripts/bench-gate.mjs --write-baseline runs/bench-results-1/results.json,runs/bench-results-2/results.json,runs/bench-results-3/results.json
node .github/scripts/bench-gate.mjs --compare run-a/results.json run-b/results.json   # noise between two instances
```

`--write-baseline` records the per-metric median of the instances (a miss
counts as worst), replaces the entries of the suites in that run and keeps
the others.

### Structural non-holdout cohort (#675)

The byte-identical [`fixtures/675-nonholdout-v3.json`](fixtures/675-nonholdout-v3.json)
is author-exposed development data, not a held-out suite or a replacement for
the premise benchmark. Its original `PROPOSED` status bytes remain unchanged;
the [independent freeze](https://github.com/PIIIX-org/chapters/issues/675#issuecomment-7365018866)
binds its full SHA256. No production notes, existing holdout questions, ranking
constants, budgets or baseline entries are changed.

The opt-in mode uses the same `benchmarks/run.ts` entry point, but does not load
the other question suites. It requires the existing official isolated
GitHub-hosted lab, actually merged separate app/collector PRs, matching
checkout/event/app commits, and an explicit hash-bound approval receipt.
The official dispatch is off when `obligations_approval` is empty; a nonempty
unchanged owner JSON selects three named serial jobs and file-only aggregation.
That one-run topology is an implementation choice, not a new frozen-cohort rule.
Cold source preflight verifies merged ancestors and fingerprints before dependency
installation or app setup. Actual installed YAML must produce the same fingerprint.
Public job metadata then proves successful serial predecessors and a fresh app
container started within the current job before acquisition.
The collector CLI never installs, starts or restarts the app service; the official
launcher reuses the existing isolated lab action only after source preflight.
Its owned fixture notes use the store's existing import semantics on their first
creation, preserving the frozen canonical bytes and revision without a public
import flag or later rewrite. File/directory projections, blocks and related jobs
must be current and error-free before pre-arm. The helper program and its app
entry sources are fingerprint-bound; the actual approved app commit binds their
remaining dependencies.

| variable | meaning |
|---|---|
| `BENCH_OBLIGATIONS_MANIFEST` | `benchmarks/fixtures/675-nonholdout-v3.json` |
| `BENCH_OBLIGATIONS_APPROVAL` | Byte-preserved owner JSON: `manifestSha256`, `collectorFingerprint`, `sourceCommit`, actual `appPR`/`appMerge` and `collectorPR`/`collectorMerge`, and the approval `approvalURL` permalink |
| `BENCH_OBLIGATIONS_PLAN` | Separate runtime provenance JSON: `{runId, runAttempt, jobNames: [first, second, third]}` from actual workflow metadata; not owner authority |
| `BENCH_OBLIGATIONS_PREFLIGHT` | `1` runs the same source/approval gate without installed dependencies, app, lab environment or instance; valid for the aggregate job too |
| `BENCH_OBLIGATIONS_INSTANCE` | One fresh serial job, `1`, `2` or `3`; arm orders are compound/control, control/compound, compound/control |
| `BENCH_OBLIGATIONS_RESULTS` | File-only aggregation: comma-separated retained results from all three jobs, each with adjacent pre-arm and successful cleanup receipts |

Each job creates one isolated owner/repository/two-note vault and two fresh
reader-account connections. Static annotations and source bytes must match the
actual extraction before a hash-bound pre-arm receipt is written. Only clipped
joined text informs requests or evidence; opaque cursors drain in order.
Every owned reader revocation is attempted even if an earlier attempt fails;
the host checkout is removed. Completed/partial results and primary/cleanup
failures remain on disk. Failed cleanup cannot pass aggregation. Controlled
public fixture data remains available until normal lab teardown.

Results retain the old first/all-gold line metrics separately from full
source-qualified obligations. Official response estimate `R` remains unchanged.
Supplementary `C = R + ceil(Qchars/4) + ceil(Schars/4) + sum(ceil(Ajchars/4))`
charges actual canonical question/scope, returned tool definitions/instructions,
and each request once; it is not the stop budget or a provider-token count.

Artifacts are under `bench-results/675-<source>-<collector>/instance-N*.json`.
Aggregation reconstructs the private obligations from immutable source bytes
and validated setup IDs, derives Q/S from the frozen public case and actual
bootstrap metadata, then replays every charged visible observation through
the fixed procedure. It rejects asserted facts/completion without trace
evidence, reused app containers/jobs, changed source/Q/S, missing cases,
failed cleanup and inconsistent ledgers. All nine episodes per arm must be fully correct before
strictly lower aggregate calls, `R` and `C` can pass; per-case ties/increases stay
visible. These are protocol-development results, not publishable baseline,
native/provider/hardware claims or whole #675/#1122/Phase-3 acceptance.
The real harness fingerprint still changes; historical baselines are not
relabelled or silently treated as comparable.

## How to read a run

`bench-results/results.json` holds, per suite: the fingerprint, the index
outcome (files, symbols, seconds), both agents' aggregates, and per question
both agents' rank, tokens and calls to gold, line precision/recall, the top
10 files and the trace of every call (tool, argument, tokens, truncated,
ms). `gate.md` (also the job summary) is the delta table plus the questions
whose Elara rank or tokens-to-gold changed. The Elara column is the product;
the grep column is what an agent gets without Elara. A lower `tokensToGold`
than grep is the premise; the baseline below says where Elara stands.

## Current numbers

Elara at `dev` 751982d, run
[38856349787](https://github.com/PIIIX-org/chapters/actions/runs/38856349787)
(harness 9f658fa), per-metric median of its three instances, recorded in
[`baseline.json`](baseline.json). Means per question; tokens are
characters / 4; a miss costs 65,000 tokens and 15 calls.

| suite | hit@5 Elara / grep | NDCG@10 Elara / grep | gold reached Elara / grep | tokens-to-gold mean Elara / grep | tokens-to-gold median Elara / grep | tokens per question Elara / grep | line precision Elara / grep |
|---|---|---|---|---|---|---|---|
| chapters (29) | 0.97 / 0.69 | 0.78 / 0.58 | 29 / 22 | 4,198 / 16,655 | 1,669 / 759 | 6,946 / 3,375 | 0.025 / 0.094 |
| diagram-design (20) | 0.90 / 0.75 | 0.64 / 0.49 | 19 / 16 | 14,762 / 15,373 | 11,533 / 2,457 | 25,008 / 9,198 | 0.021 / 0.038 |
| vectorcraft (20) | 0.70 / 0.60 | 0.36 / 0.32 | 13 / 10 | 30,670 / 33,986 | 20,351 / 35,896 | 34,105 / 6,805 | 0.017 / 0.114 |
| context-mode (20) | 0.75 / 0.85 | 0.56 / 0.57 | 12 / 8 | 37,927 / 40,247 | 42,028 / 65,000 | 48,904 / 14,101 | 0.036 / 0.038 |
| rea (20) | 0.60 / 0.65 | 0.30 / 0.34 | 13 / 11 | 31,282 / 30,602 | 16,779 / 5,745 | 28,310 / 6,865 | 0.022 / 0.044 |

Like for like, on the questions **both** agents reach (`paired`):

| suite | questions both reach | tokens-to-gold Elara | tokens-to-gold grep | Elara / grep |
|---|---|---|---|---|
| chapters | 22 | 3,857 | 1,273 | 3.0× |
| diagram-design | 15 | 11,122 | 2,937 | 3.8× |
| vectorcraft | 5 | 9,248 | 4,545 | 2.0× |
| context-mode | 6 | 15,398 | 3,077 | 5.0× |
| rea | 8 | 7,536 | 2,308 | 3.3× |

How to read it, honestly:

- **Finding the right file**: Elara's search ranks a relevant file in the
  top 5 more often than keyword grep on three repositories (chapters,
  diagram-design, vectorcraft) and less often on two (context-mode, rea).
- **Reaching the evidence**: Elara reaches gold on more questions in every
  suite. That is what its lower mean tokens-to-gold mostly measures: a
  miss costs 65,000, and grep misses more.
- **Cost when both reach it**: on questions both agents reach, grep is 2 to
  5 times cheaper on all five suites, and Elara spends 2 to 5 times more
  tokens per question overall. The cause is `read_file`: it returns whole
  files (no line ranges), so Elara's line precision is the lowest in every
  suite.
- On chapters many Elara answers come from the search response itself: a
  symbol hit shows the definition lines, so most identifier questions reach
  gold in one call. Repositories whose code Elara does not extract
  (vectorcraft: Rust, 6 symbols for 1,609 files) or whose answers live in
  Markdown and config get no such shortcut.
- Latency (`msMedian`) is measured on the lab runner with no other load and
  says nothing about production.

## Noise

The grep agent is deterministic: identical in every run. Since #462/#623
Elara is too, between lab instances of identical code: every cut in search
is total (keyword legs, the vector legs' own HNSW limit, the cut after the
relevance gate and the final sort all end in path, a symbol's start line,
then id) and every vector leg runs pgvector's iterative scan. Measured, all
five suites, three instances each, Elara hit@5 / tokens-to-gold, the same
`dev` without and with the change:

| suite | before: `dev` ba5690a, run [40195176096](https://github.com/PIIIX-org/chapters/actions/runs/40195176096) | after: run [40195178980](https://github.com/PIIIX-org/chapters/actions/runs/40195178980); chapters also PR run [40195380528](https://github.com/PIIIX-org/chapters/actions/runs/40195380528) |
|---|---|---|
| chapters | 1 / 3,623; 1 / 3,596; 1 / 3,623 (A7, S2, S7, S9 tokens move) | 1 / 3,623 in all three, and in all three of the PR run |
| diagram-design | 0.95 / 11,835; 0.95 / 11,931; 0.95 / 11,823 (Q14 rank 2 or 4; Q03, Q07, Q16 tokens move) | 0.95 / 11,823 in all three |
| vectorcraft | 0.7 / 31,565 in all three | 0.7 / 31,565 in all three |
| context-mode | 0.85 / 26,595; 0.85 / 26,609; 0.85 / 26,595 (W4, I4 tokens move) | 0.85 / 26,595 in all three |
| rea | 0.7 / 25,424; 0.7 / 25,410; 0.7 / 25,424 (Q05 tokens move) | 0.7 / 25,410 in all three |

Before, 11 questions moved between instances (one rank, the rest
tokens-to-gold, at most 0.9 % of a suite's mean); after, none did: every
instance gave the same rank and tokens-to-gold on every question, so the
spread between instances is zero on every suite. The gate's hit@5
tolerance is therefore one question per suite (it was two: one question of
measured noise plus one of margin), all margin: zero spread was measured on
two runs for chapters but on one for the other four suites, which is not
enough for no tolerance at all. Tokens-to-gold keeps 10 %: one question
flipping between hit and miss moves a suite with a low mean (chapters) by
more than that, and the gate treats that as material, because reaching the
evidence or not is the premise.
[INFERENCE] What moved before was the order of equal scores (row order, and
ids that differ on every instance). The HNSW graph is still approximate: the
lab instances index the same content in the same order, so their graphs
likely match, but an index built in another order (a production instance)
can still pick a different vector candidate when two distances are close.

Earlier measurements, when the server broke score ties by database row order
(#623) and the agent broke exact ties by path:

| suite | 3 instances of run 38856349787 | earlier single instances (harness a941c16): runs 38848135892, 38848138390, PR runs 38852760271, 38853656282 (chapters only) |
|---|---|---|
| chapters | 0.9655 / 4,198; 0.9655 / 4,199; 0.9655 / 4,184 | hit@5 0.9655, 0.9655, 0.931, 0.931 (A1 rank 3 or 6); tokens-to-gold 3,812 to 4,026 (+5.6 %) |
| diagram-design | 0.95 / 14,666; 0.9 / 15,030; 0.9 / 14,762 | 0.9, 0.9; 13,944 both |
| vectorcraft | 0.7 / 30,670 in all three | 0.7, 0.7; 30,776 both |
| context-mode | 0.75 / 37,927; 0.75 / 37,927; 0.75 / 38,304 | 0.75, 0.75; 40,423 / 39,868 (W4 reached gold in one run only) |
| rea | 0.6 / 31,282; 0.6 / 31,282; 0.6 / 31,285 | 0.6, 0.6; 30,872 / 30,876 |

Then one instance moved hit@5 by at most one question and tokens-to-gold by
at most 5.6 %. (Indexing took about half as long in run 38856349787 as in
the earlier runs, on the same code; index time is reported, not gated.)

## Session benchmark

The premise agent above reads each file once per question, so it cannot
show what per-session de-duplication (#683, `session_id` on `read_file` and
`read_note`) saves. [`session/run.ts`](session/run.ts) runs a third scripted
agent, [`session/policy.ts`](session/policy.ts), on the same suites and
questions, reading the way the skill tells agents to: `search`; for each of
the first 3 files, its `outline`, then `targets` on the outline entries the
search's symbol hits fall in (else the entries whose names hold a word of
the question), then those entries again with the section before and after
each. A file without such an entry is read whole (first page). No oracle
stop: every question runs the whole script under the premise caps, and
tokens-to-gold is booked on the way.

- `bench_session=plain`: no `session_id` (the only mode a server before
  #683 takes; use it on the base side).
- `bench_session=session` (`--session-scope=both`; `question` or `suite`
  run one scope): on the same instance, the plain pass, then the
  same policy with a `session_id` on every `read_file`, per scope:
  - `question`: a new session per question (an agent that starts each task
    in a new context, as the skill says to): only re-reads within one
    question can be references;
  - `suite`: one session for all the questions of a suite, in order (one
    long context): a later question that opens a file an earlier one read
    gets references too (every suite has 15 or more questions sharing a
    file).

  A referenced outline reads as the outline its call sent, so every pass
  makes the same calls. Each session answer, its references expanded to the
  text they name, is compared with the plain answer of the same call
  (`answers` in `results.json`, per mode: `equal`; `more` or `less` when one
  shows every line the other does and more, kept with both texts; `differ`;
  `unaligned`).

```sh
gh workflow run elara-lab.yml -R PIIIX-org/chapters --ref <branch> -f tier=none -f bench=none -f bench_session=session   # -f bench_session_suites=chapters
gh run download <run-id> -R PIIIX-org/chapters -p 'bench-session-results-*' -D runs
```

It is not a gate and not part of the premise fingerprint: `benchmarks/run.ts`
hashes only itself and `lib/`. `results.json` has per suite and mode the
premise aggregate plus `tokensTotal` (all calls of all questions) and, per
question, the trace; `config.harness` hashes `session/` and `lib/`, so two
runs with the same value measured the same way.

## Agent trial

The benchmark above runs no language model. The agent trial (#571) runs
real AI agents on the study's 8 blind A/B tasks, weekly, against a lab
instance built from the commit under test (the staging server; production
is never measured). **Agent numbers may only be published from this
workflow**: a run of `benchmarks/agent-trial/run.ts` in the `trial` job of
[`.github/workflows/agent-trial.yml`](../.github/workflows/agent-trial.yml),
with its run linked. Not from a dry run, not from production, not by hand.
The round-2 study's timings and token counts (vault note
`audit/2026-10-14-ai-performance-study-round-2`) ran against production and
are not quoted.

| part | file |
|---|---|
| tasks, pinned commit, key facts with file:line evidence, false claims | [`agent-trial/tasks.json`](agent-trial/tasks.json) |
| deterministic grading | [`agent-trial/lib/grade.ts`](agent-trial/lib/grade.ts) |
| the agent loop and its caps | [`agent-trial/lib/loop.ts`](agent-trial/lib/loop.ts) |
| model adapters (OpenAI-compatible, Anthropic) and the scripted dry-run model | [`agent-trial/lib/model.ts`](agent-trial/lib/model.ts) |
| the two arms' tools | [`agent-trial/lib/tools.ts`](agent-trial/lib/tools.ts), [`agent-trial/lib/grep-worker.mjs`](agent-trial/lib/grep-worker.mjs) |
| what each arm is told; dry-run plans | [`agent-trial/lib/arms.ts`](agent-trial/lib/arms.ts) |
| credential gate | [`agent-trial/lib/config.ts`](agent-trial/lib/config.ts), [`agent-trial/gate.ts`](agent-trial/gate.ts) |
| optional LLM judge | [`agent-trial/lib/judge.ts`](agent-trial/lib/judge.ts) |
| runner (lab instance, checkout, indexing, both arms, results) | [`agent-trial/run.ts`](agent-trial/run.ts) |

**Tasks.** T1 how an MCP `edit_note` call reaches disk; T2 the blast radius
of renaming `regenProgressiveIndices` and changing the slug rule; T3
onboarding to the search subsystem; T4 checking a design description of
repository sync against the code; T5 how `[[repo:...]]` links become graph
edges; T6 recent significant bug fixes; T7 MCP bearer-token scoping; T8
where a 1 MB note-body cap must be enforced. All on PIIIX-org/chapters @
`345f1db`, the commit the round-2 grades used. Two prompts differ from round
2, each with an `adaptation` note in the file: T4 restates the claims of
the vault note it checked (the note is not public and a fresh instance does
not have it), and T6 asks for the fixes the code, tests and docs document
(the arms get the tree, without git history or vault notes).

**Two arms, one loop.** Both arms get the same system rules (file:line
evidence, `[INFERENCE]` for anything unverified, no answers from memory) and
the same caps, and run through the same loop:

| | Elara arm | local arm |
|---|---|---|
| source | the lab instance's MCP server, the pinned tree indexed as a `local_path` repository | a checkout of the same tree on the runner (no `.git`) |
| tools | `search`, `find_symbols`, `read_file`, `browse_repository`, `repository_status`, `graph`, `find_graph_path`, `grep`, `orient`, with the server's own schemas (a server that does not list one fails the run); the prompt steers the Elara arm to `orient` first, and the local arm has no equivalent (it has `list_files`); each call is one MCP `tools/call` | `list_files` (glob), `grep` (JavaScript regex, `path:line:text`; `path` `.` or empty = the whole checkout), `read_file` (offset/limit, numbered lines; refuses a path that resolves outside the checkout, symlinks included) |
| access | a token pinned to the repository, read access, allow-listed to those tools; the prompt says the connection is pinned and repository and vault ids may be omitted, and gives no id (#1101) | the checkout only |

Caps per task: 30 tool calls (the round-2 cap), 600,000 tokens in + out
summed over turns (every turn resends the context, so this bounds the
cost), 8,192 output tokens per turn, 100,000 characters per tool result,
15 minutes. They hold before every model call, not between turns
(`lib/loop.ts`):

- **Tokens.** A tool turn is sent only when it and a final answer after it
  both fit in what is left; otherwise the model gets one last turn without
  tools, whose output limit is cut to what is left, and which drops the
  newest tool results (replaced by a `[dropped: ...]` stub, counted in
  `droppedResults`) if they would not fit. If even the conversation without
  them does not fit, the episode ends with no answer. The running total is
  what the provider reports per turn. Before sending, input is estimated as
  characters / 4 × 1.5, then × the largest provider tokens-per-estimate
  ratio seen in the episode plus 5 %. A turn whose provider reports no usage
  (some OpenAI-compatible servers omit it) is counted at that estimate plus
  characters / 4 of its reply, and the episode is marked `tokensEstimated`.
  So the cap holds as far as the provider's usage reports, or else that
  estimate, are right; hidden output a provider bills but does not return
  (reasoning tokens) is only counted when it is reported. The unit tests
  drive a model that spends its whole output allowance against
  100,000-character tool results (1 and 10 calls per turn) and one that
  reports no usage; the old checks let them reach 901,625, 1,501,568 and
  975,342 tokens (#651 reviews).
- **The final turn (#1116).** At any cap the model gets one last request with
  `tool_choice: none` and the instruction to answer from what it has, the
  same for both arms; its tokens and time count in the totals and the stop
  reason (`cap:tool-calls`, `cap:tokens`, `cap:wall-time`) stays recorded. A
  final turn that comes back with no text (a model that calls a tool anyway
  or sends nothing: T5's Elara answer in run 42395876734 was empty after 30
  calls) is asked again, up to 3 times, in plain words; each ask counts as a
  turn, the ignored tool calls leave the history, and after the third the
  episode ends with an empty answer and an `error` saying why. This change
  bumped `HARNESS_VERSION` to 3: results of v2 and v3 are never compared.
- **Time.** Tools stop at 15 minutes minus a reserve for the final answer
  (a fifth of the cap, at most 3 minutes); every model request carries an
  abort signal for the time left, retries included; a tool turn cut off at
  the tool deadline is followed by the final turn (`abortedTurns`). Each
  tool call gets the time left before the tool deadline, at most 2 minutes:
  the MCP request is aborted then, and the local `grep` runs in a worker
  thread that is terminated after at most 30 seconds, so a catastrophic
  regular expression cannot hang the run.
- **Judge.** The optional judge spends from the same 600,000 tokens (it is
  not run when it would not fit) and is cut off after 3 minutes.
- **Run.** An episode starts only while it and its judge call fit in the
  run budget (`AGENT_TRIAL_RUN_BUDGET_MIN`, 300 in the workflow, under the
  job's 350-minute timeout and GitHub's 360-minute limit); the rest are
  listed as not run. Results are written after every episode; `complete` is
  true only when every selected episode ran, so a cut-off run keeps what it
  measured and says it is partial.

Recorded per task and arm: tokens in and out (as the provider reports them),
tool calls, turns, wall time, stop reason, the answer and a trace of every
call (tool, arguments, size, time, the first 300 characters).

**Grading.** No language model. Each task has 7 to 17 key facts from the
round-2 ground truth, each with file:line evidence that the runner checks
at the pinned commit before any model call (the range must exist and
contain an anchor string). A fact counts as found when every one of its
case-insensitive regexes matches the answer. False claims (claims the
round-2 graders refuted, 9 over 5 tasks) are flagged per sentence or table
row when the sentence matches every pattern and carries no negation or
refutation word ("no", "not", "says", "wrong", "instead of", ...), so an
answer that repeats a claim to reject it is not flagged. Unit tests check
every fact against a sample phrasing, every false claim against a sample
and a refutation, and that a task's prompt alone scores no fact. Checked
once by hand on the 16 round-2 answers (not a CI run): each of the 9 facts
the patterns did not find is absent from that answer, and the false-claim
check flagged 5 of the graders' 11 false claims, with no flag on a true
sentence. Regexes still miss paraphrases and most false claims, so `facts`
is a floor and the false-claim count a lower bound. With
`AGENT_TRIAL_JUDGE=1` and a credential, the same model also judges each
fact; that verdict is recorded next to the deterministic one (`judge`),
never instead of it.

**Enabling it.** The owner provides no model API key for CI (#571), so
without a credential the weekly run ends green at the gate with the notice
`skipped: no agent credential (#571)` and builds nothing. The key belongs in
the `agent-trial` environment (Settings → Environments; deployment
branches: `dev` only), **not** in the repository secrets, which every
branch's workflow could read. Only a run on `dev` binds that environment;
the gate job gets only whether the key exists, and the trial job gets the
key only in a live run. To enable:

| setting | kind | value |
|---|---|---|
| `AGENT_TRIAL_API_KEY` | secret of the `agent-trial` environment | the provider key |
| `AGENT_TRIAL_MODEL` | variable (repository or environment) | the model name |
| `AGENT_TRIAL_PROVIDER` | variable, optional | `openai` (any OpenAI-compatible `chat/completions` API) or `anthropic` (messages API); default `anthropic` for `claude-*` models, else `openai` |
| `AGENT_TRIAL_BASE_URL` | variable, optional | API base (OpenAI: up to `/v1`; Anthropic: the host) |
| `AGENT_TRIAL_JUDGE` | variable, optional | `1` for the LLM judge |

```sh
gh secret set AGENT_TRIAL_API_KEY -R PIIIX-org/chapters --env agent-trial
gh variable set AGENT_TRIAL_MODEL -R PIIIX-org/chapters --body <model>
```

The OpenAI adapter sends `max_completion_tokens`; a compatible server that
only knows `max_tokens` needs a proxy.

```sh
gh workflow run agent-trial.yml -R PIIIX-org/chapters --ref dev                       # live (skips without a credential)
gh workflow run agent-trial.yml -R PIIIX-org/chapters --ref dev -f model=scripted     # dry run
gh workflow run agent-trial.yml -R PIIIX-org/chapters --ref dev -f tasks=T1,T7 -f arms=local
gh run download <run-id> -R PIIIX-org/chapters -n agent-trial-results -D runs
```

A dry run (`model: scripted`) replaces the model with a fixed script (per
arm: status or listing, a search, a read of the first fact's evidence file)
to test the plumbing end to end: lab build, checkout, evidence check,
indexing, the pinned token, MCP and local tool calls, grading, artifact. Its
numbers are marked `dryRun` and are not agent numbers. Locally (Linux,
Docker, bun): bring the lab up as in `docs/agents/lab.md`, then
`AGENT_TRIAL_MODE=scripted bun benchmarks/agent-trial/run.ts`. Unit tests:
`node --test 'benchmarks/agent-trial/lib/*.test.ts'` (CI `checks` job).

**How to read a run.** `agent-trial-results/summary.md` (also the job
summary) has one row per task and arm: facts found / total, the false
claims flagged, tokens in and out, tool calls, wall time, stop reason; then
totals per arm, and any episode not run. `results.json` adds the model, caps, harness hash and `harnessVersion` (`HARNESS_VERSION` in `lib/arms.ts`, bumped when an arm's tools or prompt change: never compare results of different versions; v2 gave the Elara arm `grep` and `orient`, as the reader profile has; v3 asks again for text when a capped final turn has none; v4 is taken by the native omp transport of #1133; v5 no longer gives the Elara arm the repository id, only that the connection is pinned and repository and vault ids may be omitted, #1101), index
outcome, which facts were found and missed, the sentence of each flagged
false claim, the full answer and the trace. Compare arms on the same run
only: models, prices and Elara change between runs. Read the answers before
quoting a number: a missed fact can be a paraphrase the regex does not
know, and the `judge` column (when present) shows where that happened.
