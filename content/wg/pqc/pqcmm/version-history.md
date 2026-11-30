---
date: 2026-05-07T00:00:00Z
linkTitle: "Version History"
title: "Version History & Log - PQC Maturity Model"
description: A timeline of changes, updates, and releases to the PQCMM.
summary: Review past releases and revisions of the PQC Maturity Model to ensure you are assessing products against the current standard.
weight: 90
---

## Model version: {{< param version >}}

Drafts are unreleased proposals for review. The version bar identifies the exact model revision being viewed; entries marked as releases below are published versions.

## PQCMM Version 1.1.0 - Assessment Methods

**Released:** November 30, 2026

This minor release keeps the objectives of every maturity level and changes how they are assessed and evidenced. Products assessed against 1.0.1 do not face new obligations, but the stronger checks can expose gaps that earlier evidence did not show.

Key changes in this version:
- Every assessment question now has typed answer fields, and answers that do not support a criterion are marked as such.
- Level 0 is a baseline, and cryptographic libraries are in scope. Levels 2 to 5 accept optional target dates.
- The inventory records the library per algorithm and role, integrators, time sources, random bit generation, and operational dependencies, including dependencies blocked by the wider ecosystem.
- Component presence is separated from cryptographic use, and conformance is algorithm-neutral.
- The exposure register records lifetime, basis, and protection date for long-lived data.
- Crypto agility is assessed as algorithm replacement with coexistence. Interoperability is tested independently, and performance is measured on real workloads.
- The Level 4 zero-legacy test runs per role, and Level 4 operational evidence can reuse existing library records.
- The Level 5 methodology separates maturity, verification, and accountability, with proportionate implementation evidence.

## PQCMM Version 1.0.0 - Initial Public Release

**Released:** May 8, 2026

This is the initial public release of the PQC Maturity Model (PQCMM), establishing the core six-level framework (Levels 0 through 5) and the foundational criteria for supply chain risk management.

Key introductions in this version:
- Defined the product-centric scope (separating it from the organizational PKI Maturity Model).
- Established the distinction between Self-Assessment, Third-Party Assessment, and PKIC Certification.
- Introduced the concept of a state of *perpetual readiness*, moving away from a one-time migration mindset.
- Provided initial playbooks and evaluation criteria for procurement teams.

### Revision Log

- **Release 1.1.0** (November 2026): Revised assessment questions, evidence, and inventory records while keeping each level's objectives. See [the 1.1.0 release](https://github.com/pkic/pqcmm/releases/tag/v1.1.0).
- **Release 1.0.1** (June 2026): Renamed Level 2 from "Basic" to "Foundational" to align with the updated PKI Maturity Model terminology. Read [the 1.0.1 archive](/wg/pqc/pqcmm/versions/1.0.1/).
- **Release 1.0.0** (May 2026): Official version 1.0.0 release of the model.
- **Draft 1** (October 2025): Initial working group draft published for community review.

---

> Participate in the ongoing evolution of the model by joining the [PKI Consortium discussions](/discussions).

## Conducting Assessments

**Important:** All assessments (Self-Assessments, Third-Party Assessments, and PKIC Certifications) must explicitly state the version of the PQCMM evaluated against. Assessments should always take place on the latest released version to ensure alignment with current cryptographic standards and best practices.

**View Full Content Changes:** The entirety of the PQCMM is managed openly. To view the exact line-by-line differences (diffs) of any revision, refer to the [model history in our GitHub repository](https://github.com/pkic/pqcmm/commits/main/model/).
