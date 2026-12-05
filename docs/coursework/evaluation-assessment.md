# Critical evaluation: assessment approaches (learning outcome 2)

**Ticket:** GitHub #41 (N6). **Prepared:** 16 November 2026, as a draft for the author, who writes as Simpsons University's **CISO**, to revise in their own words. Synthetic data only. This part belongs to [`critical-evaluation.md`](critical-evaluation.md). Sources are keyed `[E22]` and so on and resolve in [`evaluation-sources.md`](evaluation-sources.md). The register is [`risk-register.json`](risk-register.json); its narrative is [`risk-assessment.md`](risk-assessment.md).

## What this part argues

Two assessment choices need a critical evaluation. The first is **how risk was assessed**: NIST SP 800-39 and SP 800-30 Rev. 1 with a local 5×5 ordinal matrix, against ISO/IEC 27005 and OCTAVE Allegro, and qualitative against quantitative scoring. The second is **how the build is tested**: static analysis, dynamic scanning, dependency analysis, secret scanning, manual code review and manual abuse testing, each of which finds some things and misses others. The draft argument is that the NIST choice is defensible and cheap to defend, that the local scoring is coarse in ways the register's own numbers show, and that **no scanner reaches most of the register's risks**, so a clean scanner run would say little about them.

**Results.** Ticket #31 ran the tools on 1 and 2 December 2026. Section 4 records what each found and missed, from [`assessment-findings.md`](../security/assessment-findings.md) and [`assessment-evidence.md`](../security/assessment-evidence.md). The findings use the IDs F31-01 to F31-16.

**Sources and limits.** ISO/IEC 27005:2022 was **not read**: only its catalogue entry is known ([E24]). OCTAVE Allegro was known only from its library abstract ([E25]). The comparison of the three methods is correspondingly thin, and the text says where.

## 1. Risk assessment method: NIST, ISO/IEC 27005 and OCTAVE Allegro

### What was chosen and what it produced

`docs/coursework/risk-assessment.md` frames the work with the NIST SP 800-39 cycle (frame, assess, respond, monitor) across organisation, mission and information-system concerns, and conducts it with SP 800-30 Rev. 1 (prepare, conduct, communicate, maintain) [E22, E23]. Likelihood and impact are integers from 1 to 5, the score is their product, and the severity bands are Low (1-4), Medium (5-9), High (10-16) and Critical (17-25). The register holds 26 risks: four Critical (R01, R02, R15, R18), 21 High and one Medium (R25) inherent, and 13 High and 13 Medium as conditional targets that are "not yet verified". The assessment itself says multiplication "is a prioritisation convention, not a NIST-mandated formula" and that the ratings are analyst judgements of low confidence.

### Comparison

| Criterion | NIST SP 800-39 and 800-30 Rev. 1 (chosen) | ISO/IEC 27005:2022 | OCTAVE Allegro |
| --- | --- | --- | --- |
| What it is | Federal guidance: SP 800-39 (2011) for organisation-wide risk management, SP 800-30 Rev. 1 (2012) for conducting assessments [E22, E23] | Fourth edition, October 2022, replacing the 2018 edition; guidance (not requirements) supporting an information security management system under ISO/IEC 27001; adapts ISO 31000 [E24, catalogue entry only] | SEI technical report CMU/SEI-2007-TR-012: a streamlined method for organisations with limited resources, looking at people, technology and facilities in relation to information and business processes [E25, abstract only] |
| What this draft knows about its content | Read for the points it cites: assessment approaches [E22]. Its tiers and cycle are taken from the register's own narrative | **Nothing beyond the catalogue entry.** The standard was not read | **Nothing beyond the abstract.** Whether it centres on information assets is the draft's inference |
| Risk model and scoring | Threat event, vulnerability or predisposing condition, likelihood, impact; the guide leaves the scale and the combination rule to the organisation, and "does not specify algorithms for combining semi-quantitative values" [E22] | Unknown to this draft | Unknown to this draft |
| Link to certification | None. Used here "as an informed/scaled method, not a federal authorization or certification claim" (`docs/sources.md`) | Tied to an ISMS under ISO/IEC 27001. The work claims no ISO certification (baseline, "What the baseline does not do"), so the main payoff of choosing it would be absent | None known |
| Access | Free documents, read here | The standard is sold by ISO; not read | Free report; abstract read |
| Fit to the evidence base | The register's columns (asset, threat, vulnerability, existing controls, likelihood, impact) follow this structure. The tiered view surfaced dependencies that a per-system view would hide: losing DNS or CI (non-critical workloads) can still impair a critical workload (`docs/coursework/risk-assessment.md`, "Frame the decision"). A tool for the whole scenario | An ISMS-oriented method suits an institution that already runs one. None is stated for Simpsons University, and the brief does not require one | A resource-light, asset-centred method would suit a team with no staff. Plausibly fits a single-author scenario, but this is not established |
| Known weakness for this scenario | US federal origin; it is not a privacy-risk method. GDPR Art. 35 impact assessment (GD19) and Art. 32 judgements need their own analysis, and the register carries them as R11 | Unknown | Unknown |

