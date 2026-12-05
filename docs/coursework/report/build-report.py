"""Build the Security Evaluation Report from the professor's template.

Usage: python build-report.py TEMPLATE.docx FIGURE_DIR ACCOUNTS_TABLE.md OUTPUT.docx

The template's cover, title block and formatting are kept. Its instruction box
and bracketed prompts are replaced by the content below. Body text is written to
fit about 2,000 words; tables, figures, code, references and appendices are
outside that count.
"""

import copy
import importlib.util
import pathlib
import re
import sys

import docx
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Inches, Pt, RGBColor

template, figures, accounts_md, output = sys.argv[1:5]
here = pathlib.Path(__file__).parent
spec = importlib.util.spec_from_file_location("register", here.parent / "register-data.py")
register = importlib.util.module_from_spec(spec)
spec.loader.exec_module(register)

NAVY, BLUE, GREY, INK = "0F2C59", "0066B2", "5A6577", "1F2937"
TEXT_WIDTH = 9648  # dxa, the template's table width

d = docx.Document(template)
body = d.element.body
children = list(body.iterchildren())
# Keep the title block (0 to 2) and the cover table (5); drop the instruction
# box (3) and everything after the cover table except the section properties.
cover = children[5]
for el in children[3:]:
    if el is cover or el.tag == qn("w:sectPr"):
        continue
    body.remove(el)
sect = body.find(qn("w:sectPr"))

COVER = {
    "Student Full Name": "[Enter Full Name]",
    "Student ID & Cohort": "[Enter Student ID] | [Sept / Jan / May Cohort]",
    "Submission Date": "[DD / MM / 2026] (Due: Dec 13th, 2026 via Moodle)",
    "Code Repository / Archive": "aegis-lms-code.zip (attached). Live demo: https://aegis.194-163-179-150.sslip.io",
}
for row in docx.table.Table(cover, d).rows:
    label = row.cells[0].text.strip()
    if label in COVER:
        cell = row.cells[1]
        runs = cell.paragraphs[0].runs
        runs[0].text = COVER[label]
        for r in runs[1:]:
            r.text = ""


def add(el):
    sect.addprevious(el)
    return el


def para(style=None):
    p = d.add_paragraph(style=style)
    body.remove(p._p)
    add(p._p)
    return p


def run(p, text, bold=False, italic=False, color=None, size=None, font=None):
    r = p.add_run(text)
    r.bold, r.italic = bold or None, italic or None
    if color:
        r.font.color.rgb = RGBColor.from_string(color)
    if size:
        r.font.size = Pt(size)
    if font:
        r.font.name = font
        r._r.get_or_add_rPr().get_or_add_rFonts().set(qn("w:eastAsia"), font)
    return r


def spacing(p, before=None, after=None, keep=False):
    pf = p.paragraph_format
    if before is not None:
        pf.space_before = Pt(before / 20)
    if after is not None:
        pf.space_after = Pt(after / 20)
    if keep:
        pf.keep_with_next = True


def h1(text, aligned=None):
    p = para()
    spacing(p, before=280, keep=True)
    pPr = p._p.get_or_add_pPr()
    bdr = OxmlElement("w:pBdr")
    bottom = OxmlElement("w:bottom")
    for k, v in (("w:val", "single"), ("w:sz", "8"), ("w:space", "4"), ("w:color", BLUE)):
        bottom.set(qn(k), v)
    bdr.append(bottom)
    pPr.append(bdr)
    run(p, text, bold=True, color=NAVY, size=14)
    if aligned:
        a = para()
        spacing(a, after=80, keep=True)
        run(a, aligned, italic=True, color=BLUE, size=9.5)


def h2(text):
    p = para()
    spacing(p, before=200, after=60, keep=True)
    run(p, text, bold=True, color=BLUE, size=11.5)


def text(t):
    p = para()
    spacing(p, after=100)
    inline(p, t)
    return p


def inline(p, t):
    # **bold** and `code` spans
    for part in re.split(r"(\*\*[^*]+\*\*|`[^`]+`)", t):
        if part.startswith("**"):
            run(p, part[2:-2], bold=True)
        elif part.startswith("`"):
            run(p, part[1:-1], font="Consolas", size=9.5)
        elif part:
            run(p, part)


def bullet(label, t=None):
    p = para("List Bullet")
    spacing(p, after=80)
    if t is None:
        inline(p, label)
    else:
        run(p, f"{label}: ", bold=True)
        inline(p, t)


def cell_fill(cell, fill):
    tcPr = cell._tc.get_or_add_tcPr()
    shd = OxmlElement("w:shd")
    shd.set(qn("w:val"), "clear")
    shd.set(qn("w:color"), "auto")
    shd.set(qn("w:fill"), fill)
    tcPr.append(shd)



def fix_widths(t, widths):
    tblPr = t._tbl.tblPr
    w = tblPr.find(qn("w:tblW"))
    if w is None:
        w = OxmlElement("w:tblW")
        tblPr.append(w)
    w.set(qn("w:w"), str(sum(widths)))
    w.set(qn("w:type"), "dxa")
    layout = OxmlElement("w:tblLayout")
    layout.set(qn("w:type"), "fixed")
    tblPr.append(layout)
    grid = t._tbl.tblGrid
    for gc, width in zip(grid.findall(qn("w:gridCol")), widths):
        gc.set(qn("w:w"), str(width))
    for row in t.rows:
        for c, width in zip(row.cells, widths):
            c.width = docx.shared.Twips(width)


