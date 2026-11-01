# Coursework

The KH6000CMD 2026/27 assessment scenario that Aegis LMS is built and evaluated within: the institution, its infrastructure, and the risk vocabulary the report, register and presentation share.

## Scenario

**Simpsons University**:
The fictional mid-sized university, set by the brief, that owns and operates Aegis LMS. Its location is not stated.
_Avoid_: fictional Egyptian university, the institution (when Simpsons is meant)

**Aegis LMS**:
The web application built for the coursework; Simpsons University's electronic learning management system.
_Avoid_: the app, the platform, the system (when Aegis LMS specifically is meant)

**CISO**:
The role the author writes the report as: Simpsons University's Chief Information Security Officer.

**Compliance baseline**:
The regulations the brief declares mandatory for Simpsons University: GDPR, FERPA and applicable state-specific privacy laws. Designing against the baseline is not a certification of compliance.
_Avoid_: applicable law (when the brief's mandate is meant)

## Infrastructure

**On-prem data center**:
Simpsons University's own facility (servers, storage, network devices, backup systems) that is being expanded.
_Avoid_: the server, the VPS

**Critical workload**:
A workload that processes sensitive student or staff data, or whose loss stops teaching and assessment. It stays in the on-prem data center, except at the recovery site after a declared disaster. Aegis LMS is a critical workload.

**Non-critical workload**:
A workload the brief allows to move to cloud services because it holds no sensitive data in readable form, or its loss does not stop teaching and assessment.

**Recovery site**:
A minimal standby copy of the critical workloads (a "pilot light") in an EU cloud region. It runs Aegis LMS only after a disaster is formally declared and for a limited time; it is the one documented exception to keeping critical workloads on-prem.
_Avoid_: DR site, failover cloud, backup site

**Encrypted backup copy**:
An off-site backup encrypted before it leaves the data center, with keys held on-prem. It counts as a non-critical workload because the cloud only ever holds ciphertext.

**Scenario production**:
The architecture the report recommends for Simpsons University.
_Avoid_: deployment (unqualified)

**Demo environment**:
Where the author's build actually runs for demonstration and security testing: a single Contabo VPS standing in for one data-center host. Its limits are reported, not presented as scenario production.
_Avoid_: production, live system

## Risk

**Risk register**:
The standalone deliverable listing each risk with its asset, threat, vulnerability, likelihood, impact, score, severity band, treatment and residual rating.
_Avoid_: risk list, risk log

**Severity band**:
One of Low (1–4), Medium (5–9), High (10–16) or Critical (17–25) on the local 5×5 matrix.
_Avoid_: Moderate

**Treatment plan**:
The per-risk statement of the chosen response (mitigate, avoid, transfer or accept), its controls, owner and priority.

**Risk owner**:
A named fictional Simpsons University role (for example Head of IT Infrastructure or Data Protection Officer) accountable for a risk's treatment. It is a scenario role, not a real appointment.
_Avoid_: accountable person, duty label
_Avoid_: action plan, remediation list

**Mitigation plan**:
The report chapter that sets out how Critical, High and Medium risks are reduced.

**Disclosed limitation**:
A proposal commitment or control that was not delivered or not verified, stated openly in the report with its reason.
_Avoid_: descoped, dropped, out of scope (for promised items)
