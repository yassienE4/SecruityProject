# Scenario baseline sources (APA 7)

Sources for [`scenario-baseline.md`](scenario-baseline.md), keyed `C01`, `C02` so the baseline can cite them as `[C01]`. This record exists so the report author can paste the reference list straight into the report's APA 7th edition bibliography. It is separate from `docs/sources.md`, whose `S01`-`S20` keys cover the proposal's engineering and Egyptian-privacy research and are not reused here.

**Retrieved:** 16 November 2026. Every provision the baseline paraphrases was read in the primary text named below. A summary from memory or a secondary site was not accepted for any article or section number. The baseline claims no certification, and nothing here is legal advice.

`scripts/check-scenario-baseline.mjs` checks that every `[Cnn]` key cited in the baseline has a heading below. It does not check the reference text.

## C01

European Parliament and Council of the European Union. (2016). _Regulation (EU) 2016/679 of the European Parliament and of the Council of 27 April 2016 on the protection of natural persons with regard to the processing of personal data and on the free movement of such data, and repealing Directive 95/46/EC (General Data Protection Regulation)_. Official Journal of the European Union, L 119. https://eur-lex.europa.eu/eli/reg/2016/679/oj

**Provisions relied on:** Art. 4(7) controller, 4(8) processor, 4(12) personal data breach; Art. 5(1)(a)-(f) and 5(2) principles and accountability; Art. 6(1)(a)-(f) lawful bases; Art. 12-23 data-subject rights (Art. 12(3): one month, extendable by two further months); Art. 24, 25, 26, 28, 30, 32, 33, 34, 35, 37; Art. 44-49 transfers.

**Retrieval note.** The EUR-Lex address above is the citation address. EUR-Lex returned an empty page to the automated client that fetched the text. The Official Journal L 119 text (4 May 2016, first page L 119/1) was read from the Publications Office copy at https://publications.europa.eu/resource/cellar/3e485e15-11bd-11e6-ba9a-01aa75ed71a1.0006.03/DOC_1, and article titles and quoted wording were checked there. The report author should open the EUR-Lex address once and confirm it before submission. The last page of the Official Journal range was not verified, so the entry gives no page range; add the range from the EUR-Lex PDF.

## C02

U.S. Department of Education. (n.d.). _Family educational rights and privacy_ (34 C.F.R. pt. 99). Electronic Code of Federal Regulations. https://www.ecfr.gov/current/title-34/subtitle-A/part-99

**Provisions relied on:** 34 C.F.R. § 99.3 (definitions of _education records_, _directory information_, _eligible student_); § 99.5 (rights of students); § 99.7 (annual notification); § 99.10 (inspect and review; 45 days); § 99.20-99.22 (amendment and hearing); § 99.30 (prior written consent); § 99.31(a)(1) (school officials, including outsourced parties, and the "reasonable methods" access limit); § 99.32 (record of requests and disclosures); § 99.33 (redisclosure); § 99.37 (directory information); § 99.61 (conflict with State or local law).

**Retrieval note.** The text was fetched through the eCFR API, requesting the version dated 1 November 2026, on 16 November 2026. The eCFR web page redirected the automated client to an interstitial and could not be read directly. Its section list (§§ 99.1-99.67 and Appendix A) was checked for the existence and title of every section the baseline cites. The statute behind the regulations, 20 U.S.C. § 1232g, appears here only as the authority line printed in 34 C.F.R. § 99.3 (20 U.S.C. 1232g(d)). It was not retrieved as a separate source, so the baseline cites the regulation and not the statute.

## Sources deliberately not recorded

- **State-specific privacy statutes.** The brief names "applicable state-specific privacy laws" but gives no state, and Simpsons University's location is not stated. No state statute is cited, because choosing one would invent a jurisdiction. See "State-specific privacy laws" in the baseline.
- **Regulator guidance and case law** (for example supervisory-authority guidance on breach notification or on transfers). Not retrieved for this baseline, so not cited. The report author may add guidance after reading it.
- **Egyptian PDPL material** (`docs/sources.md` S20). Superseded by [ADR 0001](../adr/0001-adopt-simpsons-university-scenario.md).
