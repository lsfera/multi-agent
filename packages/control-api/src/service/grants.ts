import type { TenantId } from "@agent-platform/contracts"
import { Effect } from "effect"
import { grantsAsInstalled } from "../domain/installs"
import type { ConfigStore } from "../store/store"
import { store } from "./core"

/** Every tenant's grants, each as it stands on the machines (domain/installs.ts). What reads grants reads them here. */
export const readGrants = (s: ConfigStore) =>
  Effect.map(
    Effect.all([s.listGrants(), s.listToolHosts()], { concurrency: 2 }),
    ([grants, hosts]) => grantsAsInstalled(grants, hosts)
  )

export const grantsOf = (tenant: TenantId) =>
  Effect.map(store(readGrants), (all) => all.filter((g) => g.tenant === tenant))
