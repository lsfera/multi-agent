# User manual

For everyone who uses the console: people who approve what agents do, start them, build them or are answerable for them.
You need no code for anything here. Names in bold are what you see on the screen.

- [The idea in five words](#the-idea-in-five-words)
- [Signing in, and what your role shows you](#signing-in-and-what-your-role-shows-you)
- [Approving](#approving) · [Running a job, or chatting](#running-a-job-or-chatting) · [Reading a run](#reading-a-run)
- [Seeing how it goes: the dashboard](#seeing-how-it-goes-the-dashboard)
- [Your first agent, from a ready-made pack](#your-first-agent-from-a-ready-made-pack) ·
  [Building one yourself](#building-one-yourself)
- [Admitting a job](#admitting-a-job) · [Keys](#keys) · [Limits](#limits)
- [When something does not work](#when-something-does-not-work)

## The idea in five words

| Word | What it is |
| --- | --- |
| Agent | instructions for a model, the tools it may use, and what it must answer |
| Tool | one thing an agent may do in another system, such as "read an invoice" or "send a refund" |
| Job | when an agent runs and what it is given: by hand, in a chat, on a schedule, or when another system sends an event |
| Run | one time an agent worked, with a record of everything it did |
| Approval | a person's yes, which an agent waits for before it changes something |

Three rules hold everywhere:

1. An agent reads by itself and changes nothing by itself. Each change waits for a person. The one exception is a
   change a manager has let a scheduled job make alone.
2. A job runs for nobody until a manager admits it, exactly as it is. If anything about it changes, it stops until a
   manager has looked again.
3. Everything is kept. What was asked, read, decided and by whom stays on the run's page and cannot be edited.

## Signing in, and what your role shows you

Choose **Sign in** and use your organization's account. Your organization gives you one or more roles, and the menu shows
only what they let you do. To get another role, ask whoever manages accounts; it is not set in the console.

**User manual**, below the menu, opens this text in a tab of its own, at the chapter about the page you are on. There you can
search it.

The menu has up to five sections: **Work** is what comes in, **Overview** how it goes, **Connect** the systems that agents
reach, **Build** the agents and their jobs, **Govern** keys and limits. Choose a section's name to fold it, and again to open
it. A folded section still shows the page you are on, and how many approvals wait. Your name, at the bottom, folds the
theme and **Sign out** in the same way, and the line above it is dragged up and down to give them more or less room.

| Role | What it is for | Starts at |
| --- | --- | --- |
| Approver | says yes or no to what agents want to change | **Approvals** |
| Operator | starts jobs, watches runs, stops one that goes wrong | **Runs** |
| Tenant admin | builds: connects systems, makes agents and jobs, sets the limits | **Start** |
| Manager | decides which jobs may run, for whom, and with which keys | **Start** |

On a development platform there are no accounts: **Sign in** offers demo people instead. Alice approves, Bob operates,
Carol is the tenant admin and Mia the manager. Olga runs the platform and has no role in any organization.

## Approving

An agent that wants to change something stops, and its question appears under **Approvals**. The number in the menu says
how many wait for you. The one whose time is up first stands at the top. If your organization has a chat channel for it, a
message there says what waits, and leads here.

![An approval: what the agent wants to do, for whom, the amount, and the buttons to approve or reject it](images/approving.png)

1. Read the card from the top: what it would do, and how much it would move.
2. Read who asked, how long there still is to answer, and the details below. **See what the run did so far** shows what the
   agent read before it asked.
3. Give a reason if you like, then choose **Approve** or **Reject**.

What happens next:

- **Approve**: that one change is made, and the run goes on. The next change asks again.
- **Reject**: nothing is changed, and the run ends there. Start the job again if it should be tried differently.
- Nobody answers in time: the same as a rejection. How long an agent waits is part of the agent: one hour for those
  made in the console, unless it was set otherwise.

If separation of duties is on, you cannot decide what you asked for yourself, and the card says so. An amount over your
tenant's limit never reaches you: the agent is refused before it can ask.

The amount on the card is what the agent worked out, and your yes is the last check on it. If it is money, compare it with
where it came from.

## Running a job, or chatting

**Jobs** lists what you may see. On a job's card:

- **Run now** starts it and opens the run's page.
- **Open in chat** is there instead when the agent talks with you.
- **Pause schedule** stops it from starting by itself until you choose **Resume schedule**. A run under way goes on.

You see only the buttons your roles were given for that job. If one is missing, ask a manager.

Under **Chat**, choose an agent, write your first message and choose **Start chat**. The agent may ask you questions; only
you can answer them. It still stops for an approval before it changes something. If you may give it yourself, it asks in
the chat; if not, it waits for an approver. A chat that waits for you says for how long: after that it ends by itself.
**End chat** stops it at once.

![A chat on the left, with the agent's question; on the right what its run does](images/chat.png)

A chat stands beside what its run does. Drag the line between them to give either more room (or, with the line chosen by the
Tab key, use the arrow keys). The menu's edge is dragged the same way, on every page. **Menu**, **Chat** and **Run** hide and
show each part. **Maximise chat** and **Maximise run** leave that one alone on the page until you choose the same button
again. **Restore layout** puts everything back as it first was, the menu too. Your browser remembers the layout.

## Reading a run

**Runs** lists every run you may read, newest first: the name of its job, the first signs of its id, and under them what
it was started with, such as the first message of a chat. **Waiting for a person** and **Failed or stopped** narrow the list,
and you can search by run, agent, person or subject. The page of a run follows it live:

- **Input** and **Result**: what it was given and what it answered;
- **Timeline**: how long each step took, and how long it waited for a person;
- **Event history**: every step in order. Open one to see exactly what was sent to the model or a tool and what came back.

![A run's page: how it ended, how long it took, what it was given, its result and its timeline](images/run.png)

A run that says "waiting for its turn" has not begun: its job, or your organization, has as many runs at work as it may.
It starts by itself when one of them ends or waits for a person. You need not start it again.

**Kill run** stops it for good. A change that was already sent is not undone.

A run says how it ended:

| It says | What happened | What to do |
| --- | --- | --- |
| succeeded | it finished and answered | read the **Result** |
| rejected | a person refused a change | read the reason on the run's page |
| approval timeout, input timeout | nobody answered in time | start it again when someone can |
| denied | a rule refused a call: an amount over the limit, or data the agent may not have | the tenant admin checks the limit and the agent |
| step limit, budget exceeded | it used all its steps or tokens | the tenant admin gives it more, or a smaller task |
| parked | it could not go on, and changed nothing it does not show | read the last step; often a system was down |
| escalated | a change may or may not have been made | look in the other system before you start it again |
| cancelled | someone stopped it | |
| would write | a trial reached its first change and stopped there, as trials do | read what it would have sent |
| unrecorded | a test needed an answer that was not recorded when it was kept | see what changed; keep a new test if that is right |

## Seeing how it goes: the dashboard

**Dashboard** counts for you what the agents of your organization do. It has numbers and the names of jobs, agents and
models, and nothing of what any run was about; so managers have it too, who do not read runs.

**Now** changes by itself: how many runs are at work, and of how many at once; how many wait for their turn, for an
approval or for a person's answer, and since when.

**Over time** is the last **24 hours**, **7 days**, **30 days**, **90 days** or **12 months**, up to this moment, in your own time zone:

| Chart | What it says |
| --- | --- |
| How runs ended | **Succeeded**: it finished and answered. **Stopped**: a person refused, did not answer or cancelled it. **Went wrong**: everything else in the table above, which somebody should look at |
| How long they took | **Half done within** is the usual time. **95 of 100 done within** shows the slow ones. Waiting for a person counts |
| Tokens the models used | what models read and wrote, which is what they are paid by. A run's are counted within a minute of its end |
| Approvals asked for | how they were answered, and those that nobody answered before the run ended |

![The chart of how runs ended, day by day](images/dashboard.png)

Point at a chart, or go through it with the arrow keys, to read the numbers of one day; **As a table** has all of them.

- Below the charts are the same numbers by job, by agent and by model. Choose a job or an agent to see only that one; its
  number of runs opens the newest of them, if you may read runs.
- A team counts as one run. Its members count under **By agent**, each time they were given a task.
- **Trials and tests too** adds what was only tried. It costs tokens as well.
- What you chose is in the page's address, so a link you send shows the same.

**Installation** is the same for every organization on the platform together, and only those who run the platform have it.
It shows the organizations' names (there they are called tenants) and numbers, and nothing of what their agents do. It also says what each has going now, and
how the machines are doing.

## Your first agent, from a ready-made pack

A pack is an agent with all it needs: the connection to a system, its instructions and its job. You need a tenant admin
and a manager. On a development platform, that is Carol and Mia.

If nothing under **Packs** fits, ask a developer for one as a file: `pnpm author new holidays` and `pnpm author zip holidays` make
a small one that answers questions about public holidays, with no key.

As the tenant admin:

1. Open **Packs**. For a pack that came as a file, choose the file under "Upload a pack". This installs nothing yet.
2. Choose **Preview and install**. Fill in its settings, if it has any, and choose **Preview**.
3. Read the preview. **What its agents are told** holds every instruction. If something is in the way, the preview says
   what, and who can solve it.
4. Choose **Install**. All of it is added, or nothing is. **Still to do** lists what is left, such as a key.
5. Open **Agents** and choose **Try** on the agent, then **Start trial**. A trial reads for real, and stops before its
   first change to show what it would have sent.

![The preview of a pack: its settings, what it adds, and what is left to do afterwards](images/pack.png)

As the manager: open **Jobs**, find the job and [admit it](#admitting-a-job). As someone you let run it: **Run now**.

Later, **Packs** offers an **Upgrade** when there is a new version, and **Remove** takes all of it away. Both show a preview
first. The parts of a pack cannot be edited one by one. **Detach** gives that up: the parts become yours to edit, and
there are no more upgrades.

## Building one yourself

The **Start** page keeps a list of these steps, ticks off what is done and marks the next one.

1. Give agents tools. Under **APIs**, choose **New API integration** and follow the steps with the system's OpenAPI
   document, which its developers have. Tick only the operations the agent needs, and describe each for someone who has
   never seen the system: the model chooses by these words. For one that moves money, set **Money at stake**. **Edit**
   changes it later; the document is needed again only to add an operation, to change which values the agent gives, or
   when the system changed. **Try it**, beside an operation that only reads, asks the system once with the values you
   give, and shows what an agent would be given, or why there is no answer: a wrong key, an address nobody may reach.
   **Delete** stops an API at once, and says first how many agents will stop working without it.
   Under **Catalog** are ready-made tools somebody has reviewed.
2. Make an agent. Under **Agents**, choose **New agent**. Write **Instructions** as you would for a new colleague: the
   goal, the steps in order, where each value comes from, what to do when nothing is found. Choose its tools and what it
   must answer.
3. Try it, with **Try**. Read the run, change the instructions, try again.
4. Keep a good run as a test. On the run's page, **Keep as a test**. Under the agent's **Tests** you can then check that
   a later change has not made it worse. A test keeps what the run read, customer data included.
5. Make a job for it. Under **Jobs**, choose **New job**: how it starts and what it is given.
6. Have a manager admit the job.

A rule that several agents follow belongs under **Skills**: write it once and choose it in each agent. It is followed as
instructions are, so write only what you would tell an agent directly.

Aim for one change in each run. A refused approval ends the run, so an agent with five changes to make may stop at the
second.

A developer can write the same as files, with the help of an AI assistant:
[write-agents-with-ai.md](write-agents-with-ai.md).

### An agent on another platform

An agent can also hand tasks to an agent that runs elsewhere and speaks A2A. The tenant admin adds each one once:

1. Under **Remote agents**, choose **New remote agent** and paste the address of its agent card, which whoever runs it
   gives you. If they also gave you a secret to send with each call, choose its name under **Token it is asked with**.
   Whoever runs the platform stores it and says which hosts it may be sent to.
2. Choose **Read the card**. The page shows what the other side says of itself: take it as a claim, not as instructions.
   Choose one of its skills. If the card cannot be read, the page says why, and you can type the skill's id by hand.
3. Give it an id. Under **What your agents are told it does**, say what to send and what comes back: it starts as the
   other side's words, and you answer for it. Choose **What may be sent to it**, and how long a task may take.
4. Choose **Save remote agent**. Then, under **Agents**, tick it under **Remote agents** in the agent that may ask it.

What an agent writes in a task leaves this platform for that host, and a trial stops before it asks. One you added has
**Edit** and **Delete** on its card. It cannot be deleted while an agent names it, and a job whose agent asks it has to
be admitted again after a change. One marked **from git** is changed by a developer.

## Admitting a job

Admitting is a manager's decision that this job, exactly as it is, may run. **Start** lists the jobs waiting for you,
those that changed since you last admitted them first.

1. On the job's card under **Jobs**, read what its agent is told, what it may call and who starts it.
2. If the job has a test, choose **Test this release**. The run reads for real and changes nothing.
3. Choose **Admit to catalog** and tick, for each role, who may view, edit and run it. Editing here means pausing its
   schedule. Nothing is granted unless you tick it.
4. For a job on a schedule you can also name changes that need no approval. Tick one only if you would approve it every
   time without looking. The tenant's limit still holds.
5. Choose **Save assignments**.

![A job's card with the table of roles, who may view, edit and run it](images/admitting.png)

The job stops when anything it is made of changes: its agent, a skill, the system it calls, a remote agent it asks or a
key. That is on purpose. Look at what changed and admit it again. **Remove from catalog** stops it for good.

## Keys

**Keys** shows which key each model, database and system is reached with. You see names only, never a key itself; whoever
runs the platform stores those. The tenant admin sets the keys for everyone. A manager can give a team or a job its own,
where the tenant admin has allowed it. A job whose key changes has to be admitted again.

## Limits

Under **Tenant settings**, a tenant admin sets two rules for every agent:

- **Separation of duties**: nobody approves their own request.
- **How much one call may move**: at most 1000 unless you change it, in the currency of the system it is sent to. No approval
  lifts it. A new limit holds at once, also for runs under way.

![Tenant settings: who may approve, and how much one call may move](images/limits.png)

**Who is told that an approval waits**, on the same page, says whether your organization has a chat channel for it, and whether
the channel takes the messages. Whoever runs the platform sets it.

## When something does not work

| What you see | Why, and what to do |
| --- | --- |
| A page or a button is missing | your role does not have it, or a manager did not give your role that job |
| An agent says **waiting for the worker**, or admitting a job says its agent is not registered | the program that runs agents has not picked it up. Wait a few seconds; after a minute, tell whoever runs the platform |
| A run stays at "Waiting for the run to start…" | the same |
| A job says **changed since admitted** | something in it changed: a manager looks and admits it again |
| A trial ends at a change | that is all it does: a trial never changes anything |
| A remote agent says **Not asked** | its secret may no longer be sent to its host: whoever runs the platform allows it again, or a tenant admin edits it and chooses another |
| A server in the **Catalog** says **not answering** | the other system is down or its key is wrong; other tools go on working |
| It says it is installed on only some of the machines | it works: runs use it where it is. The list below says what is wrong on the others. If it stays so, tell whoever runs the platform |
| "Your organization is being moved" | whoever runs the platform is taking it to another installation. Runs under way finish and approvals can be answered; nothing new starts. It is usually a matter of minutes |
| "Your organization has moved" | it works at another address now: **Go to its new address**, and keep that one. What you see at the old one no longer changes |
| "The platform cannot be reached" | it is restarting, or your connection is down. The page asks again by itself, or press **Try again**; runs go on without the console |
| "The platform is not answering" | a part of it is restarting, or your connection is down. The page keeps what it last read, reads it again every few seconds, and the line goes when there is an answer |
| "The platform did not answer. Look whether this was done before you do it again" | the same, just when you changed something: it may have been done or not. Wait until the page is up to date and look, then do it again if need be |

When you ask for help with a run, send the address of its page. It holds everything, and only people who may read the run
can open it.
