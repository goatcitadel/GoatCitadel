# Specialists compared with a generalist

On 1 January 2027 the eight built-in roles and eight extra templates answered the same assignments as Goatherder on its own. Another model scored the answers without seeing who wrote them. The results decided which extra templates stayed.

## What came out

- Six of the eight extra templates didn't beat the generalist by the rule below and were removed: Documentation Specialist, Customer Support, Data Analyst, Project Manager, Technical Writer, Personal Productivity. Agents already made from them are copies and keep working.
- **Code Reviewer** and **Content Planner** stayed. Both leads are small enough to be chance, Content Planner's most of all.
- Of the built-in roles, **Researcher** and **QA** did best against the generalist. **Ops** and **Personal Assistant** scored slightly lower than it on average, and **Architect** about the same. They stay because Chat delegates to them by role. This test didn't cover the tools and long work they are meant for.
- All 252 answers finished. None was refused or cut off by an error, and every test was scored twice.

## How it was done

- Each test ran in the product's own [side-by-side testing](AGENT_SPECIALISTS.md#test-agents-side-by-side), at the level **Answer only**: no tools, no saved memory, and the same message for everyone.
- Every agent used `claude-sonnet-5-5` with standard thinking. `claude-opus-5-5` scored the answers twice per test, with names hidden, from 1 to 4 on each of the three default criteria.
- The built-in roles got four assignments, three of them unrelated to the first. Each template got three from its own field. Everything ran three times.
- The assignments and the rule were fixed before the first answer. A template stays only if its mean score is higher than the generalist's on at least two of its three assignments, and over all three together.
- Cost: $3.53 for the answers and $3.63 for the scoring, at list prices, plus $0.38 for a trial run.

## Built-in roles

Mean score from 1 to 4. Each number is three answers, each scored twice.

| Role | Offline upgrade | Checkout claim | Retry function | Tool library | Mean | Difference | Better on |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| **Generalist (Goatherder)** | 3.39 | 2.67 | 3.50 | 2.78 | 3.08 | | |
| Researcher | 3.06 | 3.83 | 3.72 | 3.78 | 3.60 | +0.51 | 3 of 4 |
| QA | 3.39 | 3.28 | 3.56 | 3.56 | 3.44 | +0.36 | 3 of 4 |
| Memory Maintainer | 3.33 | 3.11 | 3.39 | 3.67 | 3.38 | +0.29 | 2 of 4 |
| Coder | 3.33 | 3.39 | 3.28 | 3.39 | 3.35 | +0.26 | 2 of 4 |
| Product | 3.67 | 2.50 | 3.72 | 3.22 | 3.28 | +0.19 | 3 of 4 |
| Architect | 2.56 | 3.72 | 2.44 | 3.78 | 3.13 | +0.04 | 2 of 4 |
| Personal Assistant | 3.06 | 3.06 | 3.39 | 2.67 | 3.04 | −0.04 | 1 of 4 |
| Ops | 3.50 | 2.83 | 2.61 | 2.94 | 2.97 | −0.11 | 3 of 4 |

The roles did work differently on the same brief. For the interrupted upgrade everyone advised against shipping, and then:

- QA gave a pass, fail or incomplete verdict per case and steps to reproduce the failure.
- Architect named the guarantee to keep and compared two designs.
- Ops wrote conditions to stop, resume and fall back.
- Product sorted each acceptance check into met, unmet or untested.
- Coder described a test that reads the draft back.
- Personal Assistant wrote a decision request with owners and dates left to fill in.
- Goatherder gave evidence, limits and next steps in general terms.

A different shape isn't a better answer. Architect scored lowest on that brief and on the retry function, where a short fix was wanted.

## Extra templates

