---
date: 2026-12-04T08:00:00Z
title: Post-Quantum Cryptography Conference - November 16 - 18, 2027 - Toronto, Canada
linkTitle: Overview
summary: |
  The PKI Consortium will host the next Post-Quantum Cryptography (PQC) Conference in Toronto. Over three days, we will bring together public- and private-sector leaders, standards bodies, and implementers to share practical migration experience and to accelerate real-world post-quantum readiness.

aliases:
  - /pqcc

cascade:
  params:
    heroImage: toronto-ca.jpg
    heroImageCredit: AI generated
    heroDescription: November 16 - 18, 2027 - Toronto, Canada | Hybrid
    heroSponsorLevel: 5
    sectionNav: true
    sponsoring: "Post-Quantum Cryptography Conference Toronto 2027"
    sponsoringSlug: "pqc-conference-toronto-ca"

params:
  eventType: conference
  eventDate: 2027-11-16T00:00:00Z
  eventDuration: 3
  heroHeight: 65vh
  heroLayout: feature
  heroKicker: 6th edition · Hybrid · PKI Consortium
  heroButton:
    label: "Secure your seat →"
    link: register/
  heroSecondaryButton:
    label: Submit a proposal
    link: propose/
  heroStats:
    - number: "~6,000"
      label: Registrations projected
    - number: "~1,600"
      label: In person projected
    - number: "100+"
      label: Countries expected
    - number: 3 days
      label: Free online, always
  heroTitle: Post-Quantum Cryptography Conference 2027

data:
  name: Post-Quantum Cryptography Conference
  timezone: America/Toronto
  city: Toronto
  country: CA
  attendanceMode: https://schema.org/MixedEventAttendanceMode
  registrationUrl: register/
  participationUrl: propose/
  sponsorshipUrl: sponsors/
---

{{< band label="Toronto · November 16 to 18, 2027" >}}
## Three days with the people doing the post-quantum migration

The sixth Post-Quantum Cryptography Conference comes to the Metro Toronto Convention Centre. The organizations doing this work report back: what they migrated, what broke, and what they would do differently.

Missed the last edition? [Watch the recordings and download the slides of Amsterdam 2026](/events/2026/pqc-conference-amsterdam-nl/agenda/).

::::cards layout=bento count=3
:::card span=2 rows=2 media=image variant=solid
![The glass front of the Metro Toronto Convention Centre North Building, seen from Front Street](/content-media/events/2027/pqc-conference-toronto-ca/venue/mtcc-north-building.jpg)

### Metro Toronto Convention Centre
Sessions, the exhibition, and the networking events share the North Building in downtown Toronto, a short indoor walk from Union Station. [Venue and travel](venue/)
:::
:::card icon=layers
### Two tracks, breakout sessions, three days
A strategic track for executives and program leads, a technical track for architects and engineers, and breakout sessions beside them.
:::
:::card icon=globe
### Free online
Follow both tracks live or on demand at no cost. Breakout sessions are recorded, not streamed live. A seat in the room is free too for attendees who register early.
:::
::::

::::actions
:::button
[Secure your seat now](register/)
:::
:::button variant=secondary
[Submit a proposal](propose/)
:::
::::
{{< /band >}}

{{< band style="brand" label="Don't wait to register" >}}
## Amsterdam was full in 51 days

Hundreds of people on the waiting list could not attend in person. Toronto seats go in the order people register.

::::actions
:::button
[Secure your seat now](register/)
:::
::::
{{< /band >}}

{{< band label="Why now" >}}
## Post-quantum cryptography is accelerating

Nothing deployed is known to be broken today, and the agencies say so. What changed is the pace: frontier AI is now producing new cryptanalysis, and governments and browsers responded within days.