### Draft judgement

NIST was chosen because it is free to read, produces a structure the register can use directly, and its tiered view found real cross-level dependencies. That is a sound reason, and it is also a limited one: the draft cannot say ISO/IEC 27005 or OCTAVE Allegro would have done worse, because it did not read them. The report should state the choice and its reasons, say that the alternatives were identified and judged on catalogue and abstract information only, and not claim a head-to-head. If the author wants a real comparison, the missing steps are to read the licensed ISO text and the Allegro report.

**Two points the author should weigh.** First, whether the brief names a method. The specification records "NIST SP 800-39 / 800-30 r1 with the local 5×5 matrix" under "Risk method" (`docs/specs/aegis-lms.md`), and this draft does not know whether the brief itself requires it. Second, the choice does nothing for GDPR's own risk duty: R11 and baseline row GD19 show that nothing here substitutes for a data protection impact assessment.

## 2. Qualitative, semi-quantitative and quantitative scoring

### What SP 800-30 says

SP 800-30 Rev. 1 treats risk as assessable "quantitatively, qualitatively, or semi-quantitatively" and says each approach has advantages and disadvantages [E22, Section 2.3.2]. Summarised from that section:

| Approach | Strength the guide names | Limit the guide names |
| --- | --- | --- |
| Quantitative (numbers whose meaning holds inside and outside the assessment) | Most effectively supports cost-benefit analysis of alternative risk responses | Results may need explanation; rigour "is significantly lessened" when subjective judgements are buried inside the numbers or when the values are very uncertain; the cost of expert time and tools can outweigh the benefit |
| Qualitative (non-numerical levels) | Supports communicating risk to decision makers | "the range of values in qualitative assessments is comparatively small in most cases, making the relative prioritization or comparison within the set of reported risks difficult"; different experts can give different results unless each value is clearly defined |
| Semi-quantitative (bins, scales or representative numbers whose values and meanings are not maintained in other contexts) | Translates easily into qualitative terms and allows comparison within and across bins | The role of expert judgement is more evident; rigour is lessened when judgements are buried or uncertainty is high |

### What the register is

A numeric 1-5 scale for each factor with a product and four bands is, by the guide's own definition, **semi-quantitative in form**; the register and its narrative call the scoring "ordinal" and use it qualitatively (no probabilities, no sums, no ratios). Annotated rationale text for each rating is what the guide says raises repeatability for qualitative values [E22], and the register supplies one for every row. The author should choose one label for the report, and should say why. This draft suggests "semi-quantitative scale used ordinally".

### What the register's own numbers show

These figures are **derived arithmetic over the register**; they add no judgement and can be reproduced with the snippet below.

| Observation | Figure |
| --- | --- |
| Inherent rating by band | Critical 4, High 21, Medium 1 (Low 0) |
| Distinct inherent scores | Only five: 9, 12, 15, 16 and 20 |
| Risks at exactly 15 (3×5) | Ten: R03, R06, R07, R08, R09, R10, R13, R14, R16, R22 |
| Risks at exactly 16 (4×4) | Eight: R04, R05, R11, R12, R17, R19, R21, R26 |
| Risks whose band changes if one factor moves by one point | All 26 |
| Target residual by band | High 13, Medium 13 (Critical 0, Low 0) |

