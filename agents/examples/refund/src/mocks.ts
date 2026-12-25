import {
  type AuditRecord,
  Brain,
  BrainFailed,
  CedarPolicyLive,
  Notifier,
  Policy,
  PolicyUnavailable,
  type RunEvent,
  type RunUpdate
} from "@agent-platform/arc-runtime"
import type { Client } from "@temporalio/client"
import { Effect, Layer } from "effect"
import { scriptedRefundNext } from "./brain"
import type { RefundServices } from "./domain"

// Mocks with fault injection for the scenario tests. Policy is real Cedar; the approver is a mock human.
export interface Faults {
  /** Policy leaves this many questions unanswered: Infinity, and it never answers. */
  policyLost: number
  modelDown: boolean
  runawayModel: boolean
  paymentsDown: boolean
  /** Payment succeeds server-side but the response is lost this many times (worker crash or timeout after success). */
  loseResponseTimes: number
  approval: "approve" | "reject" | "delay" | "never"
  approvalDelayMs: number
  orderAmount: number
  /** The control API takes no report of a run this many times (it restarts, say). */
  reportsLost: number
  /** The same of what goes into the audit trail. */
  auditsLost: number
  /** How often a run that asks for its turn is told to wait. */
  turnsRefused: number
  /** Then, the questions for a turn that fail: the API is away while the run waits. */
  turnsLost: number
  /** And of what the agent and the person say to each other, in the run's record. */
  wordsLost: number
  /** The same of the entries of one kind in the run's record: the model's answer, a call before it is made, its result. */
  recordsLost?: { kind: "model" | "tool_call" | "tool_result"; times: number }
  /** Awaited while the model, or policy, decides on the refund: what happens to the run meanwhile. */
  whileDeciding?: { by: "model" | "policy"; run: () => Promise<void> }
  /** Awaited each time a run asks for its turn, before it is answered. */
  whileAsking?: (runId: string) => Promise<void>
}

export const defaultFaults = (): Faults => ({
  policyLost: 0,
  modelDown: false,
  runawayModel: false,
  paymentsDown: false,
  loseResponseTimes: 0,
  approval: "approve",
  approvalDelayMs: 300,
  orderAmount: 120,
  reportsLost: 0,
  auditsLost: 0,
  turnsRefused: 0,
  turnsLost: 0,
  wordsLost: 0
})

export function createMocks(client: Client, faults: Faults) {
  const refunds = new Map<string, string>() // idempotencyKey -> refundId (the payment system's own memory)
  const audit: AuditRecord[] = []
  const runs: RunUpdate[] = []
  const record: RunEvent[] = []
  /** How often each was asked, whatever came of it. */
  const asked = { model: 0, payments: 0 }

  const services: RefundServices = {
    orders: { get: async (orderId) => ({ orderId, amount: faults.orderAmount, currency: "EUR" }) },
    payments: {
      refund: async ({ idempotencyKey }) => {
        asked.payments++
        if (faults.paymentsDown) throw new Error("payments API down")
        let refundId = refunds.get(idempotencyKey)
        if (!refundId) {
          refundId = `rf_${refunds.size + 1}`
          refunds.set(idempotencyKey, refundId)
        }
        if (faults.loseResponseTimes > 0) {
          faults.loseResponseTimes--
          throw new Error("response lost after success")
        }
        return { refundId }
      }
    }
  }

  const meanwhile = (by: "model" | "policy", tool?: string) =>
    faults.whileDeciding?.by === by && tool === "payments.refund"
      ? Effect.promise(faults.whileDeciding.run)
      : Effect.void

  const brain = Layer.succeed(Brain, {
    next: (ctx) => Effect.suspend((): Effect.Effect<unknown, BrainFailed> => {
      asked.model++
      if (faults.modelDown) return Effect.fail(new BrainFailed({ cause: "model unavailable" }))
      if (faults.runawayModel) {
        return Effect.succeed({ type: "tool", tool: "orders.get", args: { orderId: String(ctx.input.orderId) } })
      }
      const next = scriptedRefundNext(ctx)
      return Effect.as(meanwhile("model", "tool" in next ? next.tool : undefined), next)
    })
  })

  // Real Cedar behind a switch that simulates the policy engine being unreachable.
  const policy = Layer.effect(
    Policy,
    Effect.gen(function*() {
      const cedar = yield* Policy
      const reachable = Effect.suspend(() =>
        faults.policyLost-- > 0
          ? Effect.fail(new PolicyUnavailable({ cause: "policy engine unreachable" }))
          : Effect.void
      )
      return Policy.of({
        decide: (req) =>
          reachable.pipe(Effect.andThen(meanwhile("policy", req.tool.name)), Effect.andThen(cedar.decide(req))),
        isAllowed: (req, granted) => Effect.andThen(reachable, cedar.isAllowed(req, granted))
      })
    })
  ).pipe(Layer.provide(CedarPolicyLive))

  const reporter = {
    run: async (u: RunUpdate) => {
      if (faults.reportsLost > 0) {
        faults.reportsLost--
        throw new Error("control API down")
      }
      runs.push(u)
    },
    turn: async (u: RunUpdate) => {
      await faults.whileAsking?.(u.runId)
      if (faults.reportsLost > 0) {
        faults.reportsLost--
        throw new Error("control API down")
      }
      if (faults.turnsRefused > 0) {
        faults.turnsRefused--
        return false
      }
      if (faults.turnsLost > 0) {
        faults.turnsLost--
        throw new Error("control API down")
      }
      runs.push(u)
      return true
    },
    audit: async (e: AuditRecord) => {
      if (faults.auditsLost-- > 0) throw new Error("control API down")
      audit.push(e)
    },
    approval: async () => undefined,
    event: async (e: RunEvent) => {
      if (e.kind === "message" && faults.wordsLost-- > 0) throw new Error("the record refuses it")
      if (e.kind === faults.recordsLost?.kind && faults.recordsLost.times-- > 0) throw new Error("control API down")
      record.push(e)
    }
  }

  // Mock HITL: "a human" answers according to the scenario and the decision arrives as a signal.
  const notifier = Layer.succeed(Notifier, {
    requested: ({ id, runId }) => Effect.sync(() => {
      if (faults.approval === "never") return
      const delay = faults.approval === "delay" ? faults.approvalDelayMs : 20
      const approved = faults.approval !== "reject"
      setTimeout(() => {
        client.workflow.getHandle(runId).signal("approval", { approvalId: id, approved, approver: "mock-approver" })
          .catch(() => undefined)
      }, delay)
    })
  })

  return { services, brain, policy, reporter, notifier, state: { refunds, audit, runs, record, asked } }
}
