# dsh-eight-step-gate

Turns "can AI-written code ship?" into **eight steps + three gate layers** you can actually run.

Methodology source: `G:\Obsidian\超级大脑\30-工程\AI代码八步质量门.md`.

**This batch ships two gates**: step 6 (fake-test assertion probe) and step 3 (dangerous-pattern gate).
The other six steps are **explicitly out of scope** — see "What this does not solve" below.

## Why

No step of the eight can be solved by "let the model look at it once more".
You need **deterministic gates for red/green + cross-family models as advisory only + human sign-off**.

In the current candidate pool, **step 6 (fake-test assertion probe) has no off-the-shelf answer**.
Coverage answers "did the line run"; assertion presence and strength answer "would the test notice a regression".
That is the piece worth building by hand.

## Layout

```
dsh-eight-step-gate/
├── package.json          # plugin metadata (meta.title / meta.description / icon / files / dsh.compatibility)
├── cordis.patch.yml      # bundle patch: insert into the profile layer stack (id: eight-step-gate)
├── icon.svg
├── index.js              # entry: export apply(ctx), reverse-order rollback on registration failure
├── lib/
│   ├── contract.js       # ★ shared contract: exit codes / line-by-line findings / coverage ledger / finalize
│   ├── scan.js           # read-only workspace scan (zero deps, no symlink following, POSIX paths)
│   ├── assertion-probe.js# step 6: fake-test assertion probe (AT-01 ~ AT-06 + AT-MAP-01)
│   ├── dangerous-patterns.js # step 3: dangerous-pattern gate (DP-01 ~ DP-07, 40 patterns)
│   └── tools.js          # the two model-facing tool specs
├── cli/
│   ├── assertion-probe.mjs    # CLI entry, includes the --self-test negative control
│   └── dangerous-patterns.mjs # CLI entry, includes the --self-test negative control
├── locale/{zh,en}.json
├── test/                 # node --test unit tests
├── README.md / README.en.md
├── CHANGELOG.md
├── CONTRIBUTING.md
└── LICENSE (MIT)
```

## Install

```
dsh plugin --profile <your profile> add github:qlheric/dsh-eight-step-gate
```

Zero runtime dependencies, zero build. Restart dsh; you should see
`[dsh-eight-step-gate] 已注册 2 个工具：…`.

Host compatibility declared: `>=0.2.2-rc.1 <0.3.0` (verified against 0.2.2-rc.1).

## Tools

### `gate_assertion_probe` — step 6, fake-test assertion probe

| Parameter | Type | Meaning |
|---|---|---|
| `repoRoot` | string | Project root to audit (defaults to `DSH_WORKSPACE` / cwd) |
| `changedFiles` | string[] | Files changed in this change (relative, POSIX separators); enables the changed↔test mapping check |
| `baseline` | json | Assertion-count baseline `{ "<test file path>": <count> }`; enables AT-06 |
| `strict` | boolean (default false) | true = candidate-level findings also go red |

| Rule | Criterion | Severity |
|---|---|---|
| AT-01 | Test file declares `test/it` cases but has **zero assertions** | **error ⇒ red** |
| AT-02 | All assertions are weak (`toBeDefined` / `toBeTruthy` / `assert.ok` / `assertTrue` …) | warn (candidate) |
| AT-03 | An assertion is **commented out** | **error ⇒ red** |
| AT-04 | **A failure is swallowed** (empty catch / `except AssertionError: pass` / comment-only catch) | **error ⇒ red** |
| AT-05 | The test is **skipped** (`it.skip` / `@pytest.mark.skip` / `@Disabled` …) | warn (candidate) |
| AT-06 | Assertion count **dropped versus baseline** | **error ⇒ red** |
| AT-MAP-01 | A source file changed with **no matching test file** (by naming convention) | warn (candidate) |

**Red/green policy**: only **deterministic facts** (no assertions / commented assertion / swallowed failure /
dropped assertion count) go red directly. Weak assertions, skips and missing tests are **candidates** —
whether such an assertion *should* exist is a model/human judgement, and pretending otherwise causes false
positives. The report states plainly that these are **"model advisory, not a deterministic gate"**.

### `gate_dangerous_patterns` — step 3, dangerous-pattern gate

| Parameter | Type | Meaning |
|---|---|---|
| `repoRoot` | string | Project root to audit (defaults to `DSH_WORKSPACE` / cwd) |
| `strict` | boolean (default false) | true = candidate-level findings (matches inside docs) also go red |

