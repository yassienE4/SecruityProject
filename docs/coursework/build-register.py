"""Fill the professor's risk register template from register-data.py.

Usage: python build-register.py TEMPLATE.xlsx OUTPUT.xlsx
"""

import copy
import importlib.util
import pathlib
import sys

from openpyxl import load_workbook
from openpyxl.formatting.rule import CellIsRule
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.worksheet.datavalidation import DataValidation
from openpyxl.worksheet.table import TableColumn

here = pathlib.Path(__file__).parent
spec = importlib.util.spec_from_file_location("data", here / "register-data.py")
data = importlib.util.module_from_spec(spec)
spec.loader.exec_module(data)

template, output = sys.argv[1], sys.argv[2]
wb = load_workbook(template)
ws = wb["Risk Register"]
table = ws.tables["Table1"]

BANDS = [  # (low, high, name, fill, font colour)
    (1, 4, "Low", "FF92D050", "FF000000"),
    (5, 9, "Medium", "FFFFFF00", "FF000000"),
    (10, 16, "High", "FFFF6600", "FF000000"),
    (17, 25, "Critical", "FFC00000", "FFFFFFFF"),
]
IMPACT = ["NONE", "LOW", "MED", "HIGH", "CRITICAL"]
LIKELIHOOD = ["RARE", "UNLIKELY", "COMMON", "USUAL", "CERTAIN"]

def band(score):
    return next(b for b in BANDS if b[0] <= score <= b[1])

# One extra column for the scoring reason, styled like the template headers.
ws["Q1"] = "Why these scores"
ws["Q1"].font = copy.copy(ws["P1"].font)
ws["Q1"].fill = copy.copy(ws["P1"].fill)
ws["Q1"].alignment = copy.copy(ws["P1"].alignment)
ws["Q1"].border = copy.copy(ws["P1"].border)
ws.column_dimensions["Q"].width = 60
table.tableColumns.append(TableColumn(id=17, name="Why these scores"))

body_font = copy.copy(ws["C2"].font)
wrap = Alignment(wrap_text=True, vertical="top")
last = 1 + len(data.RISKS)

for r, row in enumerate(data.RISKS, start=2):
    (rid, owner, title, desc, ii, il, response, ctitle, cdesc, mapping,
     status, ri, rl, target, why) = row
    values = {
        "A": rid, "B": data.OWNERS[owner], "C": title, "D": desc,
        "E": ii, "F": il, "H": response, "I": ctitle, "J": cdesc,
        "K": mapping, "L": status, "M": ri, "N": rl, "P": target, "Q": why,
    }
    for col, value in values.items():
        cell = ws[f"{col}{r}"]
        cell.value = value
        cell.font = copy.copy(body_font)
        cell.alignment = wrap
    ws[f"G{r}"] = "=Table1[[#This Row],[Inherent Impact]]*Table1[[#This Row],[Inherent Probability (Likelihood)]]"
    ws[f"O{r}"] = "=Table1[[#This Row],[Residual Impact]]*Table1[[#This Row],[Residual Probability (Likelihood)]]"
    for col in "GO":
        ws[f"{col}{r}"].font = Font(name=body_font.name, size=body_font.sz, bold=True)
        ws[f"{col}{r}"].alignment = Alignment(horizontal="center", vertical="top")
    for col in "EFMNP":
        ws[f"{col}{r}"].alignment = Alignment(horizontal="center", vertical="top")
    ws.row_dimensions[r].height = 120

table.ref = f"A1:Q{last}"
table.autoFilter.ref = f"A1:Q{last}"

# Replace the template's colour rules, written for its 10 x 5 example, with the
# report's bands on the 1 to 25 scale.
ws.conditional_formatting._cf_rules.clear()
for low, high, _, fill, font in BANDS:
    rule = CellIsRule(operator="between", formula=[str(low), str(high)],
                      fill=PatternFill(bgColor=fill, fill_type="solid"),
                      font=Font(bold=True, color=font))
    for rng in (f"G2:G{last}", f"O2:O{last}", f"P2:P{last}"):
        ws.conditional_formatting.add(rng, rule)

ws.data_validations.dataValidation = []
response = DataValidation(type="list", formula1='"Acceptance,Mitigation,Transfer,Avoidance"', allow_blank=True)
response.add(f"H2:H{last}")
status = DataValidation(type="list", formula1='"Done,Partial,Planned"', allow_blank=True)
status.add(f"L2:L{last}")
scale = DataValidation(type="whole", operator="between", formula1="1", formula2="5")
scale.add(f"E2:F{last}")
scale.add(f"M2:N{last}")
for dv in (response, status, scale):
    ws.add_data_validation(dv)
ws.freeze_panes = "D2"

# Risk Matrix: the template's grid holds the inherent position; a second grid
# below it, in the same layout, holds the residual position.
m = wb["Risk Matrix"]
short = {row[0]: row[2] for row in data.RISKS}

