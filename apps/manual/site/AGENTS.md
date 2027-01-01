# For agents that read this manual

This site is the user manual of the agent platform's console. It is for people, and says what they see and press there.
Nothing can be done from here: it has no API, no account and nothing of any organization, and needs no sign-in.

## How to read it

- Every page is there as Markdown: put `.md` after the page's address, such as `./approving.md`, or name
  `text/markdown` in the `Accept` header, with no lower `q` than the rest. Both give the same words as the page, without the menu.
- [llms.txt](./llms.txt) lists every chapter with a line about it. [index.md](./index.md) is the first page, which says
  where each role begins.
- `./search.json` has the text of every part of every page, each with the address of the page for people, to
  search in at once.
- Each page says in its `Link` header where its Markdown and `llms.txt` are.

## Which chapter answers what

- What a word means (agent, tool, job, run, approval): [The idea in five words](./the-idea-in-five-words.md)
- Something failed, or a button is missing: [When something does not work](./when-something-does-not-work.md)
- Writing an agent as files: [Write agents with an AI assistant](./write-agents-with-an-ai-assistant.md)
- Writing a tool: [Write a tool of your own](./write-a-tool-of-your-own.md)

What you may see and do in the console depends on a person's role: say which role a step needs when you explain it.
The manual is of the version that is installed here, so read it here rather than from memory. Links to
GitHub lead to the newest source, which may be ahead of it.