| Rule | Criterion |
|---|---|
| DP-01 | SQL string concatenation (`"SELECT … " + id` / template interpolation / f-string / `cursor.execute(…)` concatenation) |
| DP-02 | Hardcoded secrets (`api_key = "…"` / AWS AKIA / GitHub token / Slack token / inline private key / connection string with password) |
| DP-03 | Logger prints passwords/tokens (`logger.info(…, { password })` / dumping the whole `req.body`) |
| DP-04 | `shell: true` / `shell=True` |
| DP-05 | `eval` / `new Function` / `vm.runIn*Context` |
| DP-06 | TLS verification disabled (`rejectUnauthorized: false` / `NODE_TLS_REJECT_UNAUTHORIZED=0` / `verify=False` / `InsecureSkipVerify` / `curl -k`) |
| DP-07 | Broad CI write permissions (`permissions: write-all` / `id-token: write` / `contents: write` / `--dangerously-skip-permissions`) |

False-positive control: matches inside comments are **not findings**; matches inside documentation files
(`.md`/`.txt`) are **downgraded to candidates**; obvious placeholders (`your_password_here` / `xxxx` / `<token>`)
are **not** treated as hardcoded secrets.

## The shared contract

Copied from §⑤A (exit-code semantics) and §⑤B (six red-capable criteria) of the methodology note.

### Exit codes — one code, one meaning

| Code | Meaning |
|---|---|
| **0** | GREEN — passed (nothing in this gate's scope matched) |
| **2** | RED — findings (error-level rules matched; fix per the list) |
| **3** | MANUAL — hand off to a human (the gate could not judge; **this is not "passed"**) |
| **4** | ERROR — the gate itself broke (unexpected exception; treated as red) |

### Report shape

```
── 逐行清单 ──            ← one line per object, with path:line + rule id (never a bare PASS summary)
── 规则账 ──              ← per rule: how many files audited / how many matched
── 覆盖账 ──              ← auditable N / audited M / skipped K / coverage M/N + a reason per skip
── 未评估项 ──            ← everything NOT judged this run; 0 findings always writes 「未覆盖 — 复查」
── 结论 ──                ← conclusion carrying file:line + exit code + what that exit code means
```

## CLI

```bash
node cli/assertion-probe.mjs <root> [--changed a.js,b.js] [--baseline base.json] [--strict] [--json]
node cli/dangerous-patterns.mjs <root> [--strict] [--json]
node cli/assertion-probe.mjs --self-test      # negative control: injects a bad sample, must exit 2
node cli/dangerous-patterns.mjs --self-test   # negative control: injects a bad sample, must exit 2
```

## The gates can go red — really

Every gate ships `--self-test`: it writes a **bad sample** into a temp directory, runs the gate, and
requires `exit 2`. The pattern is copied from
`G:\workagent2\tools\dsh-upkeep\perf-budget.mjs --self-test` (per-line `✗ …` status words, exit 2).

`node --test` also includes end-to-end cases (`test/self-test.test.js`) that actually spawn the CLI and
assert the exit code is 2.

## Read-only

Both gates are **read-only** with respect to the audited project: no writes, no formatting, no config
edits, no caches. The only thing written is the `--self-test` temp directory, deleted right after.

## What this does not solve

### Steps of the eight that this plugin does not address

| Step | Why not |
|---|---|
| ① Requirement coverage | Needs a requirement map and a `file:line` ↔ test-id ledger. Not in this batch. |
| ② Boundary conditions | Needs PBT (fixed seed) and mutation testing — not regex-decidable. |
| ④ Performance | Threshold gate; connect the existing `perf-budget.mjs` (already verified able to go red). |
| ⑤ Maintainability | Complexity/duplication detection + ArchUnit (with `failOnEmptyShould=true`). |
| ⑦ Monitoring & rollback | Needs runbook / rollback script / alert-rule **existence + parseability + `--help` runnable**. |
| ⑧ Accountability | A **platform-level** gate (CODEOWNERS + branch protection + no-bypass), not a script gate. |

### Not covered even inside steps ③ and ⑥

- **Authorization / tenant isolation** — the "weakest area" flagged in §② step ③; **explicitly not covered**.
- **Data-flow analysis** — the dangerous-pattern gate is a lexical/regex layer and **cannot follow Semgrep-style
  taint** from user input to sink ⇒ it both misses and over-reports.
- **Whether an assertion's *value* is right** — asserting the wrong value still passes. That is mutation testing's
  job; this gate only does presence and strength.
- **Coverage** — coverage does not answer "will the test notice a regression". Run
  `node --test --experimental-test-coverage` separately.
- **Dependency CVEs** — use DSH's built-in `dep_vuln_scan` (= osv-scanner); not this plugin's job.
- **Secret leakage in git history** — this gate scans the working tree only, not history.

### What is model advisory (not a deterministic gate)

- "Should this weak assertion become a strong one?" — human.
- "Is this skipped test deliberate or an oversight?" — human.
- "A source file changed with no test file — should one be added?" — human.
- "Is this assertion's value correct?" — mutation testing or human.

**Model-judged parts are labelled 「模型 advisory，非确定性门」 in the report's "not evaluated" section,
so the model cannot launder them into a conclusion.**

## Develop

```bash
npm test        # node --test, zero dependencies, zero build
```

## License

MIT