def table(headers, rows, widths, size=8.5, fills=None):
    total = sum(widths)
    widths = [round(w * TEXT_WIDTH / total) for w in widths]
    t = d.add_table(rows=1 + len(rows), cols=len(headers))
    body.remove(t._tbl)
    add(t._tbl)
    tblPr = t._tbl.tblPr
    jc = OxmlElement("w:jc")
    jc.set(qn("w:val"), "center")
    tblPr.append(jc)
    borders = OxmlElement("w:tblBorders")
    for side in ("top", "bottom", "insideH", "insideV", "left", "right"):
        b = OxmlElement(f"w:{side}")
        for k, v in (("w:val", "single"), ("w:sz", "4"), ("w:space", "0"), ("w:color", "CBD5E1")):
            b.set(qn(k), v)
        borders.append(b)
    tblPr.append(borders)
    for i, row in enumerate([headers] + rows):
        tr = t.rows[i]
        if i == 0:
            trPr = tr._tr.get_or_add_trPr()
            h = OxmlElement("w:tblHeader")
            trPr.append(h)
        for j, value in enumerate(row):
            c = tr.cells[j]
            c.width = docx.shared.Twips(widths[j])
            p = c.paragraphs[0]
            p.paragraph_format.space_after = Pt(0)
            if i == 0:
                cell_fill(c, NAVY)
                run(p, str(value), bold=True, color="FFFFFF", size=size)
            else:
                if fills and (i - 1, j) in fills:
                    bg, fg = fills[(i - 1, j)]
                    cell_fill(c, bg)
                    run(p, str(value), bold=True, color=fg, size=size)
                else:
                    for part in re.split(r"(`[^`]+`)", str(value)):
                        if part.startswith("`"):
                            run(p, part[1:-1], font="Consolas", size=size - 0.5)
                        elif part:
                            run(p, part, size=size)
    fix_widths(t, widths)
    gap = para()
    spacing(gap, after=60)
    return t


def caption(t):
    p = para()
    spacing(p, after=160)
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    run(p, t, italic=True, color=GREY, size=9)


def figure(name, t, width=6.7):
    p = para()
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    spacing(p, before=60, after=40, keep=True)
    p.add_run().add_picture(str(pathlib.Path(figures) / name), width=Inches(width))
    caption(t)


def code(t, source):
    tb = d.add_table(rows=1, cols=1)
    body.remove(tb._tbl)
    add(tb._tbl)
    c = tb.rows[0].cells[0]
    c.width = docx.shared.Twips(TEXT_WIDTH)
    cell_fill(c, "F3F5F8")
    fix_widths(tb, [TEXT_WIDTH])
    first = True
    for line in t.strip("\n").split("\n"):
        p = c.paragraphs[0] if first else c.add_paragraph()
        first = False
        p.paragraph_format.space_after = Pt(0)
        run(p, line if line else " ", font="Consolas", size=8, color=INK)
    caption(source)


def band(score):
    return ("Low", "92D050", "000000") if score <= 4 else ("Medium", "FFFF00", "000000") if score <= 9 else ("High", "FF6600", "000000") if score <= 16 else ("Critical", "C00000", "FFFFFF")


# ---------------------------------------------------------------- content

h1("Executive Summary")
bullet("Context & Objective", "Simpsons University's student data is growing fast and its on-premises data center is close to the limit of its 1 TB storage array. The university is moving to an electronic learning management system. As CISO, I assessed the risks of that move, designed the controls for the data center and the cloud boundary, and built **Aegis LMS**, a working LMS with those controls, deployed on a demo server with synthetic data.")
bullet("Key Risk Findings", "I identified 26 risks. Four were critical before treatment: account takeover (R01), one student reading another's records (R02), storage exhaustion (R15) and ransomware reaching the backups (R18). After treatment and testing, the web application risks fall to Low or Medium. The highest remaining risks are backups that root on the server can still delete (score 15) and slow responses under load (score 12).")
bullet("Summary of Security Architecture & Controls", "The design splits the data center into DMZ, application, data and management zones behind a next-generation firewall, and keeps personal data on-premises. Only encrypted backups and non-personal monitoring go to EU cloud services. The application requires MFA for every account, hashes passwords with Argon2id, checks every request against the person's role, scope and course, and encrypts sensitive fields with AES-256-GCM. Testing with ZAP, Semgrep, Trivy, Gitleaks, a manual review and an AI-driven penetration test produced 16 findings. None of High or Critical severity remains open.")

h1("1. System Analysis & Regulatory Compliance Scope", "Aligned with MLO 2 & Scenario Background")
h2("1.1 Baseline Infrastructure & Asset Inventory")
bullet("On-Premises Data Center Assets", "The brief lists several servers with different configurations, a 1 TB storage array, routers, switches, firewalls and backup systems. I assumed a flat network, mixed server ages and an array about 90 percent full, because the brief describes rapid growth without new capacity. Each assumption is labelled in the scenario baseline in the code archive.")
bullet("Data Sensitivity Classification", "Table 1 rates each data class for confidentiality (C), integrity (I) and availability (A).")
table(["Data class", "Examples", "C", "I", "A", "Why"],
      [["Authentication data", "Password hashes, TOTP secrets, sessions", "High", "High", "Med", "Leads to every other record"],
       ["Academic records", "Grades, transcripts, feedback", "High", "High", "Med", "Official results; FERPA education records"],
       ["Student personal data", "Names, emails, enrollments", "High", "Med", "Med", "GDPR personal data"],
       ["Submissions", "Uploaded PDFs", "Med", "High", "High", "Must survive until marked; may carry malware"],
       ["Staff and admin records", "Roles, grants, audit log", "Med", "High", "Med", "Proves who did what"],
       ["Course content", "Materials, announcements", "Low", "Med", "High", "Needed for teaching, mostly not personal"]],
      [16, 26, 6, 6, 6, 40])
