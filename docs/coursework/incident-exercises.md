# Incident and recovery exercises

**Ticket:** GitHub #34. **Date:** 5 December 2026. **Participants:** the author, playing every role. No independent person took part, so these exercises test the procedures and the software, not a team's response. Synthetic data only.

The brief amendment on #34 asks for two tabletop exercises and one live drill. This record has three tabletops: account takeover through recovery, a personal-data breach and ransomware. The live part reuses the restore rehearsal of 1 December 2026 instead of wiping the demo server, which is shared with other work.

## Exercise A: account takeover through recovery social engineering

**Scenario.** A caller tells student support they are Simpsons Synthetic student 94, that their phone was stolen and that they need their account back before an exam. The caller knows the student's email address and course.

**Risks.** R13 (social engineering of recovery), R01 (account takeover).

| Time | Event | What Aegis does | Decision |
| --- | --- | --- | --- |
| T+0 | Caller asks support for a reset | The support officer has no "reset" button. The only action is "Record known-person verification", which takes a verification method and a channel already on record. The form refuses free text, documents and extra fields. | Support refuses to record a telephone call from an unknown number. The policy allows only a callback to a number already on record, or an in-person check. |
| T+5 min | Support calls back the number on record | The real student answers and has not lost a phone. | Support does not record a verification. The attempt is reported to the security officer. |
| T+10 min | Variant: the caller targets a security officer's account | Aegis marks the target as privileged. A recorded request is held until a designated authority, who must be a different person from the requester and the target, approves it. | The designated authority refuses. The request stays held and is audited. |
| T+15 min | Variant: support is fooled and records a verification | The account goes on recovery hold: sessions, factors and recovery codes end. A single-use, expiring link goes to the email on record, not to the caller. | The attacker cannot finish without the student's mailbox. The student receives an unexpected recovery email and reports it. |

**What worked.** The recovery link goes only to the address on record, so fooling support is not enough. Privileged accounts need a second person.

**Gaps.** The defence depends on the student's mailbox; if the mailbox is also compromised, the attacker wins. Aegis has no "this wasn't me" link in the recovery email, so the student must call support. A suspended account has no restore path in Aegis, so a wrong suspension needs an administrative process outside the system.

**Actions.** Add a "this wasn't me" link that cancels the recovery and alerts the security officer. Train support staff on callback-only verification. Both are entered against R13 in the register.

## Exercise B: personal-data breach and notification

This exercise uses a real event from the project, finding F31-07 in `docs/security/assessment-findings.md`.

**Scenario.** On 28 November 2026 the Shannon pentest tool logged the password and TOTP secret of one synthetic demo account, `simpsons-student-061`. The values reached a local git commit and the model service Shannon ran on. In the exercise, treat the account as a real student.

**Risks.** R11 (rights and lawful processing), R21 (FERPA disclosure), R09 (secret compromise).

| Time | Event | Decision and evidence |
| --- | --- | --- |
| Day 0 | Credential logged by the testing tool | Not yet detected. |
| Day 3, 1 December | Found during the #31 manual review | The breach clock starts at awareness, not at the leak. GDPR Article 33 gives 72 hours to notify the supervisory authority unless the breach is unlikely to result in a risk to the person. |
| Day 3 | Scope | Every Shannon workspace and the commit were matched against all 500 demo credentials. One account was exposed. The commit had not been pushed. |
| Day 4, 2 December | Containment | The commit was dropped. The account was suspended through the audited lifecycle API with reason `SECURITY_INCIDENT`; its sessions, factors and recovery codes ended. The leaked password and a code from the leaked secret both got `403` afterwards. |
| Day 4 | Assessment | One account's sign-in secrets reached a third-party processor. With a real student this is a personal-data breach. The account could read the student's grades and feedback, so the risk to the person is real. The DPO would notify the supervisory authority within 72 hours of awareness, by 4 December, and record it in the breach log. |
| Day 4 | The student | GDPR Article 34 requires telling the person when the risk is high. Here the account was suspended before any known misuse, so the DPO would judge the risk not high. A short notice is still good practice. |
| Day 4 | FERPA | FERPA has no federal notification deadline. The university must record the disclosure of education records under 34 CFR 99.32 and check state breach laws, which often set their own deadlines. |

**What worked.** Matching against the full credential set, rather than searching by pattern, gave a definite scope. Suspension ended every session at once.

**Gaps.** The leak came from a testing tool that sent data to an outside service. No data processing agreement covered that service. The suspended account cannot be restored, so a real student would need a new account.

**Actions.** Run testing tools only against accounts made for that run, and delete them afterwards. Require a processing agreement before any tool sends data to an outside service. Add a reinstatement workflow with two-person approval.

## Exercise C: ransomware and restore

**Scenario.** Ransomware encrypts the server's data volume. The attacker had root and tries to delete the backups.

**Risks.** R18 (ransomware reaches backups), R08 (host loss), R14 (restore brings back revoked access).

| Step | What exists | Result |
| --- | --- | --- |
| Detect | healthchecks.io heartbeats and UptimeRobot alert when the site or backup stops. | Detected within the 305-second monitoring interval. |
| Contain | Take the server offline at the provider console. | Stops spread. Sessions held only on that server die with it. |
| Backups | Daily restic snapshots in Backblaze B2, encrypted before upload. | **Gap:** B2 Object Lock is not enabled, so root on the server holds a key that can delete the snapshots. This is why R18 stays COMMON in the register. |
| Keys | The keyring and restic password are in a passphrase-protected recovery bundle held off the server. | The bundle was made and verified during #29. It must be regenerated so it carries the `record` and `signing` keys (#60). |
| Restore | `infra/release/restore-rehearsal.sh` restored the 1 December snapshot on the demo server. | All checks passed: hashes matched, 500 accounts were held, every session, factor and pending request ended. The data path took 3.6 minutes. |
| Reconcile | After restore, accounts stay held until reconciled, and erasures recorded after the backup are replayed. | Revoked access does not come back (R14). |

**What was not done.** No full restore onto a clean second machine. The project has no second machine, so the 4-hour RTO is not measured. The tooling and runbook exist for it (`docs/security/restore-evidence.md`).

**Actions.** Enable B2 Object Lock or move to pull-based backups the server cannot delete. Run the clean-host drill when a second machine is available. Regenerate the recovery bundle.

## Lessons

1. Each exercise ended on a gap outside the code: a mailbox, a processing agreement, immutable storage. The software controls held.
2. The same missing feature appeared twice: there is no way to reinstate a suspended account.
3. One person played every role. A real exercise needs the support officer, DPO and security officer in the room, with someone else keeping time.
