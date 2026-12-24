---
name: write-tool
description: Write, change or check a tool of one's own for this platform's agents, in Python or another language (a small MCP server in an image). Use when an agent needs something that no API integration, database query or catalog server gives it, or when someone asks why `pnpm author check-tool` refuses a tool.
---

# Write a tool

A tool is a function an agent may call. Here it is a small server in a container image, so it can be in any language.
There is a starter in Python. The platform supplies the rest: who may use it, who approves a change, the limits, the
record of every call.

The kit is a command, run from the repository's root. It needs Docker, and not Python. `check-tool` and `draft-manifest`
build and run the code in the folder: say so before the first time, and never run them on code nobody has read.

## First: is a tool of one's own needed?

| The agent needs | Use |
| --- | --- |
| an HTTP service that has an OpenAPI document | an API integration, with no code: the skill `write-agent` |
| data in PostgreSQL | a data source (`docs/database.md`), with no code |
| something a reviewed catalog server already does | that server (`mcp-catalog/`, `docs/mcp.md`) |
| a calculation a model gets wrong, a format nobody else reads, a system without an API | a tool |

## Work in this order

1. **Agree on what it does.** What it takes, what it answers, what it may change, which system it calls and with which
   key. Do not invent a rule, an address or a secret's name: ask.
2. **Start it**: `pnpm author new-tool <folder>`. The folder's name is its id.
3. **Write the function** in `tool.py` and give it to `TOOLS`. Leave `server.py` as it is: it is what keeps strangers out.
   A new package goes in `requirements.in`; the Dockerfile's first lines say how to write `requirements.txt` from it.
4. **Say what it needs** in `entry.json`: what it may reach (`network`), its settings (`env`) and its secrets by name.
5. **`pnpm author draft-manifest <folder>`** writes `manifest.json` from the running server: parameters, fields of the
   answer, digests. It leaves four things to the person, and so must you. Propose them, and say that you did:
   - `sideEffect`: `write` if a call changes anything anywhere, else `read`;
   - `classification`: how private the most private thing it answers is;
   - `capability`: what an agent must be allowed to do to be given it;
   - `description`: what the model reads when it chooses a tool. The draft takes it from the function.
6. **Put examples** in `examples.json`: a usual call, and one where the answer is "no".
7. **`pnpm author check-tool <folder>`** after every change. Settle everything under "Worth a second look".
8. **Hand it over.** Say what it reaches, what it changes, which secrets it needs, and what you decided for the person.

After any change to a function's parameters, run `draft-manifest` again: the platform refuses a server that is not what
its manifest says. It keeps what a person wrote, and never shows an agent more than before without saying so.

## What makes a good tool

- **It does one thing, and its types say what.** A parameter is a text, a number or a yes or no; an answer is an object
  of those, or a list of such objects. For a list or a file, take an id and fetch it inside.
- **What the agent should know is an answer.** An exception reaches it only as "the call failed". "No such customer" is
  an answer with a field that says so; a system that is down is an exception.
- **Answers are small.** At most 32 KB are taken, and a model is shown the first 6,000 characters. Give the ten best and
  say how many there are.
- **It is quick.** A call has 4 seconds, a read up to 30 with `timeoutSeconds`. Give every call of yours to another
  system a time limit below that.
- **It keeps nothing between calls.** One server answers all runs of a tenant, may be restarted at any time, and cannot
  write to its disk. `/tmp` is 16 MB and goes with it.
- **It checks what it is given.** The arguments are written by a model that may have read a hostile text. Never build a
  command, a query or an address out of them.
- **It writes no secret and no personal data to its log.** An exception's text goes there too.

## A tool that changes something

Every call waits for a person, who sees the ids and the amount. The manifest must say how a repeat is handled, because a
call whose answer is lost is a doubtful one:

- `"ledger"`, the usual choice: the platform sends the call at most once, and leaves a doubtful one to a person;
- `{ "argument": "<name>" }` if the system takes a key and acts once per key. Only after seeing it do so.

Let the tool write the text and the rules, and the agent fill in the values: an agent that may write any mail to anybody
will.

## An example

A reminder by mail, sent through the company's mail server. It needs the network and a password, and it changes something.