caption("Table 1. Data classification")
h2("1.2 Hybrid Cloud & LMS Migration Scope")
bullet("Workload Partitioning", "The LMS application, database, file store, virus scanner and identity services stay on-premises, because they hold readable personal data. Encrypted backup copies, uptime monitoring, DNS and the build pipeline move to the cloud, because they hold ciphertext or no personal data. A cloud recovery site is used only after a declared disaster.")
bullet("Budget & Operational Constraints", "Every component is open source. The demo runs on one EU virtual server, and backups and monitoring fit in free tiers, so the cloud side costs almost nothing. The expensive items are storage expansion and firewall hardware, which the roadmap schedules after the low-cost controls.")
h2("1.3 Regulatory & Legal Compliance Requirements")
bullet("GDPR Compliance", "Table 2 maps each principle to a control.")
table(["GDPR requirement", "Control in Aegis"],
      [["Art. 5(1)(c) data minimisation", "Recovery forms accept no free text or documents; reports are aggregate by default"],
       ["Art. 5(1)(e) storage limitation", "Retention jobs delete expired data on schedule"],
       ["Art. 15 and 20 access and portability", "Students download all their data as JSON"],
       ["Art. 17 erasure", "Erasure destroys a per-student key, so free-text feedback becomes unreadable"],
       ["Art. 32 security of processing", "MFA, encryption at rest and in transit, scoped access, tested backups"],
       ["Art. 33 breach notification within 72 hours", "Append-only audit, detection rules and alerts; breach exercise B in the code archive"]],
      [35, 65])
caption("Table 2. GDPR mapping")
bullet("FERPA & Privacy Laws", "FERPA (34 CFR Part 99) limits disclosure of education records to school officials with a legitimate educational interest. In Aegis, staff see only the courses they teach or administer. Identifiable reports need a separate permission. Every disclosure is audited, which supports the record of disclosures in 34 CFR 99.32. Students can inspect their own records and download a signed transcript. The brief names no US state, so I cite no state statute.")

h1("2. Comprehensive Risk Assessment (25% of Mark)", "Aligned with MLO 2 & Milestone 1")
h2("2.1 Risk Assessment Methodology")
bullet("Framework & Scoring Criteria", "I used NIST SP 800-30 Rev. 1 inside the NIST SP 800-39 cycle of frame, assess, respond and monitor. Likelihood and impact are each rated 1 to 5. The score is their product, banded Low (1 to 4), Medium (5 to 9), High (10 to 16) and Critical (17 to 25). I chose NIST over ISO/IEC 27005 because NIST's guide is free and gives worked threat and likelihood tables. OCTAVE Allegro suits workshops with many asset owners, which a one-person assessment cannot run. Multiplying two ordinal scales is coarse: a 4 by 4 and a 2 by 5 score close together but mean different things. I therefore rank risks by impact first when scores tie.")
h2("2.2 Threat & Vulnerability Identification")
bullet("On-Premises Infrastructure Risks", "The array will fill (R15). One flat network lets an attacker who reaches any device reach the database (R17). Old servers lack patches (R24). A single site has no defence against fire or flood (R16).")
bullet("Cloud Integration Risks", "A wrongly scoped bucket or key exposes data (R19). Each side may assume the other secures a service (R19, R23). Data may leave the EU without a transfer basis (R20). Backups in the cloud are only safe if an attacker on the server cannot delete them (R18).")
bullet("Web Application / LMS Risks", "Broken access control is the largest risk: a student changes an ID and reads another's grades (R02). Credential stuffing and phishing lead to takeover (R01). SQL injection (R06), cross-site scripting and session theft (R05), malicious uploads (R04) and grade tampering by insiders (R03, R22) follow.")
h2("2.3 Risk Register")
text("Table 3 lists all 26 risks with their inherent scores. Appendix A has the full register with controls, residual scores and the reason for each score.")
REG = {
    "R01": ("User accounts and sign-in", "GDPR Art. 32 breach; FERPA disclosure"),
    "R02": ("Student records API", "FERPA unauthorised disclosure; GDPR breach"),
    "R03": ("Gradebook", "Wrong official records; FERPA accuracy"),
    "R04": ("Uploads and scanner", "Malware spread; loss of availability"),
    "R05": ("Browser sessions", "GDPR breach through account misuse"),
    "R06": ("Student database", "Mass GDPR and FERPA breach"),
    "R07": ("Database and admin ports", "GDPR Art. 32 breach"),
    "R08": ("Server and backups", "Loss of availability; GDPR Art. 32(1)(c)"),
    "R09": ("Build pipeline", "Mass breach; integrity loss"),
    "R10": ("Audit log and keys", "GDPR Art. 5(2) accountability"),
    "R11": ("Personal data processing", "GDPR Arts. 6, 15 and 17"),
    "R12": ("Servers, queue, network", "Loss of availability"),
    "R13": ("Account recovery desk", "Account takeover; GDPR breach"),
    "R14": ("Restored backups", "Revoked access returns; GDPR Art. 17"),
    "R15": ("1 TB storage array", "Loss of availability"),
    "R16": ("Data center facility", "Loss of availability; GDPR Art. 32"),
    "R17": ("Routers, switches, firewalls", "Network breach; GDPR Art. 32"),
    "R18": ("Backup copies", "Loss of every copy; GDPR Art. 33"),
    "R19": ("Cloud storage and keys", "Cloud exposure; GDPR Art. 28"),
    "R20": ("Cloud services", "GDPR Chapter V transfers"),
    "R21": ("Education records", "FERPA 34 CFR 99.31 disclosure"),
    "R22": ("Administrator accounts", "Insider breach; grade integrity"),
    "R23": ("Cloud and email providers", "Loss of availability; GDPR Art. 28"),
    "R24": ("Legacy servers", "Exploited known flaws; GDPR Art. 32"),
    "R25": ("Security budget", "Weaker controls under every law"),
    "R26": ("Record retention", "GDPR Art. 5(1)(e); FERPA 99.32"),
}
rows, fills = [], {}
for i, r in enumerate(register.RISKS):
    score = r[4] * r[5]
    name, bg, fg = band(score)
    rows.append([r[0], REG[r[0]][0], r[2], REG[r[0]][1], r[5], r[4], score, name])
    fills[(i, 7)] = (bg, fg)
