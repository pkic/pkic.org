---
date: 2026-05-07T00:00:00Z
linkTitle: "Enterprise & Government"
title: "Enterprise and Government Playbook - PQC Maturity Model (PQCMM)"
description: A formal adoption playbook for enterprises and governments using the PQC Maturity Model as a supply-chain control.
summary: Treat the model as a formal supply-chain control with risk-tiered gates, independent assurance, exception governance, executive metrics, and reassessment triggers.
weight: 30
---

## Treat the Model as a Control

Enterprises and governments should use the PQCMM as a formal supply-chain control. This does not mean every supplier must be certified on day one. It means every in-scope product has a record, a required level, an assurance method, an evidence status, and an owner.

## Continuous Prioritization

The ultimate end state is a supply chain running entirely at **[Level 5 (Optimized)](/wg/pqc/pqcmm/levels/5-optimized/)**. Achieving this requires formally integrated controls, continuous monitoring, and clear executive reporting across the procurement lifecycle.

- **Assign formal ownership**: Distribute accountability across procurement, security architecture, vendor risk, legal, audit, and the relevant business owners.
- **Integrate into existing templates**: Add PQCMM requirements to standard request-for-proposal (RFP), contract renewal, and architecture-review templates. Survey the entire existing supply base.
- **Define formal gates**: Establish pass/fail gates based on product categories. Require third-party assessment or PKIC Certification for critical suppliers.
- **Prioritize and chase**: Run structured campaigns targeting your top-tier vendors—especially those providing identity, cloud architecture, hardware security, and long-term data storage.
- **Enforce HNDL protection**: Zero tolerance for [Level 0](/wg/pqc/pqcmm/levels/0-none/) in systems transmitting or storing long-lived, highly classified, or regulated data. Exposure to **Harvest Now, Decrypt Later (HNDL)** attacks must trigger immediate escalation and remediation planning.
- **Address Trust Now, Forge Later risk**. A device that trusts a signing key today could accept a forged firmware update in the future. Ask suppliers how they will replace vulnerable trust anchors and update signature verification on devices already in service.
- **Build the inventory**: Maintain a comprehensive supplier inventory integrated with your Governance, Risk, and Compliance (GRC) tooling, tracking the progress of every supplier toward [Level 5](/wg/pqc/pqcmm/levels/5-optimized/).

## Buy, Evaluate, Contract, Monitor

| Step | Practical action |
|---|---|
| Buy | Define required level and assurance method by [risk tier](/wg/pqc/pqcmm/adoption/inventory/#supplier-risk-tiers) before tender publication |
| Evaluate | Use pass/fail gates for report, scope, level, assurance, and evidence |
| Contract | Include milestone, audit, reassessment, notification, and remedy clauses |
| Monitor | Report maturity, assurance, exceptions, and overdue remediation to governance bodies |

## Minimum Policy

Use quarterly reporting for High-tier suppliers, formal exception governance, contractual milestones, and executive metrics showing maturity by [risk tier](/wg/pqc/pqcmm/adoption/inventory/#supplier-risk-tiers).

