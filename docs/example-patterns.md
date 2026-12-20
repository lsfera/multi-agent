# Examples by agent pattern

Which example shows which pattern. Everything is a spec, a skill or a job; the platform supplies the loop, the team
(`delegate`), approvals and policy.

## Single-agent patterns

| Pattern | Where | How |
|---|---|---|
| Tool use | every example; [`triage`](../agents/examples/triage), [`holidays`](../agents/examples/holidays), [`staff`](../agents/examples/staff) | Tools from catalog connectors, console API integrations or data sources; policy attributes live on the descriptors |
| ReAct | all LLM agents | The engine loop: the model picks a tool, reads the result as data, decides the next step (`note_to_self` records why) |
| Reflection | [`reply-review`](../agents/examples/patterns) (use case 12) | A critic agent judges the drafter's output against a skill; the lead redrafts, at most twice |
| Plan then execute | [`management-pack`](../agents/examples/patterns) (use case 14) | A planner with no tools writes the plan; the lead checks every step against its team and runs them one by one |

## Multi-agent patterns

| Pattern | Where | How |
|---|---|---|
| Sequential | [`supply`](../agents/examples/supply) (use case 07), [`collections`](../agents/examples/revenue) | A chain of agents, each handing to the next (over A2A in `supply`; rounds of a team in `collections`) |
| Parallel | [`collections`](../agents/examples/revenue) (one member run per invoice in a round); [`credit-panel`](../agents/examples/patterns) | One `delegate` call with several tasks runs the members side by side |
| Routing | [`front-desk`](../agents/examples/patterns) (use case 13) | The lead picks one specialist from its team, or none |
| Coordinator / hierarchical | [`collections`](../agents/examples/revenue), `trip`, and all the patterns above | A lead and its team; one level only (nested teams are not supported in v1) |
| Voting | [`credit-panel`](../agents/examples/patterns) (use case 15) | Three independent runs of one agent; the lead counts; a tie goes to a person |
| Human in the loop | [`refund`](../agents/examples/refund), [`collections`](../agents/examples/revenue), `supply` | A write waits for an approver other than the requester; timeout or rejection means no action |

## Limits worth knowing

- A lead sees the first 120 characters of each task it handed out and a share of each member's answer; a lead that needs
  more keeps it from earlier results.
- At most 5 tasks per `delegate` call and 20 member runs per run.
- Reflection and voting spend tokens in proportion to the drafts and voters; the lead's `maxTotalTokens` bounds them.
