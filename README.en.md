# dsh-eight-step-gate

Turns "is this AI-written code safe to ship?" into an **eight-step, three-layer** executable gate chain.

Methodology source: `G:\Obsidian\超级大脑\30-工程\AI代码八步质量门.md` (approved 2026-11-10).

**Six gates shipped**: ① requirement coverage · ② boundary conditions · ③ dangerous patterns · ⑥ fake-test assertion probe · ⑦ observability & rollback presence · ⑧ sign-off.
**Two steps are explicitly out of scope** — ④ performance and ⑤ maintainability. See "What it does not solve".

## Why it exists

No step of the eight can be solved by "let the model look at it once more".
You need **deterministic gates to decide red/green + cross-family models advisory only + a human signature**.

Hard evidence (see the methodology pack §④):

- A model **can fix the same mistake you hand it, but not the same mistake it produced itself** — 64.5% average blind-spot rate (Self-Correction Bench)
- LLM-as-a-Judge has position / verbosity / **self-enhancement bias**; CoT makes the judge repeat the very error it is judging (70% → 15% with reference guidance)
- Anthropic's own Claude Code Security Review was hijacked by an HTML comment in a PR and leaked credentials
- **No off-the-shelf plugin covers 8/8** (the paper-high 6.5 is an empty skeleton) ⇒ **steps ①⑦⑧ must be built**

## Layout

```
dsh-eight-step-gate/
├── package.json          # plugin metadata (meta.title / meta.description / icon / files / dsh.compatibility)
├── cordis.patch.yml      # bundle patch: inserts this package into the profile layer stack (id: eight-step-gate)
├── icon.svg              # plugin icon
├── index.js              # entry: export apply(ctx), rolls back in reverse on registration failure
├── lib/
│   ├── contract.js       # ★ shared contract for all six gates: exit codes / line-by-line list / rule ledger / coverage ledger / unassessed items
│   ├── scan.js           # read-only workspace scan (zero deps, no symlink following, POSIX paths, NUL => binary)
│   ├── tools.js          # model-facing tool specs (gates ③ and ⑥)
│   ├── tools-batch2.js   # model-facing tool specs (gates ①②⑦⑧)
│   ├── registry.js       # registration/rollback layer (testable without deps)
│   ├── requirement-coverage.js  # ① requirement coverage ledger (RC-01 ~ RC-07)
│   ├── edge-conditions.js       # ② boundary conditions (EC-01 ~ EC-07)
│   ├── dangerous-patterns.js    # ③ dangerous patterns (DP-01 ~ DP-08, incl. high-entropy secret detection)
│   ├── assertion-probe.js       # ⑥ fake-test assertion probe (AT-01 ~ AT-06 + AT-MAP-01)
│   ├── observability-rollback.js# ⑦ observability & rollback presence (OR-01 ~ OR-08)
│   └── signoff.js               # ⑧ sign-off (SG-01 ~ SG-08)
├── cli/                  # one CLI entry per gate, each with --self-test
├── locale/{zh,en}.json   # plugin title / description
├── test/                 # node --test unit tests
├── README.md / README.en.md
├── CHANGELOG.md
├── CONTRIBUTING.md
└── LICENSE (MIT)
```

## Install

