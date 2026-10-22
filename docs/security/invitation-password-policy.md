# Local invitation password policy — local approval only

Issue #5 implements this policy only inside the local, synthetic-data environment. On 22 October 2026, the user explicitly approved the documented candidate password policy, context words and pinned corpus for local synthetic use, accepted the issue #5 evidence and limitations, and authorized closing #5. This resolves the local policy decision for this slice; institutional approval under GAP-ASVS-01 remains separate. Neither this local approval nor implementation/tests establish the institution's approved policy or complete ASVS compliance.

## Exact input and work bounds

- Accept 15–128 Unicode code points and at most 512 UTF-8 bytes. Do not trim, normalize or truncate passwords. Permit spaces, non-ASCII text, paste and password-manager autofill. No composition requirements, periodic expiry or security questions.
- Reject case-insensitive occurrences of candidate context words `aegis`, `university` and `example.invalid`, plus exact matches in the local hash corpus. Case folding is used only for the context check, never hashing/verification. The corpus comparison is exact, not a claim that every casing or compromised password is known.
- Argon2id v19, 65,536 KiB memory, time cost 3, parallelism 1; salts come from the native library. Stored hashes carry parameters. `verifyAndUpgradePassword` verifies the exact password and returns a replacement for older parameters/algorithms; the future password-authentication slice must persist this replacement. Activation stores current parameters.
- At most two native hash/verify operations run per API process. Excess work fails immediately, without an unbounded queue. The supported local runner starts one API process; this is not a distributed quota. Bodies are limited to 16 KiB and validated strictly; passwords are bounded before hashing.
- PostgreSQL counters survive restarts: operator authorization 10 attempts per IP/15 minutes, invitations 20 per operator/15 minutes, activation 30 per IP and 10 per token digest/15 minutes. Counters saturate rather than overflow and reset atomically only after database expiry. Coarse IP quotas can deny legitimate users sharing an address; production capacity and anti-abuse work remain separate.

## Pinned local corpus

Source: `danielmiessler/SecLists`, commit `10a38f6cbe8ed6b89d55348756eff7486cd0f0ea`, file `Passwords/Common-Credentials/xato-net-10-million-passwords-1000000.txt`. This is a public common-password dataset, not a complete/live breach database. User passwords never leave the local API. The upstream MIT license is retained in `apps/api/data/SecLists-LICENSE`.

Verified source size: 8,557,632 bytes; Git blob SHA-1: `e5e73232c8f4f53edfe9c0fd699f415da8a336e3`; SHA-256: `424a3e03a17df0a2bc2b3ca749d81b04e79d59cb7aeec8876a5a3f308d0caf51`.

Selection: split UTF-8 lines, remove trailing CR, select the first 10,000 ranked entries plus every entry meeting the 15–128-code-point/512-byte bounds, append explicit regression value `password123456789`, deduplicate preserving order, and SHA-256 each exact value into lowercase hex with a final newline. The source contributes 10,908 distinct length/byte-matching entries, exceeding the 3,000 coverage target for that bound. Context-word rejection remains an independent check. The result has 20,906 hashes and SHA-256 `f63aed42b424b11e81f847eeabf90408d1f42c8159c3cb303beed3585fdac2b8`.

Download that exact upstream revision to an ignored path, then reconstruct and compare without printing corpus values:

```sh
curl --fail --location 'https://raw.githubusercontent.com/danielmiessler/SecLists/10a38f6cbe8ed6b89d55348756eff7486cd0f0ea/Passwords/Common-Credentials/xato-net-10-million-passwords-1000000.txt' --output .local/common-passwords.txt
node scripts/check-password-corpus.mjs .local/common-passwords.txt
pnpm --filter @aegis/api benchmark:passwords
```

The API verifies the checked-in corpus digest at startup and fails closed on missing/changed content. Updates require pinned provenance/coverage, digest updates, regression tests and review; runtime networking or fallback to a smaller list is not implemented.

## Measured candidate cost

Author-agent measurement, 22 October 2026, Darwin arm64, Node v24.19.0, native argon2 0.45.1: five sequential hashes took 124, 118, 118, 118 and 118 ms; two concurrent hashes took 132 ms, with a third request rejected. Whole-process peak RSS was 219,824 KiB, not per-hash memory. Source: ignored `.local/issue-5-password-benchmark.log`, produced by the checked-in script using generated synthetic values without secret output.

Pinned-toolchain recheck on the same date with Node v24.22.0: sequential 121, 119, 117, 118 and 120 ms; two concurrent 134 ms; third rejected; peak RSS 219,840 KiB. Artifact: `.local/issue-5-password-benchmark-pinned.log`. The Node distribution SHA-256 and pnpm package metadata integrity were checked before use; repository engine pins were not relaxed for the final run.

This 64-MiB/three-pass candidate leaves bounded local interactive latency. It is not a production-load benchmark, memory-hardness proof or production-host approval. Rebenchmark on the chosen host and after dependency/parameter changes; do not automatically lower costs under load.
