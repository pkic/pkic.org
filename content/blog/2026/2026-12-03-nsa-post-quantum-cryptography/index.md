---
title: "NSA Says Move to Post-Quantum Cryptography Now: What It Means for PKI"
summary: "NSA urges immediate PQC migration for National Security Systems; two of its six actions are PKI work."
authors:
- Chris Bailey
date: 2026-12-03T08:00:00.000Z
keywords: [pqc, post-quantum cryptography, nsa, cnsa 2.0, ncsc, pki, certificate authority, code signing]
tags: [PQC, NSA, NCSC, PKI, Conference]
params:
  heroImage: nsa-pqc-alert-hero.png
  heroImageCredit: Illustration adapted from NSA advisory graphic
  socialCardBackgroundImage: nsa-pqc-social-background.png
---

{{< figure src="nsa-immediate-actions-pqc.png" alt="NSA Releases: Immediate Actions to Push Toward Post-Quantum Cybersecurity Advisory" title="NSA graphic for its December 2, 2026 cybersecurity advisory. Image: National Security Agency." link="https://www.nsa.gov/Press-Room/Press-Releases-Statements/Press-Release-View/Article/4662430/nsa-advises-immediate-transition-to-post-quantum-cryptography-to-protect-nation/" width="1920" height="1080" >}}

On 2nd December, at the close of day two of our Post-Quantum Cryptography Conference in Amsterdam, the US National Security Agency issued a directive to owners, operators and vendors of National Security systems to immediately begin the process of transitioning to post-quantum cryptography. Two of the six immediate actions they list are PKI work. We changed the agenda for Thursday overnight to put that advisory on the main stage with the people who were already in the building.

## What the NSA said