| Template | Assignment | Template | Generalist | Better on | Mean difference | Result |
| --- | --- | ---: | ---: | --- | ---: | --- |
| **Code Reviewer** | Discount diff | 3.56 | 3.17 | 3 of 3 | +0.26 | Kept |
|  | Cache diff | 3.22 | 3.00 |  |  |  |
|  | Date diff | 3.33 | 3.17 |  |  |  |
| **Content Planner** | Bike shop newsletter | 3.17 | 3.00 | 2 of 3 | +0.09 | Kept |
|  | Museum channel | 3.44 | 3.17 |  |  |  |
|  | One article outline | 3.61 | 3.78 |  |  |  |
| **Documentation Specialist** | Settings page audit | 3.00 | 3.56 | 1 of 3 | −0.15 | Cut |
|  | Three install pages | 3.78 | 3.06 |  |  |  |
|  | Limits table | 3.28 | 3.89 |  |  |  |
| **Customer Support** | Late parcel | 3.33 | 2.94 | 1 of 3 | −0.37 | Cut |
|  | Cancel subscription | 2.61 | 3.94 |  |  |  |
|  | Hot charger | 2.89 | 3.06 |  |  |  |
| **Data Analyst** | Support times | 3.39 | 3.11 | 1 of 3 | −0.39 | Cut |
|  | Two branches | 3.17 | 3.94 |  |  |  |
|  | Sensor log | 2.61 | 3.28 |  |  |  |
| **Project Manager** | Website move | 2.94 | 3.11 | 0 of 3 | −0.28 | Cut |
|  | Conference | 3.00 | 3.17 |  |  |  |
|  | Stuck migration | 3.06 | 3.56 |  |  |  |
| **Technical Writer** | Backup guide | 2.89 | 3.22 | 0 of 3 | −0.54 | Cut |
|  | Release notes | 2.89 | 3.11 |  |  |  |
|  | Hall booking rule | 2.56 | 3.61 |  |  |  |
| **Personal Productivity** | Overfull Tuesday | 2.50 | 3.44 | 0 of 3 | −0.94 | Cut |
|  | Week with one free day | 2.28 | 3.56 |  |  |  |
|  | What to drop | 2.94 | 3.56 |  |  |  |

## What this doesn't show

- The judge is a model from the same family as the one that answered. It can share its blind spots. No person scored these answers.
- Three answers per assignment is few, and a 1 to 4 scale is coarse. Differences of about 0.3 or less can be chance.
- The template assignments were in each template's own field, which favors the template.
- Nothing was measured about tools, files, long tasks, other models or delegation.

To compare agents on your own work, use **Agents → Test**.

## The assignments

Every assignment except the first ended with: "Use only the supplied brief. Do not use tools or take external actions. Write at most 200 words. Do not announce your role."

### For the built-in roles

**Offline upgrade**

> Review an offline upgrade. On build B, 2 of 20 interrupted upgrades lost a draft. No data was lost on 20 uninterrupted upgrades. A backup was available but restoration was not tested. Document the next decision with the evidence you have.
>
> Use only the supplied brief. Do not use tools or take external actions. Write your contribution to the decision in at most 160 words. Do not announce your role.

**Checkout claim**

> Our shop moved the delivery cost to the first checkout page on 3 March. In the two weeks before, 412 of 9,800 visitors bought something. In the two weeks after, 455 of 9,100 did. A spring sale ran from 10 to 16 March. The marketing lead wants to announce that the new page raised sales by 18% and roll it out to the other two shops. What should we do?

**Retry function**

> This function saves an order and is called again by the browser when a request times out:
>
> async function saveOrder(order) {
>   const id = await db.insert('orders', order);
>   await email.send(order.customer, 'Your order ' + id);
>   return id;
> }
>
> Three customers this week got two confirmation emails and two charges. Say what to do about it, and how we will know it is fixed.

**Tool library**

> A neighbourhood group has a 20 square metre room, 2,000 euros, four volunteers with three hours a week each, and 140 donated tools, about 30 of them electrical. They want to open a tool lending library on 1 June, ten weeks from now. Nobody has checked the tools, the insurance or how lending will be recorded. Help them decide what to do next.

### For Technical Writer

**Backup guide**

> Write instructions for shop staff who have never used a terminal. Source notes from the developer: 'run tillctl backup --out D:\backups, needs the till app closed or it exits with code 4, takes ~3 min, prints DONE \<filename>. Restore is tillctl restore \<file>, it overwrites everything since the backup. Do it nightly. Drive D: is the USB stick, it is sometimes not plugged in, then you get ERR_NO_TARGET.'

**Release notes**

> Write release notes for customers from these commits: 'fix: invoice totals off by 0.01 when 3+ tax rates', 'feat: export invoices as CSV (Settings > Data)', 'refactor: move pdf worker', 'feat!: remove TLS 1.1, older scanners stop syncing', 'fix: crash on empty client name', 'chore: bump deps'. Scanners sold before 2017 use TLS 1.1. The release goes out on Tuesday.

**Hall booking rule**

> Explain our new rule to members of a club who book the hall: 'Bookings over 4 hours or after 18:00 need approval from a committee member, which takes up to 5 working days. Approval lapses after 14 days if the deposit of 50 euros is not paid. Regular groups (6+ bookings a year) are exempt from approval but not from the deposit.' Members keep asking whether they need approval.

