# Adopt the 2026/27 brief's Simpsons University scenario

The coursework brief changed after the Milestone-1 proposal (20 October 2026) was submitted. The new brief places the work at Simpsons University, makes GDPR and FERPA compliance mandatory, and frames the infrastructure as an expanding on-prem data center with cloud used only for non-critical workloads. Aegis LMS is therefore Simpsons University's LMS, GDPR and FERPA (plus state-specific privacy laws) are the compliance baseline, and Aegis LMS is treated as a critical workload in the on-prem data center. This replaces the proposal's fictional Egyptian university, its Egypt PDPL baseline and the section 11.3 statement that GDPR and FERPA would not be asserted. It also replaces the single VPS as the target architecture. Where the brief and the proposal conflict, the brief wins, and the report states each change openly rather than silently rewriting the submitted proposal.

## Consequences

- The proposal's single-VPS and no-HA design stops being the recommended architecture. Business-continuity recommendations for the data center address it, while any VPS the author runs is only the demo environment.
- The Arabic-and-English notices already implemented stay as a feature, but no Egyptian legal requirement drives them any more.
- The proposal's controls (VPN-only administration, encrypted volumes, WAF, off-host encrypted backups) carry over as data-center design rather than being discarded.