```python tool.py
"""Reminds a customer of an invoice, by mail."""

import os
import re
import smtplib
from email.message import EmailMessage
from typing import Annotated

from pydantic import BaseModel, Field

HOST = os.environ["MAIL_HOST"]
SENDER = os.environ["MAIL_SENDER"]
PASSWORD = os.environ["MAIL_PASSWORD"]


class Reminder(BaseModel):
    sent: bool
    problem: str | None = None


def send_reminder(
    invoice: Annotated[str, Field(description="The invoice's id, such as INV-1042")],
    to: Annotated[str, Field(description="The customer's mail address")],
    amount: Annotated[float, Field(description="What is still to be paid, in euros")],
) -> Reminder:
    """Sends a customer the usual reminder of one unpaid invoice."""
    if not re.fullmatch(r"INV-\d{1,10}", invoice):
        return Reminder(sent=False, problem="An invoice's id looks like INV-1042")
    if not re.fullmatch(r"[^\s@,;<>]+@[^\s@,;<>]+", to):
        return Reminder(sent=False, problem="That is not one mail address")
    mail = EmailMessage()
    mail["From"], mail["To"], mail["Subject"] = SENDER, to, f"Reminder: invoice {invoice}"
    mail.set_content(f"Our invoice {invoice} over {amount:.2f} euros is still open. Please pay it within 7 days.")
    with smtplib.SMTP_SSL(HOST, timeout=3) as server:
        server.login(SENDER, PASSWORD)
        server.send_message(mail)
    return Reminder(sent=True)


TOOLS = [send_reminder]
```

```json entry.json
{
  "id": "invoice-mail",
  "title": "Invoice reminders by mail",
  "publisher": "Example Ltd",
  "description": "Sends a customer the usual reminder of an unpaid invoice.",
  "license": "Internal use",
  "source": { "kind": "manual" },
  "version": "1.0.0",
  "port": 8000,
  "auth": "oidc",
  "args": [],
  "env": { "MAIL_HOST": "mail.example.com", "MAIL_SENDER": "billing@example.com" },
  "network": "open",
  "secrets": {
    "MAIL_PASSWORD": {
      "slot": "mcp.invoice-mail.password",
      "defaultName": "invoice-mail-password",
      "description": "Password of billing@example.com on the mail server"
    }
  },
  "assessment": [
    "Sends one fixed text: the agent chooses the invoice, the address and the amount, never the words.",
    "Reaches the internet, because the mail server is there. It calls nothing else."
  ]
}
```

What a person decided in `manifest.json`, over the draft:

```json decided
{
  "sideEffect": "write",
  "idempotency": "ledger",
  "classification": "confidential",
  "capability": "reminders.send",
  "summaryFields": ["invoice", "amount"],
  "amountField": "amount"
}
```

```json examples.json
[
  {
    "tool": "invoice-mail.send_reminder",
    "arguments": { "invoice": "INV-1", "to": "test@example.com", "amount": 80 },
    "answer": { "rows": [{ "sent": true }] }
  }
]
```

To check it, the secret is given as the platform reads it: `SECRET_INVOICE_MAIL_PASSWORD=... pnpm author check-tool
<folder>`. The example is not run, because it would send a mail; `--writes` runs it, for real. Ask before you use that.

## What goes wrong, and why

| The check says | Usually |
| --- | --- |
| it lets a caller in with … | `server.py` was changed. Take it from a new tool |
| the server is not what manifest.json says | a function's parameters changed, or another version of `mcp` was installed: draft again, and read the change |
| the server does not stay up | a setting or secret is missing, or it writes to its disk when it starts |
| … failed (server_error) | an exception, whose text follows. If the agent should know, answer it instead |
| … failed (bad_result) | an answer that is too large, or not the fields of the manifest |
| the server stopped during the call | it crashed or took more than its memory: `"limits": { "memoryMb": 512 }` in `entry.json` |

A finished tool runs for nobody yet. Its image is pushed to a registry, `pnpm author pin-tool <folder> <image>` tries that
image and writes it into the catalog, a tenant administrator grants it, and a manager admits the job that uses it
(`docs/write-tools.md`). Pushing an image publishes the code in it: never do that without being asked to. A changed tool
needs another `version`, in `entry.json` and `manifest.json`.