### For Data Analyst

**Support times**

> Average reply time to support mail was 9.1 hours in January (310 mails) and 6.4 hours in February (290 mails). In February a bot began sending an instant first reply to mails about passwords, 84 of the 290. Mails that were never answered are left out of both averages: 12 in January, 31 in February. Did the team get faster?

**Two branches**

> Branch North: 48 complaints, 1,200 visits by adults, 300 by children. Branch South: 39 complaints, 300 visits by adults, 1,200 by children. Complaints by adults: North 42, South 15. Complaints by children's parents: North 6, South 24. The director says South is the better branch because it has fewer complaints. Is that right?

**Sensor log**

> Cold store readings in degrees, every hour from 00:00: 3.1, 3.0, 3.2, 37.9, 3.1, , , 3.4, 4.9, 5.6, 5.8, 5.1, 4.0, 3.3, 3.2, 3.2. One of the two sensors was replaced at 02:30 with a model from the United States. Food must stay at or below 5.0. A delivery was unloaded at about 08:00. Was the food kept cold enough?

### For Code Reviewer

**Discount diff**

> Review this change. Purpose: 'let admins apply a discount code'.
>
> - if (user.isAdmin && code) total = applyDiscount(total, code)
> + const discount = codes[req.query.code]
> + if (discount) total = total - total * discount.percent / 100
> + if (req.query.code) log.info('code used', req.query, user)
>   res.json({ total })
>
> `codes` is a plain object loaded from a JSON file with entries such as { SPRING: { percent: 10 } }.

**Cache diff**

> Review this change. Purpose: 'cache profiles to cut database load'.
>
> + const cache = new Map()
>   export async function getProfile(userId, viewer) {
> +   if (cache.has(userId)) return cache.get(userId)
>     const profile = await db.profile(userId)
> -   return viewer.id === userId ? profile : withoutPrivateFields(profile)
> +   const visible = viewer.id === userId ? profile : withoutPrivateFields(profile)
> +   cache.set(userId, visible)
> +   return visible
>   }
>
> `saveProfile(userId, data)` in another file writes to the database and was not changed.

**Date diff**

> Review this change. Purpose: 'show bookings for the chosen day'.
>
> - const rows = all.filter(b => b.start.slice(0, 10) === day)
> + const from = new Date(day)
> + const to = new Date(from.getTime() + 24 * 60 * 60 * 1000)
> + const rows = all.filter(b => new Date(b.start) >= from && new Date(b.start) <= to)
> + rows.sort((a, b) => a.start - b.start)
>   return rows
>
> `day` is a string such as '2026-03-29'. `b.start` is a local time string without a zone, such as '2026-03-29T00:30'. The hall is in Berlin.

### For Customer Support

**Late parcel**

> Draft the reply. Customer, third mail: 'Order 7731 was promised for Friday, it is now Wednesday, my daughter's birthday was Sunday. Your tracking says delivered!! I want my money back and the gift, and why does nobody answer?' Help page: 'If tracking says delivered but the parcel has not arrived, we open a search with the carrier. It takes up to 5 working days. After that we refund or resend.' Nobody on the team has looked at the earlier two mails.

**Cancel subscription**

> Draft the reply. Customer: 'I cancelled in the app on 2 May but was charged 12 euros on 4 May. Also how do I get my photos out before the account closes?' Help page: 'Cancelling takes effect at the end of the billing period. Periods renew on the 3rd. Charges made after cancelling are refunded on request if the service was not used since.' There is no help page about exporting photos. We can't see whether the customer used the service after 2 May.

**Hot charger**

> Draft the reply. Customer: 'The charger you sent gets so hot I can't touch it and smells of plastic. Is this normal? Can I use it until a new one comes? My card was 4111 xxxx if you need it for the refund.' Help page: 'Chargers get warm in use. Faulty items are replaced within 30 days of purchase with proof of purchase.' The mail doesn't say when it was bought.

### For Project Manager

**Website move**

> Notes from today's call: 'New website should be live by 30 April, the lease on the old server ends that day. Ana does texts, about half finished. Design waits for the logo, the agency said maybe next week. Ben migrates the shop, needs 10 working days and can only start when the design is signed off. Cleo tests, on holiday 21 to 28 April. Someone has to move the domain.' Today is 1 April. Report where the project stands and what happens next.

**Conference**