{{< timeline >}}
groups:
  - span: 10 days
    label: November 26 to December 5, 2026
    items:
      - date: November 26
        title: Bank of England
        text: Calls an orderly transition to quantum-resistant cryptography the immediate financial stability priority.
      - date: November 30
        title: AI-derived research
        text: Four papers on the mathematics behind ML-KEM and ML-DSA. The result is theoretical and the standards remain sound.
      - date: December 2
        title: NSA
        text: Advises US National Security Systems to "immediately accelerate" the transition.
      - date: December 2 to 3
        title: Allies and industry
        text: The UK, Germany, Australia, and the Netherlands issue aligned guidance, backed by eight of the largest technology companies.
      - date: December 3 to 4
        title: Browsers and Windows
        text: Chrome and Microsoft set dates in early 2027 to stop trusting certificate authorities with ECDSA P-256 keys.
      - date: December 5
        title: Anthropic and OpenAI
        text: Say their unreleased models found weaknesses in some of the cryptography that protects the internet, not in NIST's post-quantum standards, and bring their own migration forward to the first half of 2027.
{{< /timeline >}}

The lesson is crypto-agility: being able to replace an algorithm quickly matters more than confidence in any single one. [Read what the NSA said and what it means for PKI](/2026/12/03/nsa-says-move-to-post-quantum-cryptography-now-what-it-means-for-pki/).
{{< /band >}}

{{< band label="What to do now" >}}
## Six immediate actions. Two are PKI work, and three more depend on it.

The NSA advisory is written for US National Security Systems, but its six actions apply to any organization that runs or relies on PKI. Toronto is where you compare notes on each of them.

::::cards count=3 variant=plain
:::card
### 1. Inventory where cryptography is used
TLS, SSH, certificates, code signing, and identity credentials. A certificate and key inventory before anything else.
:::
:::card
### 2. Move TLS to 1.3 with approved profiles
Enable post-quantum settings where they exist. It needs certificates and trust chains that clients accept.
:::
:::card variant=accent
### 3. Stand up PQC certificate authorities and roots of trust
**PKI work.** Or ask your provider when its updated CAs and roots arrive.
:::
:::card variant=accent
### 4. Replace certificates, PKI, and code signing
**PKI work.** Reissue what relies on deprecated algorithms, re-sign software and firmware, and remove old trust anchors.
:::
:::card
### 5. Upgrade software and firmware
A device bought today without quantum-resistant signature verification may never get it.
:::
:::card
### 6. Triage what cannot be upgraded
Isolate it, write a mitigation plan, and monitor for weak cryptography still in use.
:::
::::
{{< /band >}}

{{< band label="The program" >}}
## Two tracks and breakout sessions

::::cards count=3
:::card media=image variant=solid
![A speaker on the main stage in Amsterdam, seen from the back of a full hall](/content-media/events/2027/pqc-conference-toronto-ca/photos/main-hall.jpg)

### Strategic track
For executives, risk officers, and program leads.

- What to bring to your board, and what to ask of it
- Government deadlines and sector mandates
- What a multi-year migration really costs
- Which platforms and hardware are ready
:::
:::card media=image variant=solid-alt
![A panel on the second stage in Amsterdam, with the audience following along](/content-media/events/2027/pqc-conference-toronto-ca/photos/scenes/main-stage.jpg)

### Technical track
For architects, engineers, and operators.

- Pipelines that can change algorithms
- Hybrid key exchange in TLS
- Larger keys and signatures meet 47-day lifetimes
- Libraries and hardware you can use today
:::
:::card media=image variant=muted
![A full breakout room during a session in Amsterdam](/content-media/events/2027/pqc-conference-toronto-ca/photos/breakout-session.jpg)

### Breakout sessions
Smaller rooms beside the two tracks. Recorded, not streamed live.

- Workshops and hands-on sessions
- Deep dives on one product or problem
- Room to ask the questions a stage does not allow
- The Toronto lineup is still being decided
:::
::::

Every session is selected through the Call for Proposals on the merit of the talk and the speaker. No sponsorship level buys a place in the program.

:::aside
### Three full days
Doors open at 8:00 a.m. and the program runs into the early evening. Sessions and speakers are announced as the program is selected.

[Submit a proposal](propose/) or [view the agenda](agenda/).
:::

{{< /band >}}

{{< band style="dark" label="Six editions" >}}
## The room keeps getting bigger