```sh
node -e '
const r = JSON.parse(require("fs").readFileSync("docs/coursework/risk-register.json", "utf8")).risks;
const band = (s) => (s <= 4 ? "Low" : s <= 9 ? "Medium" : s <= 16 ? "High" : "Critical");
const byScore = {};
for (const x of r) (byScore[x.score] ??= []).push(x.id);
console.log(byScore);
const moves = [[1, 0], [-1, 0], [0, 1], [0, -1]];
console.log(r.filter((x) => moves.some(([dl, di]) => {
  const l = x.likelihood + dl, i = x.impact + di;
  return l >= 1 && l <= 5 && i >= 1 && i <= 5 && band(l * i) !== x.band;
})).length, "of", r.length);'
```

**What this means.** The guide warns that a small qualitative range makes "relative prioritization ... within the set of reported risks difficult" [E22]. The register shows exactly that: 21 of 26 risks share one band, and the priority key maps a band to a priority (P2 is High), so the matrix cannot order the 21. Ties at 15 and 16 hide differences that the rationale text describes but the score does not carry. And because every risk sits one point from a band boundary, a single-point disagreement, which the register concedes is "low confidence", would reclassify any of them. The risk assessment already says not to rank by arithmetic (it warns against reading a 20 as twice a 10). The consequence for N5 is that ordering inside the High band must come from dependencies and judgement, which the mitigation plan has to state.

### Why not quantify

