# Mitigation and infrastructure sources (APA 7)

**Ticket:** #40 (N5). **Verification date:** 16 November 2026. Primary vendor, regulator and government sources below support the recommendations, not implementation or compliance claims. The author should combine these entries with [scenario sources C01–C02](scenario-sources.md) and N4's NIST references in [risk assessment](risk-assessment.md) for the report bibliography, alphabetize it and apply APA hanging indentation there. Keys are repository citation aids, not part of an APA reference. For the same corporate author/year, assign APA a/b suffixes when assembling the final combined bibliography; keys avoid ambiguity in this draft.

A retrieval date is included for undated/changing documentation and pricing. Dates shown on dated pages are used below; no publication year is inferred from a copyright footer. No exact Contabo checkout, local hardware price, actual contract/region, jurisdiction, certification or approval is verified. Numerical storage/cost/time scenarios are explicitly derived assumptions in the recommendations.

## M01 — public storage price

Backblaze. (n.d.). _B2 cloud storage pricing_. Retrieved November 16, 2026, from https://www.backblaze.com/cloud-storage/pricing

**Verified:** the page advertises storage starting at US$6.95/TB/month, with separate egress/operation conditions. CI04's 0.1/1/3 TB illustrations multiply that storage rate only; they ignore allowances and exclude other charges. The page's comparison calculator identifies U.S. West rates; M02 separately states storage cost does not vary among its named regions. This is a public indication, not an EU-account quote or invoice. Recheck before purchase; avoid the older S19 allocation assumption as a measured size.

## M02 — region selection

Backblaze. (2026, November 13). _Where are the Backblaze cloud storage data centers_. https://www.backblaze.com/docs/cloud-storage-data-regions

**Verified:** EU Central stores in Amsterdam; region is chosen at account creation and cannot be changed for the existing account. The FAQ states storage cost does not change by region. This does not establish support/subprocessor residence, an actual account or GDPR transfer clearance.

## M03 — restricted service credentials

Backblaze. (2026, September 29). _Application keys_. https://www.backblaze.com/docs/cloud-storage-application-keys

**Verified:** standard application keys can restrict buckets, prefixes, capabilities and lifetime; the master key is broad. This supports least privilege, not a claim of SAML/OIDC support or tested restic compatibility. Exact capabilities/backend are an implementation decision to verify using synthetic denied-access cases.

## M04 — pilot light trade-off

Amazon Web Services. (n.d.). _Disaster recovery options in the cloud_. In _Disaster recovery of workloads on AWS: Recovery in the cloud_. Retrieved November 16, 2026, from https://docs.aws.amazon.com/whitepapers/latest/disaster-recovery-workloads-on-aws/disaster-recovery-options-in-the-cloud.html

**Verified:** the pilot-light section describes minimal standing core resources and inactive application capacity that needs activation; it also stresses testing and data-corruption recovery. BC02 adapts the pattern to the brief: no continuously readable database before disaster. AWS is a design-reference author, not a selected/purchased recovery provider. No advertised recovery time is adopted as a result for Simpsons University.

## M05 — responsibility boundary

Amazon Web Services. (n.d.). _Shared responsibility model_. Retrieved November 16, 2026, from https://aws.amazon.com/compliance/shared-responsibility-model/

**Verified:** provider infrastructure versus customer guest OS, patches, applications and access/firewall configuration; responsibilities vary with service. CI02's university/provider matrix is a proposed application of that model. It does not assert actual Contabo/B2 contract contents or inherited certification.

## M06 — international transfers and remote access

European Data Protection Board. (2023, February 14). _Guidelines 05/2021 on the interplay between the application of Article 3 and the provisions on international transfers as per Chapter V of the GDPR_ (Version 2.0). https://www.edpb.europa.eu/system/files/documents/2023-02/edpb_guidelines_05-2021_interplay_between_the_application_of_art3-chapter_v_of_the_gdpr_v2_en_0.pdf

**Verified:** executive summary/section 2's three cumulative transfer criteria, section 3's consequences and Example 11's third-country processor remote support access. This supports flow-specific review rather than treating EU storage as sufficient. No actual transfer mechanism, adequacy decision or legal permission is asserted for Simpsons University.

## M07 — Docker network filtering

Docker. (n.d.). _Packet filtering and firewalls_. Retrieved November 16, 2026, from https://docs.docker.com/engine/network/packet-filtering-firewalls/

**Verified:** Linux Docker networking creates firewall rules, and published traffic can bypass the expected UFW path. DC01 therefore requires inspecting effective provider/host/container paths and probing both IP families. A configuration file or UFW status alone is not an exposure test.

## M08 — Object Lock limits

Backblaze. (2023, November 22). _Object lock_. https://www.backblaze.com/docs/cloud-storage-object-lock

