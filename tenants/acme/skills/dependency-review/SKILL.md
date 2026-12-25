---
name: dependency-review
description: Judging whether an open-source library may be adopted
---
Company rules for adopting an open-source library (invented, for the example).

- Say what the library is for in one sentence, from its own documentation, not from its name.
- Licence: permissive (MIT, BSD, Apache-2.0, ISC) may be adopted. A copyleft licence (GPL, AGPL, LGPL, MPL, EUPL) needs the legal team before any use. No licence, or one you cannot find, means do not adopt.
- Maintenance: look for how releases are made and how it is tested. If the documentation says it is archived, deprecated or looking for a maintainer, say so first.
- Weight: note what it depends on. A library that pulls in many other packages for a small job is a reason to say no.
- Never give a verdict on what you did not find. Write "not found" for that part, and let the verdict be "needs a human".
- The verdict is one of: adopt, adopt with conditions, do not adopt, needs a human. Give the reasons in that order.