A quantitative approach needs a loss-event frequency and a loss magnitude for each risk. The repository has neither: no incident data, no breach cost, no price (the baseline gives none; assumption A08), no budget (the brief states none), and no measured capacity (#32 is open). Per the guide, rigour "is significantly lessened ... when significant uncertainty surrounds the determination of values" [E22], so a precise-looking loss figure built from invented inputs would be worse than an honest ordinal scale. Where numbers help, the guide says quantitative assessment "most effectively supports cost-benefit analyses" [E22]; N5 uses relative cost bands and indicative public list prices for exactly that purpose, which is a narrow, sensible use. **This draft read no source on any named quantitative method** (the sources record lists FAIR and annualised loss expectancy as deliberately not cited), so it does not describe or reject any of them by name.

## 3. Comparing testing approaches

### What each approach is, finds and misses

"Planned" means named in ticket #31's brief amendment (`gh issue view 31`, 16 November 2026). **None has run.** Statements in the "misses" column come from the cited vendor or OWASP text, or are marked as this draft's reasoning.

| Approach | What it examines | Finds well | Misses or cannot see | Planned in #31 | Bears on risks (judgement) |
| --- | --- | --- | --- | --- | --- |
| **Static analysis (SAST)** | Source code without running it; Semgrep reads code patterns [E29] | Insecure code patterns that a rule can express | "Cannot identify issues due to flaws in the design" [E27]; whether cross-file and taint analysis are in the free Community Edition is not stated in the page read [E29] | Semgrep | R06, R05, parts of R09 |
| **Dynamic scanning (DAST)** | The running application over HTTP. ZAP's baseline scan spiders for one minute by default, waits for passive analysis and "doesn't perform any actual attacks" [E28]; the full scan in #31 is authenticated | Misconfigured headers, reflected issues, exposed paths as seen from outside | Black-box scanning "is not (nor will ever be) completely effective", and scanners "do not think creatively" [E27]. A scanner does not know which user may see which record, so an authorization flaw needs two configured actors and a human to interpret (this draft's reasoning) | ZAP baseline and authenticated full scan | R05, parts of R07, R02 (with care) |
| **Dependency and image analysis (SCA)** | Known-vulnerability data for packages and container images; Trivy lists vulnerability, misconfiguration, secret and licence scanners over images, filesystems and repositories [E30]; `pnpm audit` reads the registry's advisories | Known advisories in pinned dependencies and base images | Anything not yet disclosed; the code the project wrote itself (this draft's reasoning from what the tools read) | Trivy, `pnpm audit` | R09, R24 (in part) |
| **Secret scanning** | Patterns and entropy in files and git history [E31] | Committed credentials and keys | Secrets that match no rule; and, in this repository, keys are kept out of Git and the database by design (`apps/api/src/keyring.ts:9`), so a clean result is the expected one and shows the history is clean, not that custody is sound (this draft's reasoning) | Gitleaks | R09, R10 (in part) |
| **Manual code review** | A person reading the code against requirements | The class of problems OWASP names as suited to review: "concurrency problems, flawed business logic, access control problems" [E27]. The guide also says static code review gives "far higher quality returns than any other security review method" [E27, claim as the guide states it] | Cost in expert time. Depends on the reviewer's skill and independence: here the reviewers are automated agents and the author, not an independent human | Manual review against the selected ASVS 5.0.0 requirements and the OWASP Top 10, written up as a findings table | R02, R03, R13, R14 and others |
| **Manual abuse testing and penetration testing** | A person attacking the running system | Chained and logic-dependent flaws | "can only identify a small representative sample of all possible security risks" and is "generally inefficient at finding bugs and relies excessively on the skill of the tester" [E27]; late in the lifecycle | "ZAP/manual abuse tests" on disposable data; the external port survey (evidence checkpoint E15 in `docs/security-verification.md`) | R02, R07, parts of R05 |
| **Exercises (tabletop and restore drills)** | People and procedures under a scripted scenario | Weaknesses in human controls that no scanner can reach | Needs real participants; the register's independent approvers are synthetic | #34 (could-have) and #30 (restore) | R13, R14, R18, R22 |

NIST SP 800-115 describes the purpose of technical testing as finding vulnerabilities and verifying compliance, and notes that it is an overview of techniques with their benefits and limitations, not a complete testing programme [E26, abstract only; its own technique taxonomy was not read].

### Coverage of the register

Most of the 26 risks are outside any scanner's reach. In this draft's judgement, the #31 tools can bear directly on only R05, R06 and R09, and in part on R02, R04, R07 and R10. R15, R16, R17, R19, R20, R21, R23, R24, R25 and R26 concern facilities, providers, governance and law; R11 and R21 need legal review; R08, R14 and R18 need a produced and restored backup; R12 needs a load test; R13 and R22 need people. A report that offers a clean scanner run as evidence for the register's reductions would claim far more than the tools can show, and the risk assessment already says target ratings stay "not yet verified" until evidence exists.

## 4. What each approach found or missed in #31

### Results from #31

Each row comes from the #31 findings table and evidence record. Revision `fcf2c8dfeb34` plus the #31 changes is the source revision; `demo-5` (`8f1e53a0a0b8`) and `demo-7` (`ee0ed85a9870`) are the deployed revisions.

| Approach and tool | Version and configuration | Target and exact revision | Run date | Findings by band (Low, Medium, High, Critical) | Notable findings | What it missed (a finding another approach recorded within its scope, by finding ID) | False positives and suppressed rules | Evidence artifact |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| ZAP baseline | ZAP 2.17.1, passive rules, 5-minute spider, unauthenticated | Demo site at `fcf2c8dfeb34` plus #31 changes | 1 December 2026 | 0 FAIL, 10 WARN | CSP allows inline styles (F31-08); test CSRF probe reachable (F31-09) | F31-13 (API over plain HTTP redirected) and F31-14 (no COOP header), both found by manual live checks | 10202, 10062, 90004, 10015 and 10049 judged false positives (F31-11) | `.local/zap-baseline-20261201T190020Z` |
| ZAP authenticated full scan | ZAP 2.17.1, spider, AJAX spider, active scan 24 min 40 s; one student session; sign-in, lifecycle and recovery routes excluded | Demo site, same revision | 1 December 2026; staff pass 2 December 2026 | 2 Medium heuristics, otherwise informational | No injection, XSS, path traversal or server error; the staff pass found no IDOR alert | F31-01 (per-source lockout) and F31-02 (stale amendment approval), found by Shannon; both lie on routes the scan excluded or cannot judge | F31-08 kept as Low; F31-11 anti-CSRF heuristic is a false positive | `.local/issue-31-zap-full-20261201T194532Z`, `.local/issue-31-zap-staff-20261202T130851Z` |
| Semgrep | CI image, packs `p/typescript`, `p/security-audit`, `p/dockerfile`, `p/owasp-top-ten`; 44 rules on 262 files | `apps`, `infra`, `scripts` at the #31 working tree | 1 December 2026 | 0 | None | F31-04 (throttle rows never deleted) and F31-15 (no password change), found by manual review; neither is a pattern a rule can match | None suppressed | `.local/issue-31-semgrep-error.log` |
| Trivy (images and dependencies) | CI image digest, HIGH and CRITICAL with a fix only | api, web, tools and edge images | 2 December 2026 | 17 High on `demo-4`, 0 on `demo-5` | pnpm's bundled tar 7.5.22 (F31-12) blocked the `demo-4` release | Nothing within its scope | None | GitHub Actions runs 46856144905 and 46860502367 |
| `pnpm audit` | `--audit-level high` on the lockfile | Lockfile at the #31 working tree | 1 December 2026 | 8 Medium (moderate) | All dev or test tooling, none shipped (F31-10) | F31-12: the tar advisory sat inside pnpm's own bundle, which the lockfile does not list | None | `.local/issue-31-pnpm-audit.log` |
| Gitleaks | CI image digest, `git` and `dir` modes | Every local ref, 281 commits | 1 December 2026 | 21 hits in history, 6 in the pentest folder | The leaked demo credential (F31-07) | Nothing within its scope | Reviewed fixtures in `.gitleaksignore` | `.local/issue-31-gitleaks-history.log` |
| Manual code review (ASVS 5.0.0 and OWASP Top 10) | Throttles, session freshness, raw SQL, outbound requests, uploads, headers, report export | Source at the #31 working tree | 1 to 2 December 2026 | 4 Low, 1 Medium | F31-04 (throttle rows), F31-13 (HTTP API redirect), F31-14 (COOP), F31-15 (no password change), F31-16 (sign-out only on one page) | F31-01 and F31-02 had been in the code since October and were found by Shannon first | F31-03 recorded as a policy decision, not a defect | [`assessment-findings.md`](../security/assessment-findings.md) |
| Manual abuse testing | Live upload probes through the edge, sign-out in a real browser, F31-01 live retest | Demo `demo-5` and `demo-7` | 2 December 2026 | 0 new | PNG renamed `.pdf` refused (400), traversal name refused by the WAF (403), missing CSRF token refused (403), 22 MiB body refused (413) | Not applicable; it retested known findings | None | `.local/issue-31-live-upload-probe.log`, `.local/issue-31-live-signout.log` |
| Shannon autonomous pentest | v3.6.1, authenticated, exploitation enabled | Demo site | 28 November 2026 | 1 Medium, 1 Low confirmed | F31-01 and F31-02 | F31-12, F31-13 and F31-14; Shannon does not scan images or check headers | AUTHZ-01 to 04 attempted and not exploitable | [`pentest/shannon-2026-11-28`](../security/pentest/shannon-2026-11-28/README.md) |

**What the table shows.** The scanners found configuration and dependency problems: inline styles, missing headers and a vulnerable bundled library. The two defects in authentication logic, F31-01 and F31-02, came from the exploit-driven pentest, and the lifecycle problems came from manual review. No single approach found more than a third of the findings, which supports the argument in section 3 that a clean scanner run says little about the register's reductions.

**How to decide "missed".** A tool missed something only when a finding recorded by another approach, with its ID in the same table, lies within what that tool examines and the tool did not report it. "The tool did not look there" is a scope fact, not a miss, and "the tool found nothing" is not evidence of absence. Record the tool's configuration and rule set, because a missed finding may be a disabled rule.

### Interim record: findings that genuinely exist before #31

These came from the build's own earlier review and test work and are recorded in the evidence documents. They are **not** results of the #31 tools, they were produced by an automated coding agent with self-review (the baseline's caution applies), and they do not show what ZAP, Semgrep, Trivy or Gitleaks would find or miss. Whether any of these would have been flagged by a tool is **unknown and untested**; do not claim it either way.

