---
name: Team access
description: Shared team access scope and preview cookie behavior
---

The existing `team` credential is the administrator bootstrap account. It manages individually named accounts; dashboard exports require an individual account and are attributed to its username. Each individual account has a separate 1,000-row calendar-month allowance per table.

**Why:** The user chose individual usernames and passwords, with a separate monthly row limit for each table.

**How to apply:** Keep dashboard data behind server-side authentication and keep account creation restricted to the administrator. Do not add public signup. Never put passwords in client code or memory.

The development HTTPS preview proxy changes outgoing `SameSite=Lax` cookies to `SameSite=None`.

**Why:** During login verification, the same sign-out request returned Lax through the local shared proxy and None through the external development preview. Secure and HttpOnly remained intact.

**How to apply:** Compare value-redacted cookie attributes through both proxies before changing application cookie policy. Preserve independent same-origin write checks; do not weaken request protections to work around preview behavior.