**Verified:** retention prevents alteration/deletion; governance settings can be overridden by appropriate capabilities, while compliance retention cannot be removed and can be extended. Bucket enablement alone does not protect all files automatically. BC01 does not promise WORM or recommend enabling irreversible settings before retention, pruning, permissions and restore compatibility are reviewed/tested.

## M09 — restic retention mechanics

The restic authors. (n.d.). _Removing backup snapshots_. In _restic documentation_ (Version 0.19.1). Retrieved November 16, 2026, from https://restic.readthedocs.io/en/stable/060_forget.html

**Verified:** `forget` removes snapshot references and `prune` reclaims no-longer-referenced data; pruning locks the repository and needs planning/checks. This supports an expiry/pruning verification requirement, not a claim that a 30-snapshot policy meets a strict 30-day ceiling or that Object Lock and restic have been integrated.

## M10 — Contabo verification gap

Contabo. (n.d.). _Cloud service and infrastructure pricing_. https://contabo.com/en/pricing/

**Retrieval attempted November 16, 2026:** direct retrieval returned HTTP 403. Search-indexed vendor snippets showed the product class but inconsistent currency/term presentation, so no price from those snippets is quoted. The demo product/one-month term/specification is a recorded project decision (BR05), not a freshly verified checkout. The owner must confirm actual stock, EU region, tax, setup/renewal total and term. This entry documents a gap, not a verified price source.

## M11 — ransomware isolation and recovery

National Cyber Security Centre. (2024, November 22). _Principles for ransomware-resistant on premises backups_. https://www.ncsc.gov.uk/collection/ransomware-resistant-backups/principles-for-ransomware-resistant-on-premises-backups

National Cyber Security Centre. (2024, November 22). _Principles for ransomware-resistant cloud backups_. https://www.ncsc.gov.uk/collection/ransomware-resistant-backups/principles-for-ransomware-resistant-cloud-backups

**Verified:** isolation/disconnected media, separate credentials, surviving earlier versions, protected recovery keys, independent access and alerts. BC01–BC03 apply those principles through a proposed offline surviving copy and current-access reconciliation; no resistance test or certification is claimed. The CISA ransomware-guide URL/PDF also attempted during research returned 403, so this accessible government guidance supplies the backup rationale instead.

## M12 — 3-2-1 terminology

Yev. (2024, May 23). _The 3-2-1 backup strategy of data protection_. Backblaze. https://www.backblaze.com/blog/the-3-2-1-backup-strategy/

**Verified:** three copies including the original, two different media/devices and one off-site. This is the vendor's own explanatory article, not a formal standard, SLA or proof of ransomware resistance. BC01 adds isolation and verification rather than treating copy count as sufficient.

## M13 — restic encryption and key metadata

The restic authors. (n.d.). _References: Design_. In _restic documentation_ (Version 0.19.1). Retrieved November 16, 2026, from https://restic.readthedocs.io/en/stable/100_references.html#design

**Verified:** encrypted/authenticated repository contents and pack/header design; the key files contain wrapped key material/metadata rather than an independently stored plaintext decryption key. CI01 requires testing transmitted metadata and client-side encryption with the actual backend/version; there is no implemented restic/B2 integration or measured deduplication ratio.

## Regulatory cross-check and source limits

C01's GDPR citation remains the authoritative legal reference. EUR-Lex returned a JavaScript anti-bot page on this run. The Publications Office XHTML copy at https://publications.europa.eu/resource/cellar/3e485e15-11bd-11e6-ba9a-01aa75ed71a1.0006.03/DOC_1 was retrieved directly and the Article 28 processor, Article 33 breach-awareness/notification and Articles 44–46 transfer provisions were re-read. The 72-hour reference is an assessment/notification requirement where applicable, measured from awareness, with the Article 33 risk exception and reasons for delay; it is not a generic recovery deadline or a universal deadline for notifying every student. Article 34 communication assessment remains separate. No state-specific rule is selected.

C02's §99.31(a)(1) outsourced-party direct-control/legitimate-interest and §99.32 covered-record/exception/retention provisions were cross-checked on the U.S. Department of Education's primary text at https://studentprivacy.ed.gov/ferpa . That page is a regulatory presentation; the existing C02 entry identifies eCFR as the canonical regulation. R26's proposed separate disclosure record is not a claim that every read needs a §99.32 entry or that generic audit's 90 days is the legal education-record period. Legal/retention decisions remain pending institutional review.

The proposed topology, thresholds, cost bands, physical controls, time allocations, named fictional risk owners, declaration/renewal policy and offline custody interpretation are design judgements, labelled as assumptions in the chapters. Primary sources verify cited capabilities/principles; they cannot verify Simpsons University's fictional facility, independent people, actual contracts, future provider configurations or unrun recovery/capacity tests.