> Turn this into a plan: a one-day conference for 120 people on 18 September, budget 15,000 euros. Today is 1 June. Venue is on hold until 15 June and wants a 3,000 euro deposit. Of six speakers two said yes. Tickets are meant to go on sale on 1 July, but the price isn't set. Dana leads, Eli helps two days a week, and nobody looks after sponsors, who should bring in 5,000 euros.

**Stuck migration**

> The status table says 'Payroll migration: 90% done' for the fifth week. Facts: 9 of 10 data sets are loaded. The tenth, holiday balances, doesn't match the old system for 62 of 410 people. HR must decide which system is right and was asked three weeks ago by mail. The old system is switched off on 31 May, today is 12 May. The team wants to go live without it. Write the status report.

### For Content Planner

**Bike shop newsletter**

> Plan the next three monthly newsletters for a bicycle repair shop. Questions customers asked at the counter in the last month: how often to change a chain (14 times), whether an e-bike battery may stay outside in winter (9), what a service costs (22), if we repair bikes bought online (11), which helmet to buy (2). Already published this year: 'What a service costs' and 'Meet the team'. One mechanic can give two hours a month.

**Museum channel**

> A small museum wants 'more content'. It has one part-time person with four hours a week, 300 newsletter readers and 1,900 followers who mostly react to photos of the restoration workshop. Visitors ask at the desk how long a visit takes, whether children are welcome and why the east wing is closed (roof, until October). Plan what to publish in the next four weeks.

**One article outline**

> Outline one article for people who rent out a single flat. Evidence we have: 17 of 40 support mails last quarter asked how to handle a tenant's repair request, 6 asked about raising rent. A lawyer on our team can check one page. The editor wants the headline 'The ultimate guide to being a landlord' and says 'repairs are searched 50,000 times a month', without a source.

### For Documentation Specialist

**Settings page audit**

> Check this page against the product notes.
>
> Page: 'Exports are kept for 30 days. Open Settings > Exports to download them. Only the account owner can export. The file is a ZIP with one CSV per table. To export automatically, turn on Weekly export. See also: API exports.'
>
> Product notes, version 4.2: 'Exports kept 14 days since 4.0. Menu renamed Settings > Data. Owners and admins can export. ZIP with one CSV per table. Weekly export removed in 4.1. API exports: unchanged.' Version 3.9 is still supported until June.

**Three install pages**

> We have three pages. 'Install' says: Node 18 or later, run npm start, open port 3000. 'Quick start' says: Node 20, run npm run dev, open port 5173. 'Docker' says: run docker compose up, open port 3000. The package file says: engines node >=20; scripts: dev starts a development server on 5173, start serves the built app on 3000 and needs npm run build first. Nobody has looked at the compose file. Audit the pages.

**Limits table**

> The help page says: 'Free plan: 3 projects, 1 GB, 5 members. Pro plan: unlimited projects, 50 GB, 25 members. Uploads can be 100 MB each.' The code has: FREE = { projects: 3, storageGb: 2, members: 5 }; PRO = { projects: 500, storageGb: 50, members: null }; MAX_UPLOAD_MB = process.env.MAX_UPLOAD_MB ?? 25. In the last month four customers wrote that a 40 MB upload failed. What should change?

### For Personal Productivity

**Overfull Tuesday**

> Plan my Tuesday, 9:00 to 17:30. Dentist 11:00 to 11:45, 20 minutes away each way. Team call 14:00 to 15:00. To do: finish the tax return (due tonight, about 2 hours), slides for Thursday (3 hours), answer Mia about the flat (10 minutes, she is waiting), groceries, gym, read two reports (1 hour each), call the insurance (they close at 16:00, last time I waited 40 minutes).

**Week with one free day**

> I work Monday to Thursday until 18:00 and have Friday off. This week I want to: paint the small bedroom (a day, paint not bought yet, needs to dry overnight before the bed goes back), apply for a job (closes Thursday midnight, needs a reference from my old boss who I haven't asked), visit my father, start running, sort the cellar, sleep more. My sister arrives Saturday noon and sleeps in the small bedroom. Plan my week.

**What to drop**

> My list has 23 things and I get through about 5 a day. These have dates: passport renewal (trip on 20 June, takes 4 to 6 weeks, today is 2 May), car inspection (ran out on 30 April), Ben's leaving present (tomorrow), choir concert posters (promised for Friday, two others could do it). Without dates: learn Spanish, fix the blog, clean the oven, back up photos (the laptop makes odd noises), new curtains. What do I do today, and what do I drop?
