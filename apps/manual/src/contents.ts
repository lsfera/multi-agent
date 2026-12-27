// What is in the manual, and in what order. The words are in docs/: a chapter here is a section of the user guide, by its
// heading, or a guide of its own, by its file. The tests hold this list to the guide, so that no section is left out.

/** The user guide, whose sections are chapters each. */
export const GUIDE = "user-guide.md"
/** Guides that are one chapter each. */
export const GUIDES = ["write-agents-with-ai.md", "write-tools.md"] as const
/** The pictures that the guides show, beside them in docs/. */
export const PICTURES = "images"

/** Where a link leads that is to a file of the repository and to no chapter. */
export const REPOSITORY = "https://github.com/lsfera/multi-agent/blob/main/"

export interface Chapter {
  /** The heading of a section of the user guide, or the file of a guide. */
  readonly of: string
  /** One line for the first page: what a reader finds there. */
  readonly about: string
}
export interface Part {
  readonly title: string
  readonly chapters: ReadonlyArray<Chapter>
}

export const PARTS: ReadonlyArray<Part> = [
  {
    title: "Start here",
    chapters: [
      { of: "The idea in five words", about: "Agent, tool, job, run, approval, and the three rules that always hold" },
      { of: "Signing in, and what your role shows you", about: "The menu, and what each role is for" }
    ]
  },
  {
    title: "Every day",
    chapters: [
      { of: "Approving", about: "Say yes or no to what an agent wants to change" },
      { of: "Running a job, or chatting", about: "Start a job, talk with an agent, arrange the page" },
      { of: "Reading a run", about: "What an agent did, step by step, and how it ended" },
      { of: "Seeing how it goes: the dashboard", about: "How many runs, how they ended, how long they took" }
    ]
  },
  {
    title: "Making agents",
    chapters: [
      { of: "Your first agent, from a ready-made pack", about: "Install an agent with all it needs, and try it" },
      { of: "Building one yourself", about: "Connect a system, write the instructions, try, test, make a job" }
    ]
  },
  {
    title: "Being answerable for them",
    chapters: [
      { of: "Admitting a job", about: "Decide what may run, for whom" },
      { of: "Keys", about: "Which key each system is reached with" },
      { of: "Limits", about: "What no agent may do, whoever approves it" }
    ]
  },
  {
    title: "Help",
    chapters: [
      { of: "When something does not work", about: "What you see, why, and what to do" }
    ]
  },
  {
    title: "For developers",
    chapters: [
      { of: "write-agents-with-ai.md", about: "An agent as files, with the help of an AI assistant" },
      { of: "write-tools.md", about: "A tool of your own, in any language" }
    ]
  }
]

/** Where to begin, by what a person's role in the console is called there. */
export const ROLES: ReadonlyArray<{ readonly role: string; readonly read: ReadonlyArray<string> }> = [
  { role: "Approver", read: ["Approving", "Reading a run"] },
  { role: "Operator", read: ["Running a job, or chatting", "Reading a run", "Seeing how it goes: the dashboard"] },
  { role: "Tenant admin", read: ["Your first agent, from a ready-made pack", "Building one yourself", "Limits"] },
  { role: "Manager", read: ["Admitting a job", "Seeing how it goes: the dashboard", "Keys"] }
]