**Install from a tarball** (a local directory install creates a symlink, so peer packages fail to resolve against the host's built-ins):

```powershell
npm pack                       # produces the .tgz in this directory
dsh plugin --profile <your profile> add file:<abs-path>/qlheric-dsh-eight-step-gate-0.1.0.tgz
```

Zero runtime dependencies, zero build step. After restart you should see
`[dsh-eight-step-gate] 已注册 6 个工具：…`.

Host compatibility: `>=0.2.2-rc.1 <0.3.0` (verified locally against 0.2.2-rc.1).

## Tool surface (six gates)

| Tool | Step | Parameters |
|---|---|---|
| `gate_requirement_coverage` | ① | `repoRoot` · `map`(json) · `mapPath` · `verifyTestIds` · `strict` |
| `gate_edge_conditions` | ② | `repoRoot` · `strict` · `externalCommands`(json[] plug-in slot) |
| `gate_dangerous_patterns` | ③ | `repoRoot` · `strict` |
| `gate_assertion_probe` | ⑥ | `repoRoot` · `changedFiles`(string[]) · `baseline`(json) · `strict` |
| `gate_observability_rollback` | ⑦ | `repoRoot` · `runbookPath` · `rollbackPath` · `alertPath` · `skipHelpRun` · `strict` |
| `gate_signoff` | ⑧ | `repoRoot` · `signoffPath` · `subject` · `subjects` · `maxAgeHours` · `strict` |

### What each gate checks (one line)

| Gate | Checks | Red/green policy |
|---|---|---|
| **①requirement coverage** | mapping-table integrity of requirement → `file:line` + `testId`; **really reads the referenced files** to verify existence and line range | missing ref / missing testId / unreadable file / line out of range / duplicate id / coverage < 100% ⇒ **red** |
| **②boundary conditions** | zero-division guards, unchecked indexing, missing timeout·retry, missing idempotency key, swallowed exceptions, unguarded shared-state writes | deterministic facts ⇒ **red**; "is it enough" / "is it needed" ⇒ **candidate** |
| **③dangerous patterns** | SQL concatenation, hardcoded secrets, secrets in logs, `shell:true`, `eval`, TLS verification disabled, broad CI write permissions | code files ⇒ **red**; hits inside documentation files ⇒ downgraded to candidate |
| **⑥fake-test probe** | zero assertions, commented-out assertions, swallowed failures, reduced assertion count | deterministic facts ⇒ **red**; weak assertions / skipped tests / no matching test ⇒ **candidate** |
| **⑦observability & rollback** | presence + parseability of runbook / rollback script / alert rules, and that the rollback script's `--help` actually runs | any missing ⇒ **red** (a `--help` that exits non-zero ⇒ red) |
| **⑧sign-off** | sign-off record exists / each entry has a timestamp and a signer / scope covers the reviewed object / not expired / **bypass permissions explicitly disclosed** | any missing ⇒ **red**; **bypass present ⇒ red and must be reported** |

## ★ One command runs all gates

A gate nobody runs every time is not a gate. So there is one entry point:

```bash
npm run gate:all -- <project-root>                     # all six gates; any red makes the whole run red
npm run gate:all -- <project-root> --only dangerous,assertions
npm run gate:all -- <project-root> --skip requirements,signoff
npm run gate:all -- <project-root> --strict
npm run gate:all -- <project-root> --json
```

**Overall precedence**: `ERROR(4) > RED(2) > MANUAL(3) > GREEN(0)`

- `ERROR` outranks everything because "this gate never ran" is louder than "this gate found a problem" — otherwise one RED would hide the gates that did not run at all.
- `RED` outranks `MANUAL`: deal with the **definite** problem first, while still listing every manual gate verbatim.
- The aggregate report has **one line per gate** (status + scannable/audited + error/warn counts); each sub-gate's findings are carried into the summary **one by one**, and its "unassessed" notes are preserved — never a bare total score.

**The `--self-test` exit code is a deliberate, counter-intuitive convention**:
it verifies "*a bad sample can be turned red*", so it **returns 2 when the self-test PASSES** (the bad sample did go red), and 4 when the self-test fails.
⇒ **For CI gating use `gate:all`, not `selftest:all`** (the latter is for humans and for proving the gate during development).

> When to use `--only`: `requirements` needs a requirement map, `observability` needs a runbook/rollback script, `signoff` needs a sign-off record.
> If a repository does not have those artifacts yet, those gates honestly report **MANUAL** (not green). Narrow the scope with `--only` —
> **never delete a gate just to make the run green**: MANUAL is saying "this part is not verified yet".
## Exit-code semantics (one code, one meaning)

| Code | Meaning |
|---|---|
| **0** | green — nothing matched within this gate's scope |
| **2** | red — findings (error-level rules hit; fix per the list) |
| **3** | manual — **must not be treated as a pass** (missing input / empty rule table / anchor unavailable / **zero scannable objects**) |
| **4** | gate self-failure — the gate itself broke, not the reviewed code |

## Gates can go red: negative controls (**actually executed, not "designed to"**)

Every gate ships `--self-test`: it injects a **bad sample** into a temp directory and must
exit `2`. The pattern copies
`G:\workagent2\tools\dsh-upkeep\perf-budget.mjs --self-test` (line-by-line `✗ …` status words + exit 2).

```bash
node cli/requirement-coverage.mjs --self-test   # ①  exit 2
node cli/edge-conditions.mjs --self-test        # ②  exit 2
node cli/dangerous-patterns.mjs --self-test     # ③  exit 2
node cli/assertion-probe.mjs --self-test        # ⑥  exit 2
node cli/observability-rollback.mjs --self-test # ⑦  exit 2
node cli/signoff.mjs --self-test                # ⑧  exit 2
node cli/dangerous-patterns.mjs --rule-check    # gate self-criterion: 7/7 rules are triggerable
```

> `--rule-check` is the **gate self-criterion** (per library rule `eng.gates`: "a gate you have
> never seen fail is out"). `--self-test` only proves "the whole thing can go red";
> `--rule-check` proves "**every single rule** in the table has a triggerable sample that
> really hits" — so a rule broken by an edit cannot fail silently.

### ★ Exclusions must be auditable, and cannot fool a real problem

Gate ③ lets its own **rule-definition file** and **bad-sample fixtures** opt out (otherwise the
gate is always red on itself). The mechanism is in-file self-declaration
(`esg:self-file` / `esg:self-begin…end`), but **acceptance has a hard boundary**:

- the declaration must **occupy a line of its own** (a trailing comment does not count)
- it must sit inside **the running gate's own package** — anchored by the real files'
  **realpath + SHA-256**
- ⇒ **any file inside the scanned tree claiming to carry the gate identity token is rejected**;
  out-of-tree declarations are reported as "not accepted" and the file is audited anyway
- every exclusion lands in the line-by-line list (`mark=skip`) and in the coverage ledger's
  skip details, with **path + line range + declared reason + acceptance basis**

> ⚠️ This rule was written after hitting the bug: an earlier version accepted "same-named file +
> public token", so an attacker could plant one file in the scanned tree and have a real secret
> excluded wholesale, turning the gate GREEN. It is now anchored by realpath + SHA-256, and every
> attack scenario is a negative control in `test/bypass-hardening.test.js`.

## Read-only

All six gates are **read-only** with respect to the reviewed project: no writes, no formatting,
no config changes, no caches. The only thing written is the temp directory `--self-test`
creates, and it is removed afterwards.

> **Gate ⑦ in particular**: it **never executes a rollback** — it does exactly two things:
> ① read the script's content ② spawn it with `--help`. And if the script does not statically
> declare `--help`, it **does not spawn at all** (so a rollback cannot actually run); the spawn
> carries a timeout and a hard kill.

## What it does not solve (**explicit boundaries — no overclaiming**)

### The two steps this plugin does not cover

| Step | Why not |
|---|---|
| ④ Performance | Needs a threshold gate wired to `perf-budget.mjs` (the one gate on this machine already proven to go red) and k6. |
| ⑤ Maintainability | Needs complexity/duplication detection plus ArchUnit (with `failOnEmptyShould=true`). |

### What each gate also does not cover

| Gate | Not covered |
|---|---|
| ① | **completeness** of the requirement set (a requirement missing from the mapping table entirely); semantic alignment between requirement and implementation |
| ② | **PBT and mutation testing** (the `externalCommands` plug-in slot is ready for fast-check/hypothesis); **cross-file** guards; no data-flow analysis |
| ③ | **authorization / tenant isolation** (the "weakest area" of tooling); **data-flow analysis** (lexical/regex layer — it cannot follow Semgrep taint, so it both misses and false-positives); secrets in **git history**; path traversal / unsafe deserialization / SSRF / XSS |
| ⑥ | whether the asserted **value** is right (mutation testing territory); **coverage** (coverage does not answer "will it notice a regression") |
| ⑦ | whether **data actually recovers after a rollback** (needs a real drill); YAML is only lightly validated, not fully parsed; whether dashboards/metrics really collect |
| ⑧ | **platform-level hard gates**: CODEOWNERS coverage / branch protection / required status checks green / last reviewer ≠ pusher / "Do not allow bypassing" — repository settings a script cannot judge |

### Cross-gate gaps

- **Dependency CVEs** — use DSH's built-in `dep_vuln_scan` (= osv-scanner), not this plugin.
- **Anything requiring semantic judgement** — "should this weak assertion be strengthened", "is this skip intentional", "is swallowing this exception right", "does this requirement match the implementation" ⇒ human/model decides.

### What is model advisory (non-deterministic)

**Model-judged parts are stated verbatim in the report's "unassessed items" section as
「模型 advisory，非确定性门」— a model must not treat them as conclusions.**
Every gate's report has a fixed three-part shape:

```
【确定性】…                     same code, same result every run
【模型 advisory，非确定性门】…   "is it right" needs a human/model
【明确不覆盖】…                 what this gate does not handle
```

## Development

```bash
npm test        # node --test, zero dependencies, zero build step
```

## License

MIT
