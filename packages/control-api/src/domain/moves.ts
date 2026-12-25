import type { TenantId } from "@agent-platform/contracts"

// Where a tenant stands while it is moved from one installation to another (docs/hosts.md, "Moving a tenant"). A tenant
// nobody is moving has no such record, and is at work.

/**
 * - `paused`: at the place it leaves. Nothing new starts and nothing is changed; the runs under way finish.
 * - `arriving`: at the place it goes to. Its data is there, and it does not work yet.
 * - `opening`: it is to work here, and its schedules are still to be made. To everyone else it is at work.
 * - `moved`: it works elsewhere. What it left here is kept until it is erased.
 */
export type MoveState = "paused" | "arriving" | "opening" | "moved"

export interface TenantMove {
  readonly tenant: TenantId
  readonly state: MoveState
  readonly since: string
  /** `moved`: the address of the installation it works in now, for people and for callers. */
  readonly to?: string | undefined
  /** Which of its schedules people had paused (true) and which not, by job, so that they are made again as they were. */
  readonly schedules?: Readonly<Record<string, boolean>> | undefined
  /** `moved`: when its data was deleted here. */
  readonly erasedAt?: string | undefined
}

/** Whether runs of the tenant may start here, and people may change what it has. */
export const isAtWork = (move: TenantMove | undefined): boolean => move === undefined || move.state === "opening"

/** Why something is not done for a tenant that is not at work here, for whoever asked. */
export const awayWords = (move: TenantMove): string =>
  move.state === "moved"
    ? `this organization has moved${move.to ? ` to ${move.to}` : ""}`
    : "this organization is being moved: nothing can be started or changed here until that is done"
