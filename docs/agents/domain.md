# Domain Docs

How the engineering skills should consume this repo's domain documentation when exploring the codebase.

## Before exploring, read these

- **`GLOSSARY-MAP.md`** at the repo root: it points at the glossary for each context.
- **`docs/adr/`**: read system-wide ADRs that touch the area you're about to work in.
- The relevant context's ADR directory: `apps/<context>/docs/adr/`.

If any of these files don't exist, proceed silently. Don't flag their absence or suggest creating them upfront; `/domain-modeling` creates them lazily when terms or decisions are resolved.

## File structure

This is a multi-context repo:

```
/
├── GLOSSARY-MAP.md
├── docs/adr/                          ← system-wide decisions
└── apps/
    ├── api/
    │   ├── GLOSSARY.md
    │   └── docs/adr/                  ← API-specific decisions
    └── web/
        ├── GLOSSARY.md
        └── docs/adr/                  ← web-specific decisions
```

`docs/coursework/GLOSSARY.md` holds the assessment-scenario context (Simpsons University, infrastructure, risk vocabulary). Read it before writing report, risk-register or presentation material.

## Use the glossary's vocabulary

When your output names a domain concept in an issue title, refactor proposal, hypothesis, or test name, use the term defined in the relevant glossary. Don't drift to synonyms the glossary explicitly avoids.

If the concept you need isn't defined yet, note the gap for `/domain-modeling`.

## Flag ADR conflicts

If your output contradicts an existing ADR, surface it explicitly rather than silently overriding it.