table(["Risk ID", "Asset / Component", "Threat & Vulnerability", "Regulatory Impact", "L (1-5)", "I (1-5)", "Score", "Severity"],
      rows, [864, 1656, 2664, 1584, 648, 648, 648, 936], size=8, fills=fills)
caption("Table 3. Risk register, inherent scores")
figure("heat.png", "Figure 1. Inherent and residual risk heat maps")

h1("3. Mitigation Plan & Hybrid Security Architecture (20% of Mark)", "Aligned with MLO 1, MLO 2, MLO 3 & Milestone 2")
h2("3.1 Risk Treatment Plan")
bullet("Prioritized Mitigation Roadmap", "Table 4 orders the work by risk and cost. Controls that cost little and remove Critical risks come first. Most of them are already built into Aegis.")
table(["When", "Risks", "Option", "Control", "Cost", "Why this order"],
      [["Done in the build", "R01 to R06, R09, R13, R21, R22", "Mitigate", "MFA, Argon2id, scoped authorization, parameterized SQL, CSP and cookie hardening, file scanning, two-person grade and recovery approval", "Low: open source", "Removes the four highest web risks for staff time only"],
       ["0 to 3 months", "R18, R07, R12, R08, R14", "Mitigate", "B2 Object Lock; SSH only over WireGuard; profile the API and add an edge rate limit; clean-host restore drill", "Low to Medium", "R18 and R12 are the highest residual scores"],
       ["3 to 12 months", "R15, R17, R16, R24", "Mitigate, Avoid", "Expand storage to at least 2 TB usable; VLANs, NGFW and IDS/IPS; UPS and fire suppression; retire unsupported servers", "High", "Large purchases, planned into the budget cycle"],
       ["3 to 12 months", "R19, R20, R23", "Mitigate, Avoid, Transfer", "EU regions in every contract, SLAs with exit terms, infrastructure as code", "Medium", "Contracts renew yearly"],
       ["Before go-live", "R11, R26", "Mitigate", "Legal sign-off of lawful basis and retention periods", "Low", "Legal duty; tooling already built"],
       ["Ongoing", "R25", "Accept", "Yearly review of the security budget against this register", "Low", "Cannot be removed, only watched"]],
      [12, 14, 10, 34, 10, 20])
caption("Table 4. Treatment roadmap")
h2("3.2 Critical Evaluation of Cryptographic & Authentication Methods (MLO 1)")
bullet("Authentication & Access Control Evaluation", "Table 5 compares second factors. I made TOTP mandatory because it is free, works offline and needs no university identity provider. Its weakness is a real-time phishing relay, which can capture a code. WebAuthn passkeys bind the login to the site's origin, so a phishing site cannot use them. I added passkeys as an alternative second factor rather than the only one, because not every student owns a suitable device. Single sign-on through OpenID Connect would centralise accounts, but the university has no identity provider in scope, so it stays on the roadmap.")
table(["Option", "Resists phishing", "Cost and effort", "Decision"],
      [["Password only", "No", "None", "Rejected: one stolen password gives full access"],
       ["SMS code", "Weakly; SIM swap and interception", "Per-message charges", "Rejected"],
       ["TOTP app", "Partly; a relay can capture a code", "Free", "Chosen as the mandatory factor"],
       ["WebAuthn passkey", "Yes; bound to the origin", "Free on modern devices", "Offered as an alternative factor"],
       ["OIDC single sign-on", "Depends on the identity provider", "Needs a provider", "Roadmap"]],
      [20, 26, 22, 32])
caption("Table 5. Second-factor options")
text("For access control, plain RBAC cannot say \"only for your own course\". Full ABAC needs a policy engine that is hard to audit. Aegis uses a middle path: a role grants an action, the grant has a scope (university, department or course), and the query also checks a live relationship such as an enrollment or a teaching duty. The same check runs inside the SQL that reads the data, so there is no separate step to forget.")
bullet("Encryption & Key Management Evaluation", "Table 6 compares the main choices.")
table(["Use", "Chosen", "Alternative", "Reason"],
      [["Passwords", "Argon2id, 64 MiB, 3 passes", "bcrypt, PBKDF2", "Memory-hard, so GPU guessing costs more; bcrypt truncates at 72 bytes; PBKDF2 only if FIPS is required"],
       ["Fields at rest", "AES-256-GCM with bound associated data", "ChaCha20-Poly1305", "Equal strength; the server has AES hardware support, so ChaCha20 gives no speed gain"],
       ["Disk at rest", "LUKS2 volume", "Database TDE", "PostgreSQL has no built-in TDE; LUKS2 covers stolen disks, field encryption covers leaked dumps"],
       ["In transit", "TLS 1.2 and 1.3, AEAD suites, HSTS", "TLS 1.3 only", "1.3 only would lock out older clients for little gain"],
       ["Backups", "restic, encrypted before upload", "Provider-side encryption", "The provider never holds the key"],
       ["Session tokens", "Opaque server-side session in a `__Host-` cookie, bound to the device", "Short-lived RS256 or EdDSA JWT with refresh rotation", "Revoking a session is one database row, checked on every request; a JWT stays valid until it expires unless a deny list is added, which makes it stateful anyway. Device binding gives the stolen-token protection that DPoP would"]],
      [14, 26, 18, 42])
