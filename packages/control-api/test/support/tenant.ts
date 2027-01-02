import type pg from "pg"

/**
 * A tenant with a row in every table that is moved, and in those that are not: written as SQL, with what a trip through
 * JavaScript would have changed (microseconds, a number's digits, a NUL in a tool's answer, a key order).
 */
export const seedTenant = async (pool: pg.Pool, tenant: string, prefix = tenant) => {
  const at = "2026-12-20T10:00:00.123456Z"
  const sql = (text: string, ...values: unknown[]) => pool.query(text, values)
  const run = `run-${prefix}-digest-1`
  await sql(
    `INSERT INTO runs (id, tenant, agent_id, status, outcome, started_at, requester, summary, trial, parent, job_id, concurrent_runs, asked_at)
      VALUES ($1,$2,'clerk','succeeded','succeeded',$3,'dave','{"b":1.50,"a":"caffè","big":12345678901234567890}',false,null,$4,3,$3),
             ($1 || '-m',$2,'reader','failed','escalated',$3,'dave','{}',true,$1,null,null,null)`,
    run,
    tenant,
    at,
    `${prefix}-digest`
  )
  await sql("INSERT INTO run_usage VALUES ($1,'anthropic','model-a',2,900719925474099,20)", run)
  // In turn for two runs, so that the order of one is not the order they were written in.
  for (const n of [1, 2, 3]) {
    for (const of of [run, `${run}-m`]) {
      await sql(
        "INSERT INTO run_events (id, run_id, ts, doc) VALUES ($1,$2,$3,$4)",
        `${of}:${n}`,
        of,
        at,
        JSON.stringify({ id: `${of}:${n}`, kind: "tool_result", text: `line\n${n}\u0000 "quoted" \\ \t` })
      )
      await sql("INSERT INTO audit (run_id, ts, step, outcome) VALUES ($1,$2,$3,'done')", of, at, `step ${n}`)
    }
  }
  await sql("INSERT INTO audit (run_id, ts, step, outcome, tenant) VALUES ('-',$1,'definition','made',$2)", at, tenant)
  await sql(
    `INSERT INTO approvals VALUES ($1,$2,$3,'dave',1000.400,'approved','payments.refund','Refund','{"orderId":"o-1"}','zoe',$4,'fine',false),
      ($1 || '-2',$2,$3,'dave',7,'pending',null,null,null,null,null,null,false)`,
    `appr-${run}-1`,
    run,
    tenant,
    at
  )
  await sql(
    `INSERT INTO definition_versions VALUES ($1,'agent',$2,'clerk','{"id":"clerk"}','carol',$3),
      ($1,'job',$2,'digest','{"id":"digest"}','worker',$3)`,
    tenant,
    `sha256:${prefix}`,
    at
  )
  await sql("INSERT INTO release_tests VALUES ($1,$2,'digest','sha256:r','mia',$3)", run, tenant, at)
  await sql("INSERT INTO test_runs VALUES ($1,$2,'clerk','t1','sha256:t','sha256:a','carol',$3)", run, tenant, at)
  await sql("INSERT INTO tenant_settings VALUES ($1,false,2500,true)", tenant)
  await sql(
    `INSERT INTO job_admissions VALUES ($1,$2,'sha256:d','sha256:a','{"view":["operator"],"edit":[],"run":["operator"]}',
      'mia',$3,'["mail.send"]','sha256:b','sha256:i','{"orders":"sha256:o"}','sha256:r')`,
    tenant,
    `${prefix}-digest`,
    at
  )
  await sql(
    "INSERT INTO bindings VALUES ($1,'tenant','','llm.anthropic.apiKey','acme-llm',true,'carol',$2)",
    tenant,
    at
  )
  const grant = { tenant, serverId: "kb", entryHash: "sha256:k", tools: ["kb.search"], desired: "installed" }
  await sql(
    "INSERT INTO plugin_grants VALUES ($1,'kb',4,$2),($1,'wiki',1,$3),($1,'gone',2,$4)",
    tenant,
    { ...grant, phase: "ready", steps: ["pulled", "started"], url: "http://mcp-kb-acme:8000/mcp", healthy: true },
    { ...grant, serverId: "wiki", hosted: true, phase: "ready", steps: ["hosted"], url: "https://wiki.example/mcp" },
    { ...grant, serverId: "gone", desired: "removed", phase: "pending", steps: [] }
  )
  const documents = [
    "api_integrations",
    "skill_definitions",
    "peer_definitions",
    "agent_definitions",
    "pack_installs",
    "pack_uploads"
  ]
  for (const table of documents) {
    await sql(`INSERT INTO ${table} VALUES ($1,'one',$2)`, tenant, { tenant, id: "one", of: table })
  }
  await sql("INSERT INTO job_definitions VALUES ($1,$2,$3)", `${prefix}-digest`, tenant, { tenant, id: "digest" })
  await sql("INSERT INTO agent_tests VALUES ($1,'clerk','t1','sha256:t','carol',$2)", tenant, at)
  await sql(
    `INSERT INTO write_ledger VALUES ($1,'k1',$2,'mail.send','{"sent":true}',$3),($1,'k2',$2,'mail.send',null,$3)`,
    tenant,
    run,
    at
  )
  await sql("INSERT INTO tool_hosts VALUES ($1,'host-a',$2,$3)", tenant, at, {
    kb: { revision: 4, phase: "ready", steps: ["started"] }
  })
  await sql("INSERT INTO agents VALUES ($1,'clerk','{}',$2,'w1',null)", tenant, at)
  await sql("INSERT INTO outbox (id, tenant, doc, delivered_at) VALUES ($1,$2,'{}',$3)", `ev-${prefix}`, tenant, at)
  return { run }
}