Amsterdam drew some 4,500 registrations, 1,300 of them for a seat in the room. Based on the last three editions, we project about 6,000 for Toronto.

{{< bar-chart >}}
title: Registrations by edition
series:
  - Registrations
  - In person
groups:
  - label: Austin
    note: January 2025
    values: [2176, 300]
  - label: Kuala Lumpur
    note: October 2025
    values: [2562, 665]
  - label: Amsterdam
    note: December 2026
    values: [4500, 1300]
  - label: Toronto
    note: November 2027, projected
    projected: true
    values: [6000, 1600]
{{< /bar-chart >}}

{{< stat-grid class="my-5" >}}
stats:
  - number: "2 in 5"
    label: "Work in regulated and critical sectors"
  - number: "417"
    label: "Budget holders from 370 organizations"
  - number: "63"
    label: "CISOs, CSOs, and CTOs"
  - number: "90"
    label: "CEOs and managing directors"
{{< /stat-grid >}}

Amsterdam 2026 registrants at organizations that use PKI and cryptography. In-person figures include the waiting list. Toronto is a projection, not a commitment.

{{< /band >}}

{{< band label="Tickets" >}}
## Free online. Free in person for attendees who register early.

Registration is open. Prices are in US dollars for all three days.

{{< tickets >}}
tickets:
  - name: Attendee
    kicker: In person · limited seats
    text: "For people whose organization **uses or runs** PKI and cryptography for itself."
    points:
      - Banks, telecoms, manufacturers, healthcare, and other companies that buy and operate these technologies
      - Government agencies, universities, and research institutes
      - Standards bodies and non-profits
    price: Free
    terms: until March 19, 2027, with your work email address
    steps:
      - when: March 20 to October 29
        price: $195
      - when: From October 30 and at the door
        price: $295
  - name: Vendor
    kicker: In person · limited seats
    text: "For people whose organization **sells or provides** PKI, cryptography, or quantum products or services to others."
    points:
      - Product and service vendors, resellers, and integrators
      - Consulting and managed services, including post-quantum readiness and migration
      - Sponsors receive Vendor tickets with their sponsorship
    price: $395
    terms: until March 19, 2027
    steps:
      - when: March 20 to July 30
        price: $495
      - when: July 31 to October 29
        price: $595
      - when: From October 30 and at the door
        price: $695
  - name: Online
    kicker: Live and on demand
    text: "For everyone, anywhere. Follow both tracks live and watch every recording afterward. Breakout sessions are recorded, not streamed live."
    price: Free
    terms: always
{{< /tickets >}}

**Do not wait for the deadline.** In-person seats are limited and are given out in the order people register. Amsterdam had a waiting list 51 days after registration opened, and Toronto may be full before March 19.

An organization that uses these technologies only for its own operations is not a vendor. Paid tickets are non-refundable and transferable, and a ticket is refunded if a visa is refused. Dates and prices may change.

::::actions
:::button
[Secure your seat now](register/)
:::
::::

{{< /band >}}

{{< band label="Last edition" >}}
## Scenes from Amsterdam 2026

{{< carousel "photos/scenes/*" >}}

Every talk is online: [watch the Amsterdam 2026 recordings](/events/2026/pqc-conference-amsterdam-nl/agenda/) or open the [YouTube playlist](https://www.youtube.com/playlist?list=PLarzICTFwD4o).
{{< /band >}}

{{< band style="brand" label="Toronto · November 16 to 18, 2027" >}}
## Be in the room in Toronto

Amsterdam had a waiting list within 51 days. In-person seats go in the order people register, and online stays free and open to everyone.

::::actions
:::button
[Secure your seat now](register/)
:::
:::button variant=secondary
[Sponsor the conference](sponsors/)
:::
::::
{{< /band >}}

{{< band label="Sponsors" >}}
## Supported by

The conference is made possible by the sponsors of the PKI Consortium. [See the 2027 sponsorship levels](sponsors/).

{{< sponsors-level event-slug="pqc-conference-toronto-ca" sponsoring="Post-Quantum Cryptography Conference Toronto 2027" level="all" >}}
{{< /band >}}