caption("Table 6. Cryptographic choices")
text("Keys live in a host keyring file readable only by the service account, one key per purpose (sessions, TOTP, mail, records, signing, backup, audit). Each ciphertext names its key version, so a key can rotate without re-encrypting everything at once. A passphrase-protected recovery bundle holds a copy off the server.")
h2("3.3 Data Center Expansion & Secure Cloud Integration (MLO 3)")
bullet("Network Segmentation & Perimeter Defense", "Figure 2 shows the target design. A next-generation firewall with IDS/IPS denies traffic between zones by default. Only the DMZ edge accepts internet traffic. Administrators reach the management zone through WireGuard. Backups and heartbeats leave through a site-to-site IPsec tunnel.")
figure("arch.png", "Figure 2. Network and security architecture")
bullet("Business Continuity & Disaster Recovery (BCDR)", "The recovery point objective is 24 hours and the recovery time objective is 4 hours. Backups follow 3-2-1: the live data, a local copy on the backup server and an encrypted off-site copy in Backblaze B2. Object Lock on the B2 bucket will make that copy immutable. After any restore, accounts stay held until sessions, tokens and erasures recorded after the backup are reconciled, so revoked access does not come back. A full failover moves to the cloud recovery site only after a formal disaster declaration.")

h1("4. Secure Web Application Design & Implementation (20% of Mark)", "Aligned with MLO 3, MLO 4 & Milestone 3")
h2("4.1 Application Overview & Technology Stack")
bullet("Framework & Core Functionalities", "Aegis uses Next.js 16 for the web front end, NestJS on Node.js 24 for the API, PostgreSQL 18 through Prisma, ClamAV for scanning, and Caddy with the Coraza WAF and the OWASP Core Rule Set at the edge. It runs in Docker. It has 12 roles, from student to security officer. Accounts are created by invitation, and each person sets a password and enrolls TOTP before first use. Each role sees its own menu. Students read materials, submit PDFs and see published grades. Staff draft, approve and publish grades. Security staff handle recovery, suspension and alerts.")
h2("4.2 Secure Application Architecture")
bullet("Data Flow & Trust Boundaries", "Figure 3 shows four trust boundaries. The API re-checks every request that crosses boundary 2, whatever the web page showed.")
figure("dfd.png", "Figure 3. Data flow diagram with trust boundaries")
h2("4.3 Implemented Security Controls (with Code Evidence)")
bullet("Authentication & Session Management", "Passwords must be 15 to 128 characters, with no composition rules, and are checked against a breached-password list, as NIST SP 800-63B advises. Repeated failures from one address are slowed, and 30 failures for one account from one address are refused. Sessions are opaque server-side records, not JWTs, so revoking one takes effect at once. They expire after 15 minutes idle or 8 hours in total. A session is bound to the browser family and network; a new network needs a fresh code.")
code("""export function sessionCookie(https: boolean) {
  return {
    name: https ? '__Host-aegis-session' : 'aegis.local-session',
    cookie: {
      secure: https,      // sent over HTTPS only
      httpOnly: true,     // invisible to page scripts
      path: '/',
      sameSite: 'strict', // never sent on cross-site requests
      maxAge: idleTimeout,
    },
  };
}""", "Code 1. Session cookie (apps/api/src/session-policy.ts)")
bullet("Authorization & Access Control", "Code 2 shows how a student's transcript is read. The query joins the student's own enrollment and filters on their person ID from the session, so changing an ID in the request cannot return another student's grades. Drafts never appear, because only rows in the published table are read.")
code("""FROM grade_publication publication
JOIN assignment course_assignment ON course_assignment.id = publication.assignment_id
JOIN enrollment own ON own.id = publication.enrollment_id
  AND own.person_id = ${actor.personId}::uuid  -- from the session, not the request
  AND own.status = 'ENROLLED'
WHERE publication.person_id = ${actor.personId}::uuid""", "Code 2. Ownership check inside the query (apps/api/src/grade.service.ts)")
bullet("Input Validation & Output Encoding", "Request bodies are checked against zod schemas before any service code runs. Queries use Prisma or tagged SQL templates, which send values as bound parameters, as in Code 2. React escapes all text, and the code uses no raw HTML injection. A per-request nonce CSP blocks injected scripts.")
code("""const policy = [
  "default-src 'self'",
  `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'`,
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
];""", "Code 3. Content Security Policy, abridged (apps/web/proxy.ts)")
bullet("Data Protection & Secrets Management", "TOTP secrets, grade feedback and correction reasons are encrypted with AES-256-GCM before they reach the database. The associated data binds each ciphertext to its field and record, so a ciphertext copied to another row fails to decrypt. Feedback uses a separate key for each student, which erasure destroys. The data volume is LUKS2-encrypted, and the API refuses to start on an unencrypted volume. Secrets are kept in the keyring file, never in git or the image.")
code("""function encrypt(material: Buffer, aad: Buffer, plaintext: string) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', material, nonce);
  cipher.setAAD(aad); // binds the ciphertext to its field and record
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString('base64');
}""", "Code 4. Field encryption (apps/api/src/record-crypto.ts)")