def fill_grid(top, key_i, key_l, heading):
    if top != 1:
        for src_row in range(1, 8):
            for col in range(1, 8):
                src = m.cell(row=src_row, column=col)
                dst = m.cell(row=top + src_row - 1, column=col)
                dst.value = src.value if src_row <= 2 or col <= 2 else None
                dst.font = copy.copy(src.font)
                dst.alignment = copy.copy(src.alignment)
                dst.border = copy.copy(src.border)
                dst.fill = copy.copy(src.fill)
        m.merge_cells(start_row=top, start_column=3, end_row=top, end_column=7)
        m.merge_cells(start_row=top + 2, start_column=1, end_row=top + 6, end_column=1)
    m.cell(row=top, column=2, value=heading).font = Font(bold=True)
    for li, lname in enumerate(LIKELIHOOD, start=1):
        for ii, iname in enumerate(IMPACT, start=1):
            cell = m.cell(row=top + 1 + li, column=2 + ii)
            ids = [row[0] for row in data.RISKS if row[key_i] == ii and row[key_l] == li]
            low, high, name, fill, font = band(ii * li)
            cell.value = "\n".join(f"{i} {short[i]}" for i in ids) if ids else f"[{name} Risk]"
            cell.fill = PatternFill(fgColor=fill, fill_type="solid")
            cell.font = Font(bold=bool(ids), color=font, size=9 if ids else 10)
            cell.alignment = Alignment(wrap_text=True, vertical="top")
        m.row_dimensions[top + 1 + li].height = 110

fill_grid(1, 4, 5, "Inherent")
fill_grid(10, 11, 12, "Residual")
for col in "CDEFG":
    m.column_dimensions[col].width = 30

# Key sheet: how the scales and bands map onto the template.
k = wb.create_sheet("Scoring key")
rows = [
    ("Scoring key", ""),
    ("", ""),
    ("Risk score", "Impact (1 to 5) multiplied by likelihood (1 to 5), giving 1 to 25. Method: NIST SP 800-30 Rev. 1, see docs/coursework/risk-assessment.md."),
    ("Impact 1 NONE", "Isolated inconvenience, no harm to records or rights."),
    ("Impact 2 LOW", "Short local disruption or small reversible harm."),
    ("Impact 3 MED", "One course or service disrupted; material but recoverable harm to a person."),
    ("Impact 4 HIGH", "Many courses or people affected; serious harm to confidentiality, integrity, availability or rights."),
    ("Impact 5 CRITICAL", "University-wide loss of the LMS, official grades compromised, or lasting harm to many people."),
    ("Likelihood 1 RARE", "Needs exceptional conditions; little realistic exposure."),
    ("Likelihood 2 UNLIKELY", "Plausible, but needs several hard conditions."),
    ("Likelihood 3 COMMON", "A credible route with real gaps."),
    ("Likelihood 4 USUAL", "Repeated exposure and significant weaknesses."),
    ("Likelihood 5 CERTAIN", "Continuing pressure or expected exhaustion."),
    ("", ""),
    ("Low", "1 to 4"),
    ("Medium", "5 to 9"),
    ("High", "10 to 16"),
    ("Critical", "17 to 25"),
    ("", ""),
    ("Status Done", "Built and tested in the Aegis LMS demo; the evidence file is named in the mapping column."),
    ("Status Partial", "Part built and tested; the remaining gap is named in the description."),
    ("Status Planned", "A recommendation for Simpsons University's data center or cloud; not built in the demo. Residual scores for these rows assume the plan and are not verified."),
    ("Risk Target", "The score the risk owner aims for. A residual above the target needs more treatment or a formal acceptance."),
    ("Residual review", "Residual scores were re-rated on 5 December 2026 from the security testing (ZAP, Shannon, Semgrep, Trivy), the load test and the backup and restore rehearsals."),
]
for r, (a, b) in enumerate(rows, start=1):
    k.cell(row=r, column=1, value=a).font = Font(bold=True, size=14 if r == 1 else 11)
    k.cell(row=r, column=2, value=b).alignment = Alignment(wrap_text=True, vertical="top")
for low, high, name, fill, font in BANDS:
    r = 14 + BANDS.index((low, high, name, fill, font)) + 1
    k.cell(row=r, column=1).fill = PatternFill(fgColor=fill, fill_type="solid")
    k.cell(row=r, column=1).font = Font(bold=True, color=font)
k.column_dimensions["A"].width = 24
k.column_dimensions["B"].width = 110

wb.calculation.fullCalcOnLoad = True
wb.save(output)
print("saved", output, "rows", len(data.RISKS))

# openpyxl stores formulas without results, so viewers that do not recalculate
# show 0. Write each score as the formula's cached value.
import re
import shutil
import zipfile

scores = {}
for r, row in enumerate(data.RISKS, start=2):
    scores[f"G{r}"] = row[4] * row[5]
    scores[f"O{r}"] = row[11] * row[12]

tmp = output + ".tmp"
with zipfile.ZipFile(output) as src, zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED) as dst:
    for item in src.infolist():
        body = src.read(item.filename)
        if item.filename == "xl/worksheets/sheet1.xml":
            text = body.decode()
            for ref, value in scores.items():
                text, count = re.subn(
                    rf'(<c r="{ref}"[^>]*><f>[^<]*</f>)(?:<v>[^<]*</v>|<v/>)?</c>',
                    rf'\g<1><v>{value}</v></c>', text)
                assert count == 1, ref
            body = text.encode()
        dst.writestr(item, body)
shutil.move(tmp, output)
print("cached values written", len(scores))
