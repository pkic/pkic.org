---
title: "Post-Quantum Cryptography Is Now a Board Matter"
summary: "The PKI Consortium has issued a position statement asking every organization to put cryptographic risk and the move to post-quantum cryptography on its board agenda now."
date: 2026-12-06T09:24:21.000Z
authors:
  - Chris Bailey
  - Paul van Brouwershaven
tags:
  - Post-Quantum Cryptography
  - Position Statement
  - Governance
keywords: [PQC, post-quantum cryptography, board, cryptographic risk, crypto-agility]
heroHeader: PKI Consortium position statement
params:
  heroImage: position-statement-header.png
  heroDescription: The PKI Consortium calls on executives to put cryptographic risk on the board agenda now.
---

In the space of four days, new AI-driven cryptanalysis research and coordinated guidance from allied security agencies moved post-quantum migration from "plan for it" to "accelerate it." Today the PKI Consortium is publishing a position statement, approved by our Executive Council, that asks executives to take this to their boards now.

**Download:** [Position statement (PDF)](/content-media/blog/2026/2026-12-06-post-quantum-cryptography-board-matter/pkic-position-statement.pdf) | [Position statement (Word)](/content-media/blog/2026/2026-12-06-post-quantum-cryptography-board-matter/pkic-position-statement.docx) | [Board briefing request (Word)](/content-media/blog/2026/2026-12-06-post-quantum-cryptography-board-matter/board-briefing-request-template.docx) | [Board briefing request (PDF)](/content-media/blog/2026/2026-12-06-post-quantum-cryptography-board-matter/board-briefing-request-template.pdf)

## What happened