h1("5. Security Testing, Code Review & Evaluation (20% of Mark)", "Aligned with MLO 4 & Milestone 4")
h2("5.1 Security Testing Methodology")
bullet("SAST & DAST Approach", "I used several methods, because each finds different problems. Semgrep ran the TypeScript, security-audit and OWASP Top 10 rule packs over the source. I reviewed the code by hand against OWASP ASVS 5.0.0. pnpm audit and Trivy checked dependencies and container images, and Gitleaks checked the git history for secrets. OWASP ZAP ran a passive baseline scan and authenticated active scans as a student and as an instructor. Shannon, an AI-driven penetration testing tool, attacked the live demo with exploitation enabled. Underneath these, 462 unit tests and 401 integration tests run against a real PostgreSQL database, and browser tests drive each role through the real edge.")
h2("5.2 Vulnerability Scan & Code Review Results")
text("Table 7 lists the main findings, how each was fixed and how the fix was checked. Each code fix has a regression test that fails on the old code, and each fix was retested on the live demo or in the release pipeline.")
STATUS = {"Passed": ("92D050", "000000"), "Open (Low)": ("FFFF00", "000000"), "Open (Medium)": ("FF6600", "000000")}
tests = [
    ["T-01", "Pentest (Shannon)", "`POST /api/auth/password`", "30 failures from one address locked out every user behind it (F31-01)", "Failed", "Per-address limit now slows instead of refusing; hard limit per address and account", "Passed"],
    ["T-02", "Pentest (Shannon)", "Grade correction decision", "Approval accepted without a recent MFA check (F31-02)", "Failed", "Approve and reject need MFA within 5 minutes", "Passed"],
    ["T-03", "SCA (Trivy)", "Tools container image", "17 High CVEs in a bundled tar library (F31-12)", "Failed, release blocked", "Replaced with tar 8.0.5", "Passed"],
    ["T-04", "Secret scan (Gitleaks)", "Git history", "Demo credential logged by a test tool (F31-07)", "Failed", "Commit removed, account suspended", "Passed"],
    ["T-05", "Manual, live", "`http://…/api/*`", "API call over plain HTTP was redirected, not refused (F31-13)", "Failed", "Edge answers 400 for API paths", "Passed"],
    ["T-06", "Manual, ASVS", "Response headers", "No Cross-Origin-Opener-Policy (F31-14)", "Failed", "`same-origin` on every response", "Passed"],
    ["T-07", "Code review", "Throttle table", "Expired throttle rows never deleted (F31-04)", "Failed", "Retention job deletes them", "Passed"],
    ["T-08", "DAST (ZAP active)", "All pages, two roles", "SQL injection, XSS, path traversal, IDOR", "Passed", "None needed", "Passed"],
    ["T-09", "Manual abuse, live", "Submission upload", "PNG renamed to PDF, traversal name, missing CSRF token, 22 MiB body", "Refused: 400, 403, 403, 413", "None needed", "Passed"],
    ["T-10", "DAST (ZAP)", "CSP header", "`style-src 'unsafe-inline'` allowed (F31-08)", "Warning", "Accepted: scripts stay nonce-bound", "Open (Low)"],
    ["T-11", "Code review", "Account settings", "No self-service password change (F31-15)", "Failed", "Planned", "Open (Medium)"],
    ["T-12", "Load test (k6)", "Ordinary pages", "95th percentile response under 1 s", "Failed: 5.54 s", "Planned: profile the database pool", "Open (Medium)"],
    ["T-13", "Session hijack replay, live", "`GET /api/auth/session`", "Student's session cookie replayed from a different browser", "Refused: anonymous", "Device binding revokes the session, so the real browser is signed out too", "Passed"],
    ["T-14", "IDOR replay, live", "`GET /api/assignments/:id`", "Student requests another department's assignment by ID", "Own: 200; other: 403", "None needed: scope checked in the query", "Passed"],
    ["T-15", "Integrity, live", "Transcript verification", "One byte of a signed transcript PDF changed", "Original verified; changed copy refused", "None needed: Ed25519 signature", "Passed"],
]
tfills = {(i, 6): STATUS[r[6]] for i, r in enumerate(tests)}
table(["Test ID", "Test Type", "Target Endpoint / Module", "Vulnerability / Check", "Initial Result", "Remediation Applied", "Status"], tests, [7, 13, 15, 22, 12, 21, 10], size=8, fills=tfills)
caption("Table 7. Test results")
text("The results support using several methods. The scanners found configuration and dependency problems. The two logic flaws in authentication came only from the exploit-driven pentest, and the lifecycle flaws came from manual review. No single method found more than a third of the findings.")
text("Code 5 is the output of the live replay tests T-13 and T-14, run against the demo on 5 December 2026 with the synthetic student account. Figure 4 shows T-15 before and after the change.")
code("""# title truncated to 50 characters by the test script
sign-in factor 201
before: session in the signed-in browser (Chrome): 200 authenticated
IDOR: own course assignment: 200 Networks and Privacy: current individual PDF assig
IDOR: another department's assignment by ID: 403
replay: same cookie from Firefox: 200 anonymous
after: the original Chrome session: 200 anonymous""", "Code 5. Live replay test output")
figure("transcript-verify.png", "Figure 4. Transcript verification before (left) and after (right) changing one byte of the signed PDF", width=6.7)
figure("security-dashboard.png", "Figure 5. Security dashboard on the live demo: detection alerts, sign-in failures and denied requests", width=5.6)
h2("5.3 Residual Risk Analysis")
bullet("Post-Mitigation Risk Posture", "Table 8 lists the risks that stay High after treatment.")
table(["Risk", "Residual", "Why it stays", "Decision"],
      [["R18 Ransomware reaches backups", "15", "Root on the server can delete B2 snapshots", "Not accepted; Object Lock within 3 months"],
       ["R12 Resource exhaustion", "12", "p95 of 5.54 s under load; no global rate limit", "Not accepted; profile and add an edge limit"],
       ["R01, R07 to R10, R13, R14, R16, R22", "10 each", "Impact stays Critical; likelihood is down to Unlikely", "Accepted by each risk owner, reviewed yearly"]],
      [28, 10, 32, 30])
caption("Table 8. High residual risks")
text("Low risks remain that no control here removes: zero-day flaws in dependencies, phishing that relays a TOTP code, and insiders who misuse access they legitimately hold. The audit trail, detection rules and passkeys reduce but do not remove them.")