| Finding | Found by | Where recorded | What it illustrates |
| --- | --- | --- | --- |
| `pnpm audit` snapshot of 19-20 October 2026: 0 critical or high advisories and one advisory the audit rated "moderate" (the audit tool's own wording) | Dependency audit against the registry | `docs/local-foundation.md` (the "Verification" table) | A real software-composition result, with the document's own caveat: "Registry snapshot only, not complete security verification". It predates later dependency changes and was not re-run for this evaluation |
| A core-rule-set false positive on Next's `[turbopack]` chunk name that had silently broken page hydration | The edge check (`pnpm check:edge`), which drives the real Caddy, Next and Nest path and fails if any script the document references is refused | `docs/local-foundation.md`; `docs/security/edge-integration-evidence.md` | Behavioural testing through the real path found a problem a header-only check would not show: the defence blocked legitimate traffic |
| Four medium-severity foundation defects: driver query parameters could override the validated loopback target; disabled supervision left abandoned jobs active; initialisation failures could leak pools and timers; dispatch shutdown could wait indefinitely | A read-only manual review | `docs/local-foundation.md` ("Foundation review and regression response") | Manual review caught lifecycle and configuration defects. The same document says its closure "closes the stated local findings, not a full security assessment" |
| The parsed-keyring cache returned a retired key's material after a same-size rewrite, with no error or log | A manual cross-cutting review of the integration branch | `docs/security/final-review-fixes-evidence.md`, item 1 | The existing integration test "recorded the constraint rather than disproving it", so a test written against the implementation had encoded the defect, and a review found it. A strong example of why test-passing is not review. The notes the review used (`aegis-orchestration/notes/code-review-backlog.md`) are not in this repository |
| The organisation and offering scope picker truncated and reordered its list; it granted nothing, but it hid legitimate options and explained an intermittently failing test | The same review | `docs/security/final-review-fixes-evidence.md`, item 2 | A "flaky" test was a real defect; a rerun would have kept hiding it |
| One credential form (`/mfa`) lacked an explicit `method="post"` | The same review, by enumerating every form | `docs/security/final-review-fixes-evidence.md`, item 4 | The evidence calls it "invariant-pinning only"; no live leak existed. A systematic enumeration found a non-compliant form that no behaviour test would have caught |
| 21 evidence artifacts cited by seven evidence documents do not exist | A cross-check of every cited `.local/` path | `docs/security/evidence-artifact-gaps.md` | A traceability finding about the record, not about the code. #31 is the ticket that re-records them, marked as captured later |

**What the interim record can support, and what it cannot.** It supports a single claim: in this project, manual review found logic, lifecycle and configuration defects that the test suites did not, and those defects were not of a kind a test written against the implementation would discover. It cannot support any claim about the relative detection rate of the planned tools, any severity count, or any statement that the application is free of such defects.

## 5. How the choices meet the risks

| Choice | Risks | What it gives | What remains |
| --- | --- | --- | --- |
| NIST SP 800-39 and 800-30 with a local scale | All 26 | A repeatable structure; visible dependencies between non-critical and critical workloads | A coarse scale that cannot order 21 High risks; no privacy-risk method; ratings of low confidence |
| Ordinal rather than quantified scoring | All 26 | No false precision from invented loss figures | No cost-benefit support; N5 uses cost bands instead |
| Static, dynamic, dependency and secret scanning (planned) | R05, R06, R09, parts of R02, R04, R07, R10 | Cheap, repeatable coverage of known patterns and advisories | Design and authorization flaws; infrastructure, governance and human risks |
| Manual code review (planned) | R02, R03, R13, R14 and others | Logic, concurrency and access-control defects; the only approach with a record of finding such defects here | Reviewer independence; cost |
| Exercises and restore drills (could-have and should-have) | R08, R13, R14, R18, R22 | Evidence about people and procedures | Real participants and a real restore |

## 6. Questions for the author to decide

1. Which label do you use for the scoring in the report: "semi-quantitative scale used ordinally", or "qualitative"? Either is defensible if you say why; SP 800-30 would class a numeric 1-5 scale as semi-quantitative.
2. Do you read the licensed ISO/IEC 27005 text and the OCTAVE Allegro report, or state in the report that the alternatives were judged on catalogue and abstract information only? This draft assumes the latter.
3. How do you order the 21 High risks in the mitigation plan, given that the scores cannot? The register has no tiebreak rule.
4. Do you keep the interim record in the report as a labelled illustration of manual review, or leave it out until #31 supplies real tool results? It is honest and thin.