The NSA have issued a [press release](https://www.nsa.gov/Press-Room/Press-Releases-Statements/Press-Release-View/Article/4662430/nsa-advises-immediate-transition-to-post-quantum-cryptography-to-protect-nation/) and a Cybersecurity Advisory ([Immediate Actions to Push Toward Post-Quantum](https://media.defense.gov/2026/Dec/01/2004039413/-1/-1/0/CSA_Immediate_Actions_Push_Toward_PQC.PDF)). The release states that frontier AI companies have responsibly disclosed recent findings which impact the security of some of the cryptographic systems currently in use. The US documents refer to these systems as Super Intelligence (SI).

The NSA is identifying two risks that the community is already very much aware of. One is quantum computing. The other is that adversaries are already collecting the encrypted data with a view to decrypting it later.

For National Security Systems the directive is clear: CNSA 2.0 is the preferred suite, identify any cryptographic dependencies that are quantum vulnerable and have a modernization plan in place. The release specifically calls out firmware signatures and hardware roots of trust as being of particular concern as their algorithms are effectively locked in once a device has been purchased.

The same day, the Office of the National Cyber Director, the NSA and CISA issued a [joint statement](https://www.nsa.gov/Press-Room/Press-Releases-Statements/Press-Release-View/Article/4662453/joint-statement-from-oncd-nsa-and-cisa-on-recent-advances-in-cryptographic-and/). Their current assessment is that these advances do not present an immediate and widespread threat to that cryptography. They also say industry and government must upgrade digital infrastructure quickly, and they point to Executive Order 14412, signed in June, which accelerates the US move to post-quantum readiness.

It's important to be clear about what wasn't published. None of these documents set a new deadline or named a new algorithm. The advisory is simply building on CNSA 2.0 which already specifies ML-KEM-1024, ML-DSA-87, AES-256 and SHA-384 or SHA-512 (for use with firmware and software signing respectively) and LMS and XMSS. The only thing that's changed is the urgency.

## What the UK NCSC said

The UK National Cyber Security Center responded the same day with [its own statement](https://www.ncsc.gov.uk/news/ncsc-advises-urgent-action-on-migration-to-post-quantum-cryptography) from CEO Richard Horne. That's a separate statement, not a co-signature, and it's in a more measured tone.

The NCSC says the US advisory reinforces its existing [migration timelines](https://www.ncsc.gov.uk/guidance/pqc-migration-timelines). Organizations with high-value data, critical systems or complex technical dependencies should complete the highest-priority actions by 1 January 2031.

It names two things to do now: adopt the NCSC's recommended [PQC profiles for TLS](https://www.ncsc.gov.uk/blogs/post-quantum-updates-to-our-tls-guidance), and understand your cloud provider's PQC plans. For most users and systems, it advises improving overall cyber resilience and taking a measured approach to migration.

## What the technology companies said

Late on December 2, Amazon, Anthropic, Apple, Cloudflare, Google, Microsoft, OpenAI and Oracle issued a [joint statement](https://www.anthropic.com/news/joint-statement-post-quantum-cryptography) backing the US government's guidance. It is two sentences long.

The eight companies say they strongly support the call for organizations to move to the algorithms in the NIST post-quantum cryptography standards, and to accelerate that migration as soon as possible. They add that they are working to help organizations and governments implement the change across the internet.

Like the government documents, the statement sets no date and says nothing about the underlying discoveries. Its weight is in who signed it: the largest cloud platforms, the companies behind the major browsers and operating systems, a leading network provider and the frontier AI developers.

For PKI operators, that matters, because those platforms decide which algorithms and roots their products accept.

## Why this is a PKI story

Two of the NSA's six actions are PKI work outright, and three more depend on it. The advisory orders them for quick wins with the broadest reach first:

1. **Inventory where cryptography is used.** Cover TLS, IPsec, SSH, PKI and certificates, code signing, Wi-Fi and identity credentials. Record the algorithms each system uses and flag systems that protect long-lived data.
2. **Move TLS services to TLS 1.3 with approved crypto profiles.** Enable PQC settings where they exist. Where TLS 1.3 is not possible, use TLS 1.2 with CNSA 1.0 algorithms and add the system to a mitigation plan.
3. **Stand up PQC certificate authorities and roots of trust.** If you do not run your own infrastructure, engage your provider on its updated CAs and roots.
4. **Replace or reconfigure certificates, PKI and code signing.** Review X.509 certificates, CAs, trust chains, and credentials. Reissue what relies on deprecated algorithms, re-sign software and firmware, and remove old trust anchors.
5. **Update and upgrade software and firmware to enable PQC.** Ask vendors about PQC readiness where no update exists and stop leaving non-PQC defaults in place after an upgrade.
6. **Triage systems that cannot be upgraded and add live detection.** Isolate them, write a mitigation plan, and monitor traffic for weak cryptography still in use.

Actions 3 and 4 are the daily work of this community. The inventory in action 1 is a certificate and key inventory before it is anything else. TLS migration in action 2 needs certificates and trust chains that clients accept. Software and firmware updates in action 5 are only trusted because they are signed.

The warning about firmware signatures and hardware roots of trust matters most for procurement. A device bought today without quantum-resistant signature verification may never get it.

The PKI Consortium already publishes open work that maps to these actions:

- The [PQC Maturity Model (PQCMM)](https://pkic.org/2026/06/14/defining-quantum-ready-for-the-supply-chain-introducing-the-pqc-maturity-model-pqcmm/) gives buyers and vendors a shared definition of quantum-ready, which is what action 5 asks you to check.
- The [CBOM Profiles Working Group](https://pkic.org/2026/06/08/pki-consortium-launches-the-cbom-profiles-working-group/) is developing a neutral method for Cryptographic Bills of Materials, the inventory in action 1.
- The [PKI Maturity Model 2.0.0](https://pkic.org/2026/09/29/pki-maturity-model-2.0.0-new-cryptography-category-and-a-deeper-self-assessment/) adds a Cryptography category for assessing the PKI you run today.

## How the conference responded

We rebuilt Thursday morning in the Red Hall around the advisory. The people who need to act on it were in Amsterdam with us, at the largest post-quantum cryptography conference in the world, so the main stage was the right place for it.

Two sessions are new, and one talk moved into the Red Hall. All times are Amsterdam time on Thursday, December 3.

| Time | Room | Session | Speakers | Change |
| --- | --- | --- | --- | --- |
| 09:00–09:05 | Red Hall | [Introduction to the NSA advisory](https://pkic.org/events/pqc-conference-amsterdam-nl/sessions/nsa-and-uk-ncsc-move-to-post-quantum-cryptography-now/) | Paul van Brouwershaven | New |
| 09:05–09:45 | Red Hall | [How AI Is Compressing the Cryptographic Threat Timeline](https://pkic.org/events/pqc-conference-amsterdam-nl/sessions/how-ai-is-compressing-the-cryptographic-threat-timeline/) | Michael Osborne (IBM) | Was 09:35, Blue Hall |
| 09:45–10:15 | Red Hall | [Panel: NSA and UK NCSC: move to post-quantum cryptography NOW](https://pkic.org/events/pqc-conference-amsterdam-nl/sessions/nsa-and-uk-ncsc-move-to-post-quantum-cryptography-now-2/) | Paul van Brouwershaven (moderator), Michael Osborne (IBM), Zygmunt Lozinski (IBM), Jean-François Bobier (Boston Consulting Group), Antti Ropponen (IBM), Alejandro Montblanch (HSBC) | New, with open mic |

Thank you to every speaker who moved on short notice. Several other sessions moved to make room, and the live agenda at [pkic.org/pqcc26](https://pkic.org/pqcc26) has the current times.

## What to do next

The advisory is written for US National Security Systems, but its six actions apply to any organization that runs or relies on PKI. Four steps are worth starting this week:

- **Read the advisory itself.** It is seven pages, and the actions are concrete.
- **Ask your CA, HSM, and code-signing suppliers for their PQC roadmap,** with dates. Action 3 depends on their answer.
- **Put PQC requirements into procurement now,** especially for anything with firmware signing or a hardware root of trust.
- **Start the certificate and key inventory** if you haven't, and record owners and algorithms.

The Red Hall sessions are livestreamed. In-person attendance is full, but you can still watch virtually: register for free at [pkic.org/register](https://pkic.org/register). Earlier sessions are on our [YouTube channel](https://www.youtube.com/@PKIConsortium).

This work continues after Amsterdam in the PKI Consortium's Post-Quantum Cryptography Working Group. If your organization must act on this advisory, we would like you in the room.

## Sources

- NSA press release, December 2, 2026: [NSA Advises Immediate Transition to Post-Quantum Cryptography to Protect National Security Systems](https://www.nsa.gov/Press-Room/Press-Releases-Statements/Press-Release-View/Article/4662430/nsa-advises-immediate-transition-to-post-quantum-cryptography-to-protect-nation/)
- NSA cybersecurity advisory, December 2026: [Immediate Actions to Push Toward Post-Quantum](https://media.defense.gov/2026/Dec/01/2004039413/-1/-1/0/CSA_Immediate_Actions_Push_Toward_PQC.PDF)
- ONCD, NSA and CISA, December 2, 2026: [Joint Statement on Recent Advances in Cryptographic and Cybersecurity Capabilities](https://www.nsa.gov/Press-Room/Press-Releases-Statements/Press-Release-View/Article/4662453/joint-statement-from-oncd-nsa-and-cisa-on-recent-advances-in-cryptographic-and/)
- Amazon, Anthropic, Apple, Cloudflare, Google, Microsoft, OpenAI and Oracle, December 2, 2026: [Joint statement on transition to post-quantum cryptography](https://www.anthropic.com/news/joint-statement-post-quantum-cryptography)
- UK NCSC statement, December 2, 2026: [NCSC advises urgent action on migration to post-quantum cryptography](https://www.ncsc.gov.uk/news/ncsc-advises-urgent-action-on-migration-to-post-quantum-cryptography)
- UK NCSC guidance: [Timelines for migration to post-quantum cryptography](https://www.ncsc.gov.uk/guidance/pqc-migration-timelines)
- Conference agenda: [Post-Quantum Cryptography Conference, Amsterdam, December 1–3, 2026](https://pkic.org/pqcc26)