h1("6. Conclusion & Future Recommendations (15% of Mark)", "Aligned with Milestone 5")
bullet("Overall Security Evaluation", "The design keeps personal data on-premises and sends only ciphertext to the cloud, which meets GDPR's transfer and security duties at low cost. The application enforces FERPA's legitimate-interest rule in every query, not only in the menus, and testing confirmed it. The weak points are operational: immutable backups, capacity under load and a full restore on clean hardware. All three are named in the roadmap with owners. The demo runs on one server, so it shows the controls working, not the university's production capacity.")
bullet("Strategic Roadmap for Further Improvement", "In the first 3 months: B2 Object Lock, SSH through the VPN only, self-service password change, and a clean-host restore drill. From 3 to 12 months: storage expansion, network segmentation with IDS/IPS, and a SIEM fed by the existing Loki logs. After 12 months: single sign-on with passkeys as the default factor, Zero Trust access for staff, and ISO/IEC 27001 certification.")
h2("Decisions on deferred work")
text("**Clean-host restore drill.** The restore tooling and runbook exist and passed a rehearsal on the demo server, but the project had no second machine for a full restore, so the 4-hour RTO is not measured. **VPN-only SSH and a project domain.** WireGuard is installed and both changes are possible. I chose to keep SSH reachable and the provided hostname for the demo, because restricting SSH to a tunnel that had not been tested from a client risked locking out the only administrator during the assessment period. Both are recorded as residual risk R07.")
h2("Use of AI tools")
text("AI coding assistants (Claude Code and Codex) helped write and test the application code and draft parts of this report. Shannon, an AI penetration testing tool, was used for security testing. I directed the work, chose the controls, reviewed the outputs and checked every claim against the tests and evidence. I am responsible for the content.")

h1("References")
REFS = [
    "Biryukov, A., Dinu, D., Khovratovich, D. and Josefsson, S. (2021) Argon2 Memory-Hard Function for Password Hashing and Proof-of-Work Applications. RFC 9106. Internet Engineering Task Force. Available at: https://www.rfc-editor.org/info/rfc9106 (Accessed: 5 December 2026).",
    "Caralli, R.A., Stevens, J.F., Young, L.R. and Wilson, W.R. (2007) Introducing OCTAVE Allegro: Improving the Information Security Risk Assessment Process. CMU/SEI-2007-TR-012. Pittsburgh: Software Engineering Institute.",
    "Dworkin, M. (2007) Recommendation for Block Cipher Modes of Operation: Galois/Counter Mode (GCM) and GMAC. NIST SP 800-38D. Gaithersburg: National Institute of Standards and Technology.",
    "European Parliament and Council of the European Union (2016) Regulation (EU) 2016/679 (General Data Protection Regulation). Official Journal of the European Union, L 119, pp. 1-88.",
    "ISO/IEC (2022) ISO/IEC 27001:2022 Information Security, Cybersecurity and Privacy Protection: Information Security Management Systems: Requirements. Geneva: International Organization for Standardization.",
    "ISO/IEC (2022) ISO/IEC 27005:2022 Information Security, Cybersecurity and Privacy Protection: Guidance on Managing Information Security Risks. Geneva: International Organization for Standardization.",
    "Joint Task Force Transformation Initiative (2011) Managing Information Security Risk: Organization, Mission, and Information System View. NIST SP 800-39. Gaithersburg: National Institute of Standards and Technology.",
    "Joint Task Force Transformation Initiative (2012) Guide for Conducting Risk Assessments. NIST SP 800-30 Rev. 1. Gaithersburg: National Institute of Standards and Technology. Available at: https://doi.org/10.6028/NIST.SP.800-30r1 (Accessed: 5 December 2026).",
    "M'Raihi, D., Machani, S., Pei, M. and Rydell, J. (2011) TOTP: Time-Based One-Time Password Algorithm. RFC 6238. Internet Engineering Task Force. Available at: https://www.rfc-editor.org/info/rfc6238 (Accessed: 5 December 2026).",
    "OWASP Foundation (2025) OWASP Application Security Verification Standard 5.0.0. Available at: https://owasp.org/www-project-application-security-verification-standard/ (Accessed: 5 December 2026).",
    "OWASP Foundation (n.d.) Password Storage Cheat Sheet. Available at: https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html (Accessed: 5 December 2026).",
    "OWASP Foundation (n.d.) Session Management Cheat Sheet. Available at: https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html (Accessed: 5 December 2026).",
    "Scarfone, K., Souppaya, M., Cody, A. and Orebaugh, A. (2008) Technical Guide to Information Security Testing and Assessment. NIST SP 800-115. Gaithersburg: National Institute of Standards and Technology.",
    "Sheffer, Y., Saint-Andre, P. and Fossati, T. (2022) Recommendations for Secure Use of Transport Layer Security (TLS) and Datagram Transport Layer Security (DTLS). RFC 9325. Internet Engineering Task Force. Available at: https://www.rfc-editor.org/info/rfc9325 (Accessed: 5 December 2026).",
    "Swanson, M., Bowen, P., Phillips, A.W., Gallup, D. and Lynes, D. (2010) Contingency Planning Guide for Federal Information Systems. NIST SP 800-34 Rev. 1. Gaithersburg: National Institute of Standards and Technology.",
    "Temoshok, D., Fenton, J., Choong, Y.-Y., Lefkovitz, N., Regenscheid, A., Galluzzo, R. and Richer, J. (2025) Digital Identity Guidelines: Authentication and Authenticator Management. NIST SP 800-63B-4. Gaithersburg: National Institute of Standards and Technology.",
    "U.S. Department of Education (2024) Family Educational Rights and Privacy Act regulations, 34 CFR Part 99. Available at: https://www.ecfr.gov/current/title-34/subtitle-A/part-99 (Accessed: 5 December 2026).",
    "W3C (2026) Web Authentication: An API for Accessing Public Key Credentials, Level 3. W3C Recommendation. Available at: https://www.w3.org/TR/webauthn-3/ (Accessed: 5 December 2026).",
]
for ref in REFS:
    p = para()
    spacing(p, after=80)
    p.paragraph_format.left_indent = Inches(0.3)
    p.paragraph_format.first_line_indent = Inches(-0.3)
    run(p, ref, size=9.5)