- **26 November:** The [Bank of England's Financial Policy Committee](https://www.bankofengland.co.uk/financial-policy-committee-record/2026/november-2026) agreed that an orderly transition to quantum-resistant cryptography was the immediate financial stability priority. It named frontier AI, alongside quantum computing, as a way cryptography could be compromised.
- **30 November:** Anthropic published [four AI-derived research papers on lattice cryptography](https://github.com/anthropics/formal-math/tree/main/lattices), the mathematics behind the NIST post-quantum standards ML-KEM and ML-DSA. The main result is a theoretical quantum attack. Anthropic and independent reviewers say it is not practical against the standards as deployed, and the standards remain sound.
- **2 December:** The US National Security Agency [advised](https://www.nsa.gov/Press-Room/Press-Releases-Statements/Press-Release-View/Article/4662430/nsa-advises-immediate-transition-to-post-quantum-cryptography-to-protect-nation/) owners, operators and vendors of National Security Systems to "immediately accelerate" the transition to post-quantum cryptography. It said frontier AI companies had disclosed discoveries that affect some cryptographic systems in use today. In a [joint statement](https://www.nsa.gov/Press-Room/Press-Releases-Statements/Press-Release-View/Article/4662453/joint-statement-from-oncd-nsa-and-cisa-on-recent-advances-in-cryptographic-and/), the NSA, CISA and the White House Office of the National Cyber Director said the advances do not pose an immediate and widespread threat to that cryptography, and asked industry to upgrade quickly.
- **2 to 3 December:** The [UK National Cyber Security Centre](https://www.ncsc.gov.uk/news/ncsc-advises-urgent-action-on-migration-to-post-quantum-cryptography), Germany's BSI, [Australia's ASD](https://www.cyber.gov.au/blog/ai-and-the-future-of-cryptography) and the [Dutch National Cyber Security Centre](https://www.ncsc.nl/nieuws/ga-aan-de-slag-met-de-migratie-naar-post-quantumcryptografie) issued aligned guidance. Amazon, Anthropic, Apple, Cloudflare, Google, Microsoft, OpenAI and Oracle [jointly backed](https://www.anthropic.com/news/joint-statement-post-quantum-cryptography) the US guidance and the NIST post-quantum standards.
- **3 December:** [NIST](https://www.nist.gov/pqc/nist-statement-implications-recent-research-cryptographic-security) urged faster migration of high-risk and critical systems.
- **3–4 December:** [Microsoft](https://github.com/TrustedRootProgram/Program-Requirements/blob/main/Announcements.md) plans to remove trust in ECDSA P-256 root certificates in Windows on 23 February 2027 and in [Edge](https://blogs.windows.com/msedgedev/2026/12/04/post-quantum-certificate-changes-coming-to-microsoft-edge/) on 15 March. [Chrome](https://blog.google/security/keeping-https-connections-safe-in-chrome/) will block chains that rely on an ECDSA P-256 CA key from 15 March, citing the urgency of post-quantum migration. Affected sites need new certificates.
- **5 December:** Anthropic and OpenAI [said](https://www.anthropic.com/news/joint-statement-cryptography) they are bringing the migration of their own systems to post-quantum cryptography forward from several years out to the first half of 2027, with critical systems finishing earlier.

Much of this broke during our Post-Quantum Cryptography Conference in Amsterdam. We rebuilt Thursday morning around it, with the people who have to act on it in the room.

## What it means

No practical break of deployed cryptography has been publicly confirmed in connection with these findings. What changed is the risk profile. Frontier AI is now producing new cryptanalysis. Governments responded within days. The message is no longer "plan for the transition." It is "accelerate it now." If you have not started, start now.

The browser changes are an interim step. Anthropic and OpenAI are migrating their own systems to post-quantum cryptography in the first half of 2027. The lesson for every enterprise is crypto-agility: the ability to replace an algorithm quickly matters more than confidence in any single one.

## Why this belongs with the board

- **The signals are unprecedented and consistent.** Allied agencies and the largest technology companies said the same thing in the same week.
- **The risk is known and documented.** The G7, NIST, the NCSC and others have published guidance for years. "We did not know" can no longer be defended.
- **Officers have a duty to escalate.** Material changes to the risk profile belong with the board.
- **No single function owns it, and only the enterprise can fund it.** It cuts across technology, risk, legal, compliance, audit and suppliers.
- **Delay costs more.** It raises the financial cost, narrows strategic options and leaves sensitive data exposed to "harvest now, decrypt later."

## What we ask executives to do

1. **Brief the board.** Put quantum and crypto-agility risk on the next board agenda.
2. **Name an executive owner with enterprise authority.** One accountable person, backed by the CEO.
3. **Assess the risk first.** Start with critical services and high-value assets, including exposure through suppliers and partners.
4. **Know your cryptography.** Bring the current state of the cryptographic inventory to the board, and ask critical suppliers now for readiness evidence and dates.
5. **Fund a migration plan with dates.** Build crypto-agility into it, so algorithms can be replaced without redesign.

## Take it to your board

We have made this easy to forward:

- **[Position statement (PDF)](/content-media/blog/2026/2026-12-06-post-quantum-cryptography-board-matter/pkic-position-statement.pdf)** ([Word](/content-media/blog/2026/2026-12-06-post-quantum-cryptography-board-matter/pkic-position-statement.docx)): the official PKI Consortium statement, two pages, written for a CEO and a board.
- **[Board briefing request (Word)](/content-media/blog/2026/2026-12-06-post-quantum-cryptography-board-matter/board-briefing-request-template.docx)** ([PDF](/content-media/blog/2026/2026-12-06-post-quantum-cryptography-board-matter/board-briefing-request-template.pdf)): a one-page template you can adapt for your own organization and send with the statement attached.

Send them to your CEO, Chief Risk Officer, Chief Compliance Officer, General Counsel, Chief Audit Executive, CIO and CISO.

To start on the work itself, the [PQC Maturity Model](https://pkic.org/wg/pqc/pqcmm/) gives you a way to measure where you stand and to ask suppliers where they stand. Recordings from Amsterdam will follow.

*Chris Bailey, Chair, Board of Directors and Executive Council, PKI Consortium*

*Paul van Brouwershaven, Chair, PKI Consortium and Post-Quantum Cryptography Working Group*