h1("Appendices")
h2("Appendix A – Complete Risk Register & Treatment Plan")
text("The full register is the attached file `risk-register-and-treatment-plan.xlsx`, in the brief's template. It has all 26 risks with owners, controls, control mappings to ISO/IEC 27001:2022 Annex A and OWASP ASVS, status, inherent and residual scores, targets, the reason for each score, and inherent and residual heat maps.")
h2("Appendix B – Full Vulnerability Scan Logs & Hardening Configs")
text("The code archive holds the scan and test records: `docs/security/assessment-findings.md` (findings F31-01 to F31-16), `docs/security/assessment-evidence.md` (tool versions, targets and results), `docs/security/pentest/shannon-2026-11-28/` (the redacted pentest report) and `docs/security/capacity-evidence.md` (load test). Hardening configurations are `infra/release/Caddyfile` (edge, TLS, WAF and headers), `apps/web/proxy.ts` (CSP), `infra/host/` (encrypted volume and host units) and `.github/workflows/ci.yml` (release gates). Raw ZAP reports are available on request; they were kept outside the archive because they hold session details.")
h2("Appendix C – Web Application Source Code & Deployment Guide")
text("Directory structure of `aegis-lms-code.zip`:")
table(["Path", "Contents"],
      [["`apps/api`", "NestJS API and worker, Prisma schema and migrations, unit and integration tests"],
       ["`apps/web`", "Next.js web application and its proxy"],
       ["`infra/edge`, `infra/release`", "Caddy and Coraza edge, release images, deploy and backup scripts"],
       ["`infra/host`", "Encrypted volume and systemd units for the server"],
       ["`tests/browser`", "Playwright tests for each role"],
       ["`docs`", "Risk assessment, evaluations, security evidence and runbooks"]],
      [30, 70])
text("To run locally, install Node 24.22, pnpm 10.34 and Docker, then run:")
code("""pnpm install --frozen-lockfile
pnpm local:setup
pnpm local:up
pnpm db:generate
pnpm db:migrate
pnpm db:seed
pnpm edge:build
pnpm dev          # then open http://127.0.0.1:3000
pnpm test:integration && pnpm test:e2e""", "Code 6. Local setup")
text("`pnpm db:seed` creates the bootstrap accounts, and `AEGIS_SYNTHETIC_DEMO=1 pnpm db:seed:demo` creates the full synthetic dataset: 500 accounts in every role, two faculties, four departments and eight courses with materials, submissions and grades. The API is described in `docs/api/openapi.json`, which CI regenerates from the controllers and checks on every change.")
text("**Test credentials.** These synthetic accounts work on the live demo at https://aegis.194-163-179-150.sslip.io. Add the authenticator secret to an authenticator app as a time-based key, then sign in with the email and password and enter the six-digit code. Every account and record is made up. The spare students are for showing suspension and recovery, which cannot be undone.")
rows = []
for line in pathlib.Path(accounts_md).read_text().splitlines()[2:]:
    cells = [c.strip() for c in line.strip("|").split("|")]
    rows.append([cells[0], cells[1], cells[2], cells[3]])
table(["Role", "Email", "Password", "Authenticator secret"], rows, [20, 36, 24, 26], size=7.5)
caption("Table 9. Demo accounts")

h2("Appendix D – Requirements Traceability Matrix")
text("Table 10 traces every feature of the course SRS to its risk, learning outcome, control and verification. Status is Done when the feature is built and covered by an automated test, Partial when a stated gap remains, Design when it is part of the architecture but not built on the single demo host, and Not applicable when another control replaces it. The full matrix with file references is `docs/security/srs-v3-traceability.md`.")
text("Where Aegis differs from the SRS: uploads are PDF only with a 20 MiB cap, because DOCX macros and ZIP bombs were excluded at the risk assessment; sessions are opaque server-side records instead of JWTs, so M06-03, M06-04 and M06-07 are replaced by session revocation and device binding; breached passwords are checked against a local list rather than an online API, so no password prefix leaves the server; and there is no mTLS between tiers, because the demo runs on one host.")
MLO = {"M01": "1, 3", "M02": "3, 4", "M03": "3", "M04": "1, 3", "M05": "3, 4", "M06": "1, 3, 4", "M07": "1, 2", "M08": "3", "M09": "2, 3", "M10": "2, 4"}
rtm_rows = []
srs = (here.resolve().parents[2] / "docs/security/srs-v3-traceability.md").read_text()
for line in srs.replace("pdf|csv", "pdf or csv").splitlines():
    m = re.match(r"^\| (M\d\d-\d\d)([^|]*)\| (P\d) \| ([^|]+)\| ([^|]+)\| ([^|]*)\| ([^|]*)\|$", line)
    if not m:
        continue
    fid, name, tier, status, control, verify, risks = (x.strip() for x in m.groups())
    control = re.split(r"(?<=[a-z0-9)`])[.;] ", control)[0]
    verify = verify or "None"
    rtm_rows.append([f"{fid} {name}", tier, status, risks or "None", MLO[fid[:3]], control, verify])
table(["Feature", "Priority", "Status", "Risk ID", "MLO", "Implemented control", "Verification"], rtm_rows, [20, 7, 9, 8, 6, 28, 22], size=7)
caption(f"Table 10. Requirements traceability matrix ({len(rtm_rows)} features)")

d.save(output)
print("saved", output)
