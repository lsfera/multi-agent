import type { Classification } from "@agent-platform/contracts"
import {
  ApiIntegrationViewSchema,
  ApiOperationSchema,
  ApiPreviewSchema,
  ClassificationSchema,
  IntegrationsViewSchema,
  UserSchema
} from "@agent-platform/contracts"
import { Effect, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Command, UiSchema, View } from "effect/ui"
import { Html, HtmlFiles } from "effect/ui/html"
import { DeleteIntegration, PreviewIntegration, SaveIntegration } from "../api/commands"
import { GetIntegrations } from "../api/queries"
import { freeId, slug } from "../forms"
import { matches, paginate } from "../list"
import { canOpen } from "../nav"
import { AppRoute } from "../routes"
import { short } from "../short"
import {
  Accordion,
  aria,
  ConfirmButton,
  EmptyState,
  failureText,
  Loading,
  PageHeader,
  Pager,
  PartOfPack,
  Problem,
  SearchBox
} from "../ui"
import { count } from "../words"
import { type BodyField, defaultChoices, type FieldChoice, keepOf, payloadOf } from "./bodyChoices"
import { fixedInAddress, goneFrom, savedChoices, savedOperations } from "./savedChoices"
import { TryOperation } from "./TryOperation"

// ---- A saved integration ----

type Integration = typeof ApiIntegrationViewSchema.Type

/** Whether calling it changes something. Without a method it is a GET. */
const changes = (t: Integration["tools"][number]) => t.method !== undefined && t.method !== "GET"

const IntegrationCardMessage = UiSchema.TaggedEnum({
  ClickedEdit: {},
  ClosedEditor: {},
  ToggledTry: { tool: Schema.String },
  ConfirmedDelete: {},
  SucceededDelete: {},
  Failed: { reason: Schema.String }
})

/** What an integration offers agents, as it was saved, and the key it sends. */
const IntegrationCard = Html.component({
  name: "IntegrationCard",
  props: Schema.Struct({
    integration: ApiIntegrationViewSchema,
    /** The keys an integration may send, for the form that changes this one. */
    keys: IntegrationsViewSchema.fields.keys,
    canChange: Schema.Boolean,
    /** Whether the reader has the Keys page, so the key this sends is a link to it. */
    canOpenKeys: Schema.Boolean
  }),
  model: Schema.Struct({
    editing: Schema.Boolean,
    /** The operation that is being tried. */
    trying: Schema.NullOr(Schema.String),
    error: Schema.NullOr(Schema.String)
  }),
  message: IntegrationCardMessage
}).make({
  init: () => ({ editing: false, trying: null, error: null }),
  update: {
    ToggledTry: ($, { tool }) => $.evolve({ trying: (now) => now === tool ? null : tool }),
    ClickedEdit: ($) => $.evolve({ editing: true, error: null }),
    ClosedEditor: ($) => $.evolve({ editing: false }),
    ConfirmedDelete: ($) =>
      $.evolve({ error: null }).run(
        DeleteIntegration.make({ id: $.props.integration.id }).pipe(Command.match({
          onSuccess: () => IntegrationCardMessage.SucceededDelete(),
          onFailure: (e) => IntegrationCardMessage.Failed({ reason: e.message })
        }))
      ),
    SucceededDelete: ($) => $.model,
    Failed: ($, { reason }) => $.evolve({ error: reason })
  },
  view: (h, m) => {
    const i: Integration = h.props.integration
    if (m.editing) {
      return h.div(IntegrationWizard(h, {
        key: `edit:${i.id}`,
        props: { keys: h.props.keys, taken: [], initial: i },
        onEmit: { Closed: () => IntegrationCardMessage.ClosedEditor() }
      }))
    }
    return h.div.class("card").attr("aria-label", `integration ${i.id}`).children(
      h.div(h.strong(i.id), " ", h.span.class("muted").children(i.title)),
      h.div.class("muted").children(
        `${i.baseUrl} · created by ${i.createdBy}${i.updatedBy ? ` · changed by ${i.updatedBy}` : ""} · version ${
          short(i.version)
        }`
      ),
      h.div.class("muted").children(i.usedBy.length > 0 ? `Used by ${i.usedBy.join(", ")}` : "No agent uses it"),
      h.div.class("muted").children(
        !i.subscription
          ? "No key"
          : [
            "Key ",
            h.props.canOpenKeys
              ? h.a.attr("href", AppRoute.Keys.href()).children(i.subscription.secret)
              : i.subscription.secret,
            i.subscription.scheme
              ? ` as Authorization: ${i.subscription.scheme}`
              : ` in ${i.subscription.header}`
          ]
      ),
      !i.keyPermitted && h.p.class("error").children("This key may no longer be sent to this host."),
      Accordion(
        h,
        {
          title: "Operations",
          hint: `${i.tools.length} offered${
            i.tools.some((t) => changes(t))
              ? `, ${i.tools.filter((t) => changes(t)).length} change something`
              : ""
          }`
        },
        h.ul(i.tools.map((t) =>
          h.li.key(t.name).children(
            h.strong(t.name),
            `: ${t.description} `,
            h.span.class("muted").children(
              `(${t.classification}${changes(t) ? `, ${t.method}, changes something` : ""}${
                t.amountParam ? `, amount in ${t.amountParam}` : ""
              }${t.encoding === "form" ? ", form encoded" : ""})`
            ),
            (t.fixed?.length ?? 0) > 0 && h.div.class("muted").children(
              `Fixed: ${(t.fixed ?? []).map((x) => `${x.field} = ${String(x.value)}`).join(", ")}`
            ),
            t.parameters.some((p) => p.field || p.scale) && h.div.class("muted").children(
              `Gives: ${
                t.parameters.filter((p) => p.in === "body").map((p) =>
                  `${p.name}${p.field ? ` → ${p.field}` : ""}${p.scale ? ` (×${p.scale})` : ""}`
                ).join(", ")
              }`
            ),
            t.keep && h.div.class("muted").children(`Keeps from the answer: ${t.keep.join(", ")}`),
            // By hand there is no approval, so only reads are tried.
            h.props.canChange && !changes(t) && h.div(
              h.button.attrs({
                type: "button",
                "aria-expanded": aria(m.trying === t.name),
                "aria-label": `${m.trying === t.name ? "Close" : "Try it"}: ${t.name}`
              }).on("click", IntegrationCardMessage.ToggledTry({ tool: t.name }))
                .children(m.trying === t.name ? "Close" : "Try it")
            ),
            m.trying === t.name &&
              TryOperation(h, { key: `try:${t.name}`, props: { integrationId: i.id, tool: t } })
          )
        ))
      ),
      i.pack !== undefined && PartOfPack(h, i.pack),
      h.props.canChange && i.pack === undefined && h.div.class("row").children(
        h.button.attr("type", "button").on("click", IntegrationCardMessage.ClickedEdit()).children("Edit"),
        ConfirmButton(h, {
          key: "delete",
          props: {
            label: "Delete",
            confirm: i.usedBy.length > 0
              ? `Click again to delete: ${count(i.usedBy.length, "agent")} will stop working`
              : "Click again to delete this integration",
            busy: h.isRunning(DeleteIntegration)
          },
          onEmit: { Confirmed: () => IntegrationCardMessage.ConfirmedDelete() }
        })
      ),
      m.error !== null && h.p.class("error").attr("role", "alert").children(m.error)
    )
  }
})

// ---- Making one, or changing one ----

const STEPS = ["Import", "Operations", "Describe", "Authentication", "Review"] as const
const LEVELS: ReadonlyArray<Classification> = ["public", "internal", "confidential", "restricted"]
const DEFAULT_HEADER = "Ocp-Apim-Subscription-Key"
const ID = /^[a-z0-9][a-z0-9-]{0,62}$/

const Scale = Schema.Literals([10, 100, 1000])
const Use = Schema.Literals(["offered", "fixed", "left"])
const FieldChoiceSchema = Schema.Struct({
  use: Use,
  name: Schema.String,
  required: Schema.Boolean,
  scale: Schema.optionalKey(Scale),
  value: Schema.String,
  description: Schema.optionalKey(Schema.String)
})

/** What the administrator says about one operation. */
const Said = Schema.Struct({
  description: Schema.String,
  classification: ClassificationSchema,
  amountParam: Schema.optionalKey(Schema.String),
  /** Each body value: offered under a name, fixed, or left out. */
  body: Schema.Record(Schema.String, FieldChoiceSchema),
  /** The answer fields kept, as typed. Empty: all of it. */
  keep: Schema.String
})
type Said = typeof Said.Type

const Scheme = Schema.Literals(["", "bearer", "basic"])
type Scheme = typeof Scheme.Type
const schemeOf = (v: string): Scheme => v === "bearer" || v === "basic" ? v : ""

const WizardModel = Schema.Struct({
  step: Schema.Number,
  text: Schema.String,
  read: Schema.NullOr(Schema.Struct({ document: Schema.Unknown, preview: ApiPreviewSchema })),
  /** The operations of the one that is changed, for as long as no document is read. None for a new one. */
  saved: Schema.Array(ApiOperationSchema),
  id: Schema.String,
  /** A person wrote the name, so it no longer follows the document. */
  ownId: Schema.Boolean,
  baseUrl: Schema.String,
  chosen: Schema.Array(Schema.String),
  said: Schema.Record(Schema.String, Said),
  /** Operations whose every body value is shown, not only those in use and those the API needs. */
  expanded: Schema.Array(Schema.String),
  needsKey: Schema.Boolean,
  header: Schema.String,
  scheme: Scheme,
  secret: Schema.String,
  error: Schema.NullOr(Schema.String)
})
type WizardModel = typeof WizardModel.Type
type Operation = typeof ApiOperationSchema.Type
type Keys = typeof IntegrationsViewSchema.Type["keys"]

const emptyWizard: WizardModel = {
  step: 0,
  text: "",
  read: null,
  saved: [],
  id: "",
  ownId: false,
  baseUrl: "",
  chosen: [],
  said: {},
  expanded: [],
  needsKey: false,
  header: DEFAULT_HEADER,
  scheme: "",
  secret: "",
  error: null
}
/** The form filled in with what is saved. */
const wizardOf = ({ baseUrl, id, subscription, tools }: Integration): WizardModel => ({
  ...emptyWizard,
  saved: savedOperations(tools),
  id,
  ownId: true,
  baseUrl,
  chosen: tools.map((t) => t.operationId),
  said: Object.fromEntries(tools.map((t) => [t.operationId, {
    description: t.description,
    classification: t.classification,
    ...(t.amountParam ? { amountParam: t.amountParam } : {}),
    body: {},
    keep: (t.keep ?? []).join(", ")
  }])),
  ...(subscription
    ? {
      needsKey: true,
      header: subscription.scheme ? DEFAULT_HEADER : subscription.header,
      scheme: subscription.scheme ?? "",
      secret: subscription.secret
    }
    : {})
})

const isWrite = (o: Pick<Operation, "method">) => o.method !== "GET"
const hostOf = (url: string) => URL.canParse(url) ? new URL(url).hostname : ""

const offeredOf = (m: WizardModel) => m.read?.preview.operations ?? m.saved
const pickedOf = (m: WizardModel) => offeredOf(m).filter((o) => m.chosen.includes(o.id))
const wordsFor = (m: WizardModel, o: Operation): Said =>
  m.said[o.id] ?? {
    description: o.summary || `${o.method} ${o.path}`,
    classification: "confidential",
    body: defaultChoices(o.fields ?? []),
    keep: ""
  }
const bodyOf = (m: WizardModel, o: Operation) => o.fields ? payloadOf(o.fields, wordsFor(m, o).body) : undefined
/** What the agent gives apart from a body that is chosen value by value. */
const plainOf = (o: Operation) => o.parameters.filter((p) => p.in !== "body" || o.fields === undefined)
/** The numbers the agent must give: what policy can read as the money at stake. */
const amountsOf = (m: WizardModel, o: Operation) => {
  const body = bodyOf(m, o)
  const offered = body && "arguments" in body
    ? body.arguments.filter((a) => {
      const f = o.fields?.find((x) => x.field === a.field)
      return f && (f.type === "number" || f.type === "integer") && (a.required || f.required)
    }).map((a) => a.name)
    : []
  const others = plainOf(o).filter((p) => p.required && (p.type === "number" || p.type === "integer")).map((p) =>
    p.name
  )
  return [...others, ...offered]
}
const problemsOf = (m: WizardModel) =>
  pickedOf(m).flatMap((o) => {
    const body = bodyOf(m, o)
    if (body && "problem" in body) return [`${o.id}: ${body.problem}`]
    const { amountParam } = wordsFor(m, o)
    return amountParam && !amountsOf(m, o).includes(amountParam)
      ? [`${o.id}: ${amountParam} is not a number the agent must give, so it cannot be the money at stake`]
      : []
  })
/** The secrets that may be sent to the base URL's host. */
const usableOf = (m: WizardModel, keys: Keys) => keys.filter((k) => k.hosts.includes(hostOf(m.baseUrl)))
/** A secret picked for another host does not carry over when the address changes. */
const keyOf = (m: WizardModel, keys: Keys) => usableOf(m, keys).some((k) => k.secret === m.secret) ? m.secret : ""
const readyOf = (m: WizardModel, keys: Keys) =>
  [
    // One that is changed goes on without a document, but not past one that is given and not read yet.
    (m.read !== null || (m.saved.length > 0 && m.text.trim() === "")) && ID.test(m.id) && hostOf(m.baseUrl) !== "",
    pickedOf(m).length > 0,
    pickedOf(m).every((o) => wordsFor(m, o).description.trim() !== "") && problemsOf(m).length === 0,
    !m.needsKey || ((m.scheme !== "" || m.header.trim() !== "") && keyOf(m, keys) !== ""),
    true
  ][m.step] ?? false

const summaryOf = (body: ReturnType<typeof payloadOf> | undefined) =>
  body && "arguments" in body ? `, gives ${body.arguments.length} values, fixes ${body.fixed.length}` : ""

const SCALES: ReadonlyArray<readonly [string, string]> = [
  ["", "as it is"],
  ["100", "units, sent ×100 (cents)"],
  ["10", "units, sent ×10"],
  ["1000", "units, sent ×1000"]
]
const scaleOf = (v: string) => v === "10" ? 10 : v === "100" ? 100 : v === "1000" ? 1000 : null
const useOf = (v: string) => v === "offered" || v === "fixed" || v === "left" ? v : undefined
const levelOf = (v: string) => LEVELS.find((l) => l === v)

const Op = { op: Schema.String }
const OpField = { op: Schema.String, field: Schema.String }

const WizardMessage = UiSchema.TaggedEnum({
  ChoseFiles: { files: Schema.Array(Schema.instanceOf(File)) },
  LoadedText: { text: Schema.String },
  UpdatedText: { text: Schema.String },
  ClickedRead: {},
  SucceededPreview: { document: Schema.Unknown, preview: ApiPreviewSchema },
  UpdatedId: { value: Schema.String },
  UpdatedBaseUrl: { value: Schema.String },
  ToggledOperation: { ...Op, on: Schema.Boolean },
  ClickedSelectAll: {},
  ClickedSelectNone: {},
  UpdatedDescription: { ...Op, value: Schema.String },
  ChoseClassification: { ...Op, classification: ClassificationSchema },
  ChoseAmount: { ...Op, param: Schema.String },
  UpdatedKeep: { ...Op, value: Schema.String },
  ChoseUse: { ...OpField, use: Use },
  UpdatedArgumentName: { ...OpField, name: Schema.String },
  ToggledArgumentRequired: { ...OpField, on: Schema.Boolean },
  ChoseScale: { ...OpField, scale: Schema.NullOr(Scale) },
  UpdatedArgumentWords: { ...OpField, value: Schema.String },
  UpdatedFixedValue: { ...OpField, value: Schema.String },
  ClickedShowAll: Op,
  ClickedOnlyNeeded: Op,
  ToggledNeedsKey: { on: Schema.Boolean },
  ChoseScheme: { scheme: Scheme },
  UpdatedHeader: { value: Schema.String },
  ChoseSecret: { value: Schema.String },
  ClickedBack: {},
  ClickedNext: {},
  ClickedSave: {},
  SucceededSave: {},
  Failed: { reason: Schema.String }
})
type WizardMessage = typeof WizardMessage.Type
const WizardEvents = UiSchema.TaggedEnum({ Closed: {} })
const wizardFailed = (e: { readonly message: string }) => WizardMessage.Failed({ reason: e.message })

/** Reads a chosen file; another choice while it reads stops the first. */
const ReadOpenApiFile = Command.make(
  "console/ReadOpenApiFile",
  { args: { file: Schema.instanceOf(File) }, mode: "switch" },
  ({ file }) =>
    HtmlFiles.readAsText(file).pipe(Effect.match({
      onSuccess: (text) => WizardMessage.LoadedText({ text }),
      onFailure: () => WizardMessage.Failed({ reason: `${file.name} could not be read.` })
    }))
)

/** The operation `op` of the document read, and what is said about it so far. */
const operationOf = (m: WizardModel, op: string) => offeredOf(m).find((o) => o.id === op)

/** What is said about `op` changed by `change`. */
const say = (m: WizardModel, op: string, change: (s: Said, o: Operation) => Said) => {
  const o = operationOf(m, op)
  return o === undefined ? m.said : { ...m.said, [op]: change(wordsFor(m, o), o) }
}
const choose = (m: WizardModel, op: string, field: string, change: (c: FieldChoice) => FieldChoice) =>
  say(m, op, (s) => {
    const c = s.body[field]
    return c === undefined ? s : { ...s, body: { ...s.body, [field]: change(c) } }
  })

/**
 * Each value of a body: offered to the agent under a flat name, fixed for every call, or left out. The ones in use and
 * the ones the API needs come first; the rest are behind "all values".
 */
const BodyChoices = (
  h: Html.H<WizardMessage>,
  o: Operation,
  fields: ReadonlyArray<BodyField>,
  choices: Readonly<Record<string, FieldChoice>>,
  all: boolean
) => {
  const shown = all ? fields : fields.filter((f) => f.required || choices[f.field]?.use !== "left")
  const op = o.id
  return h.div.attr("aria-label", `body of ${o.id}`).children(
    h.p.class("muted").children(
      `The body (${o.encoding === "form" ? "form encoded" : "JSON"}): offer a value to the agent under a short name, `
        + "fix it for every call, or leave it out. The agent never sees fixed values."
    ),
    ...shown.map((f) => {
      const c = choices[f.field] ?? { use: "left", name: f.field, required: false, value: "" }
      const numeric = f.type === "number" || f.type === "integer"
      const field = f.field
      return h.div.key(f.field).class("row", "wrapping").children(
        h.code.attr("title", f.description ?? "").children(f.field),
        h.span.class("muted").children(
          `${f.type}${f.required ? ", needed" : f.neededWith ? `, needed with ${f.neededWith}` : ""}`
        ),
        h.select.attr("aria-label", `use of ${f.field}`).value(c.use)
          .on("change", ({ value }) => {
            const use = useOf(value)
            return use === undefined ? undefined : WizardMessage.ChoseUse({ op, field, use })
          })
          .children(
            h.option.key("offered").attr("value", "offered").children("offered as"),
            h.option.key("fixed").attr("value", "fixed").children("fixed to"),
            h.option.key("left").attr("value", "left").children("left out")
          ),
        ...(c.use === "offered"
          ? [
            h.input.attrs({ "aria-label": `name of ${f.field}`, size: "14" }).value(c.name)
              .on("input", ({ value }) => WizardMessage.UpdatedArgumentName({ op, field, name: value })),
            h.label(
              h.input.attrs({ type: "checkbox", "aria-label": `${f.field} required` }).checked(c.required || f.required)
                .disabled(f.required)
                .on("change", ({ checked }) => WizardMessage.ToggledArgumentRequired({ op, field, on: checked })),
              " required"
            ),
            numeric &&
            h.select.attr("aria-label", `scale of ${f.field}`).value(c.scale === undefined ? "" : String(c.scale))
              .on("change", ({ value }) => WizardMessage.ChoseScale({ op, field, scale: scaleOf(value) }))
              .children(SCALES.map(([v, text]) => h.option.key(text).attr("value", v).children(text))),
            // Only where somebody said it before, in a pack or through the API.
            c.description !== undefined &&
            h.input.attrs({
              "aria-label": `what the agent is told of ${f.field}`,
              size: "40",
              maxlength: "500",
              placeholder: f.description ?? "the document says nothing"
            }).value(c.description)
              .on("input", ({ value }) => WizardMessage.UpdatedArgumentWords({ op, field, value }))
          ]
          : []),
        c.use === "fixed" && (
          f.enum
            ? h.select.attr("aria-label", `value of ${f.field}`).value(c.value)
              .on("change", ({ value }) => WizardMessage.UpdatedFixedValue({ op, field, value }))
              .children(
                h.option.key("").attr("value", "").disabled(true).children("choose"),
                ...f.enum.map((v) => h.option.key(v).attr("value", v).children(v))
              )
            : h.input.attrs({
              "aria-label": `value of ${f.field}`,
              size: "24",
              placeholder: f.type === "boolean" ? "true or false" : f.type
            }).value(c.value).on("input", ({ value }) => WizardMessage.UpdatedFixedValue({ op, field, value }))
        )
      )
    }),
    h.div.class("row").children(
      !all && h.button.attr("type", "button").on("click", WizardMessage.ClickedShowAll({ op }))
        .children(`All ${fields.length} values`),
      h.button.attr("type", "button").on("click", WizardMessage.ClickedOnlyNeeded({ op }))
        .children("Offer only what is needed")
    )
  )
}

/** From an OpenAPI document to the operations agents may call, step by step. */
const IntegrationWizard = Html.component({
  name: "IntegrationWizard",
  props: Schema.Struct({
    keys: IntegrationsViewSchema.fields.keys,
    /** The names integrations have. */
    taken: Schema.Array(Schema.String),
    /** The one that is changed. `null`: a new one. */
    initial: Schema.NullOr(ApiIntegrationViewSchema)
  }),
  model: WizardModel,
  message: WizardMessage,
  events: WizardEvents
}).make({
  init: ($) => $.props.initial === null ? emptyWizard : wizardOf($.props.initial),
  update: {
    ChoseFiles: ($, { files: [file] }) =>
      file === undefined ? $.model : $.evolve({ read: null }).run(ReadOpenApiFile.make({ file })),
    LoadedText: ($, { text }) => $.evolve({ text, read: null }),
    UpdatedText: ($, { text }) => $.evolve({ text, read: null }),
    ClickedRead: ($) => {
      let document: unknown
      try {
        document = JSON.parse($.model.text)
      } catch {
        return $.evolve({ error: "This is not JSON. Paste or choose an OpenAPI 3 document in JSON." })
      }
      return $.evolve({ error: null }).run(
        PreviewIntegration.make({ document }).pipe(Command.match({
          onSuccess: (preview) => WizardMessage.SucceededPreview({ document, preview }),
          onFailure: wizardFailed
        }))
      )
    },
    SucceededPreview: ($, { document, preview }) => {
      const { initial } = $.props
      if (initial !== null) {
        const { chosen, said } = $.model
        const there = preview.operations.filter((o) => !o.unsupported)
        return $.evolve({
          read: { document, preview },
          chosen: there.map((o) => o.id).filter((id) => chosen.includes(id)),
          said: {
            ...said,
            ...Object.fromEntries(there.flatMap((o) => {
              const tool = initial.tools.find((t) => t.operationId === o.id)
              const words = said[o.id]
              return tool && words ? [[o.id, { ...words, body: savedChoices(tool, o.fields ?? []) }]] : []
            }))
          }
        })
      }
      return $.evolve({
        read: { document, preview },
        // Short, since it begins the name of every tool; until a person writes it, it follows the document.
        id: $.model.ownId ? $.model.id : freeId(slug(preview.title).slice(0, 24).replace(/-+$/, ""), $.props.taken),
        baseUrl: preview.suggestedBaseUrl ?? "",
        chosen: [],
        said: {}
      })
    },
    UpdatedId: ($, { value }) => $.evolve({ id: value, ownId: true }),
    UpdatedBaseUrl: ($, { value }) => $.evolve({ baseUrl: value }),
    ToggledOperation: ($, { on, op }) =>
      $.evolve({ chosen: (c) => on ? [...c.filter((x) => x !== op), op] : c.filter((x) => x !== op) }),
    ClickedSelectAll: ($) => $.evolve({ chosen: offeredOf($.model).filter((o) => !o.unsupported).map((o) => o.id) }),
    ClickedSelectNone: ($) => $.evolve({ chosen: [] }),
    UpdatedDescription: ($, { op, value }) =>
      $.evolve({ said: say($.model, op, (s) => ({ ...s, description: value })) }),
    ChoseClassification: ($, { classification, op }) =>
      $.evolve({ said: say($.model, op, (s) => ({ ...s, classification })) }),
    ChoseAmount: ($, { op, param }) =>
      $.evolve({
        said: say($.model, op, ({ amountParam: _, ...rest }) => param ? { ...rest, amountParam: param } : rest)
      }),
    UpdatedKeep: ($, { op, value }) => $.evolve({ said: say($.model, op, (s) => ({ ...s, keep: value })) }),
    ChoseUse: ($, { field, op, use }) => $.evolve({ said: choose($.model, op, field, (c) => ({ ...c, use })) }),
    UpdatedArgumentName: ($, { field, name, op }) =>
      $.evolve({ said: choose($.model, op, field, (c) => ({ ...c, name })) }),
    ToggledArgumentRequired: ($, { field, on, op }) =>
      $.evolve({ said: choose($.model, op, field, (c) => ({ ...c, required: on })) }),
    ChoseScale: ($, { field, op, scale }) =>
      $.evolve({
        said: choose($.model, op, field, ({ scale: _, ...rest }) => scale === null ? rest : { ...rest, scale })
      }),
    UpdatedArgumentWords: ($, { field, op, value }) =>
      $.evolve({ said: choose($.model, op, field, (c) => ({ ...c, description: value })) }),
    UpdatedFixedValue: ($, { field, op, value }) =>
      $.evolve({ said: choose($.model, op, field, (c) => ({ ...c, value })) }),
    ClickedShowAll: ($, { op }) => $.evolve({ expanded: (e) => [...e.filter((x) => x !== op), op] }),
    ClickedOnlyNeeded: ($, { op }) =>
      $.evolve({
        said: say($.model, op, (s, o) => ({
          ...s,
          body: Object.fromEntries(
            Object.entries(s.body).map(([field, c]) => {
              const needed = o.fields?.find((f) => f.field === field)?.required
              return [field, c.use === "offered" && !needed ? { ...c, use: "left" as const } : c]
            })
          )
        }))
      }),
    ToggledNeedsKey: ($, { on }) => $.evolve({ needsKey: on }),
    ChoseScheme: ($, { scheme }) => $.evolve({ scheme }),
    UpdatedHeader: ($, { value }) => $.evolve({ header: value }),
    ChoseSecret: ($, { value }) => $.evolve({ secret: value }),
    ClickedBack: ($) => $.model.step === 0 ? $.emit(WizardEvents.Closed()) : $.evolve({ step: (s) => s - 1 }),
    ClickedNext: ($) =>
      readyOf($.model, $.props.keys) ? $.evolve({ step: (s) => Math.min(s + 1, STEPS.length - 1) }) : $.model,
    ClickedSave: ($) => {
      const m = $.model
      const { initial } = $.props
      if (m.read === null && initial === null) return m
      const key = keyOf(m, $.props.keys)
      const integration = {
        id: m.id,
        baseUrl: m.baseUrl,
        ...(m.read === null ? {} : { document: m.read.document }),
        operations: pickedOf(m).map((o) => {
          const { amountParam, classification, description, keep } = wordsFor(m, o)
          const chosen = bodyOf(m, o)
          const always = m.read === null ? [] : fixedInAddress(initial?.tools.find((t) => t.operationId === o.id), o)
          const body = chosen && "arguments" in chosen
            ? { ...chosen, fixed: [...always, ...chosen.fixed] }
            : always.length > 0
            ? { fixed: always }
            : {}
          const kept = keepOf(keep)
          return {
            id: o.id,
            description,
            classification,
            ...(amountParam ? { amountParam } : {}),
            ...body,
            ...(kept.length > 0 ? { keep: kept } : {})
          }
        }),
        ...(m.needsKey
          ? {
            subscription: {
              header: m.scheme ? "Authorization" : m.header,
              secret: key,
              ...(m.scheme ? { scheme: m.scheme } : {})
            }
          }
          : {})
      }
      return $.evolve({ error: null }).run(
        SaveIntegration.make({ integration, existing: initial !== null }).pipe(
          Command.match({ onSuccess: () => WizardMessage.SucceededSave(), onFailure: wizardFailed })
        )
      )
    },
    SucceededSave: ($) => $.emit(WizardEvents.Closed()),
    Failed: ($, { reason }) => $.evolve({ error: reason })
  },
  view: (h, m) => {
    const { initial, keys } = h.props
    const offered = offeredOf(m)
    const gone = initial !== null && m.read !== null ? goneFrom(initial.tools, offered) : []
    const picked = pickedOf(m)
    const usable = usableOf(m, keys)
    const key = keyOf(m, keys)
    const host = hostOf(m.baseUrl)
    const problems = problemsOf(m)
    const entry = (term: string, ...detail: View.Children<WizardMessage, never>) =>
      h.div.key(term).children(h.dt(term), h.dd(...detail))
    return h.div.class("card").attr("aria-label", initial ? `edit integration ${initial.id}` : "new integration")
      .children(
        initial !== null && h.p.class("muted").children(
          "Saving makes a new version. A job whose agent uses this API leaves the catalog until a manager admits it again."
        ),
        h.ol.class("steps").children(
          STEPS.map((name, i) => h.li.key(name).attr("aria-current", i === m.step ? "step" : "false").children(name))
        ),
        m.step === 0 && h.div(
          h.p.class("muted").children(
            initial === null
              ? "An OpenAPI 3 document in JSON, up to 1 MiB."
              : "Without its document you can change the words, the sensitivity, the address and the key, and take operations "
                + "away. To add one, or to take over what changed in the API, give its OpenAPI 3 document again: JSON, up to 1 MiB."
          ),
          h.input.attrs({ type: "file", "aria-label": "OpenAPI file", accept: ".json,application/json" }).value("")
            .on("change", ({ files }) => WizardMessage.ChoseFiles({ files })),
          h.textarea.attrs({ "aria-label": "OpenAPI document", rows: "8" }).value(m.text)
            .on("input", ({ value }) => WizardMessage.UpdatedText({ text: value })),
          h.div.class("row").children(
            h.button.attr("type", "button").disabled(m.text.trim() === "" || h.isRunning(PreviewIntegration))
              .on("click", WizardMessage.ClickedRead()).children("Read document")
          ),
          m.read !== null && h.p.class("muted").children(`${m.read.preview.title}: ${offered.length} operations.`),
          (m.read !== null || initial !== null) && h.label(
            "Name ",
            h.input.attr("placeholder", "parcels").value(m.id).disabled(initial !== null)
              .on("input", ({ value }) => WizardMessage.UpdatedId({ value })),
            " ",
            initial === null &&
              h.span.class("muted").children("lower-case letters, digits and dashes; tools are named after it")
          ),
          (m.read !== null || initial !== null) && h.label(
            "Base URL ",
            h.input.attr("size", "50").value(m.baseUrl)
              .on("input", ({ value }) => WizardMessage.UpdatedBaseUrl({ value }))
          )
        ),
        m.step === 1 && h.div(
          h.p.class("muted").children(
            initial !== null && m.read === null
              ? "Untick what agents may no longer call. To add one, go back and give the API's document again."
              : "Only the operations ticked here become tools. One added to the API later is not offered until you add it."
          ),
          gone.length > 0 && h.p.class("notice").children(
            `The document no longer has ${gone.join(", ")} in a form that can be offered: saving takes ${
              gone.length === 1 ? "it" : "them"
            } away.`
          ),
          h.div.class("row").children(
            h.button.attr("type", "button").on("click", WizardMessage.ClickedSelectAll()).children("Select all"),
            h.button.attr("type", "button").on("click", WizardMessage.ClickedSelectNone()).children("Select none")
          ),
          ...offered.map((o, i) =>
            h.label.class("line").key(`${o.id} ${i}`).children(
              h.input.attr("type", "checkbox").disabled(o.unsupported !== undefined).checked(m.chosen.includes(o.id))
                .on("change", ({ checked }) => WizardMessage.ToggledOperation({ op: o.id, on: checked })),
              " ",
              h.strong(o.id),
              " ",
              h.span.class("muted").children(`${o.method} ${o.path}`),
              " ",
              o.unsupported !== undefined ? h.span.class("muted").children(`(${o.unsupported})`) : o.summary
            )
          )
        ),
        m.step === 2 && h.div(
          h.p.class("muted").children(
            "A model reads these descriptions, and the parameter texts below them, which come from the document. Say "
              + "how sensitive each answer is."
          ),
          initial !== null && m.read === null && initial.tools.some((t) => t.method !== undefined) &&
            h.p.class("muted").children(
              "Which values of a body the agent gives, and which are fixed, stay as they are: to change that, go back and give the document again."
            ),
          ...picked.map((o) => {
            const words = wordsFor(m, o)
            const op = o.id
            const tool = initial?.tools.find((t) => t.operationId === o.id)
            const always = m.read === null ? tool?.fixed ?? [] : fixedInAddress(tool, o)
            return h.fieldset.key(o.id).attr("aria-label", o.id).children(
              h.legend(o.id),
              h.label(
                "Description ",
                h.input.attrs({ size: "60", maxlength: "500" }).value(words.description)
                  .on("input", ({ value }) => WizardMessage.UpdatedDescription({ op, value }))
              ),
              " ",
              h.label(
                "Sensitivity ",
                h.select.value(words.classification)
                  .on("change", ({ value }) => {
                    const classification = levelOf(value)
                    return classification === undefined
                      ? undefined
                      : WizardMessage.ChoseClassification({ op, classification })
                  })
                  .children(LEVELS.map((l) => h.option.key(l).attr("value", l).children(l)))
              ),
              isWrite(o) && h.div(
                h.p.class("muted").children(
                  `This one changes something (${o.method}): a person approves every call, and the tenant's cap on `
                    + "what one call may move still holds."
                ),
                h.label(
                  "Money at stake ",
                  h.select.attr("aria-label", `money at stake in ${o.id}`).value(words.amountParam ?? "")
                    .on("change", ({ value }) => WizardMessage.ChoseAmount({ op, param: value }))
                    .children(
                      h.option.key("").attr("value", "").children("none"),
                      ...amountsOf(m, o).map((name) => h.option.key(name).attr("value", name).children(name))
                    )
                )
              ),
              always.length > 0 && h.div.class("muted").children(
                `Fixed: ${always.map((x) => `${x.field} = ${String(x.value)}`).join(", ")}`
              ),
              ...plainOf(o).filter((p) => !always.some((x) => x.field === p.name)).map((p) =>
                h.div.key(`param:${p.name}`).class("muted").children(
                  `${p.name} (${p.in}, ${p.type}${p.required ? ", required" : ""})${
                    p.description ? `: ${p.description}` : ""
                  }`
                )
              ),
              o.fields !== undefined &&
                BodyChoices(h, o, o.fields, words.body, o.fields.length <= 20 || m.expanded.includes(o.id)),
              h.label(
                "Keep only these fields of the answer ",
                h.input.attrs({
                  "aria-label": `answer fields kept by ${o.id}`,
                  size: "40",
                  placeholder: "all of it (or, say: id, url, status)"
                }).value(words.keep).on("input", ({ value }) => WizardMessage.UpdatedKeep({ op, value }))
              )
            )
          })
        ),
        m.step === 3 && h.div(
          h.label(
            h.input.attr("type", "checkbox").checked(m.needsKey)
              .on("change", ({ checked }) => WizardMessage.ToggledNeedsKey({ on: checked })),
            " This API needs a subscription key"
          ),
          m.needsKey && h.label(
            "Sent as ",
            h.select.attr("aria-label", "how the key is sent").value(m.scheme)
              .on("change", ({ value }) => WizardMessage.ChoseScheme({ scheme: schemeOf(value) }))
              .children(
                h.option.key("").attr("value", "").children("a header of its own"),
                h.option.key("bearer").attr("value", "bearer").children(
                  "Authorization: Bearer (Stripe and most others)"
                ),
                h.option.key("basic").attr("value", "basic").children("Authorization: Basic, the key as user")
              )
          ),
          m.needsKey && m.scheme === "" && h.label(
            "Header ",
            h.input.value(m.header).on("input", ({ value }) => WizardMessage.UpdatedHeader({ value }))
          ),
          m.needsKey && h.label(
            "Secret ",
            h.select.value(key).on("change", ({ value }) => WizardMessage.ChoseSecret({ value })).children(
              h.option.key("").attr("value", "").disabled(true).children("choose a secret"),
              ...usable.map((k) => h.option.key(k.secret).attr("value", k.secret).children(k.secret))
            )
          ),
          m.needsKey && usable.length === 0 && h.p.class("muted").children(
            `No secret may be sent to ${host}. The platform owner adds one under apiKeys in scopes.json.`
          )
        ),
        m.step === 4 && h.dl(
          entry("Name", m.id),
          entry("Base URL", m.baseUrl),
          entry("Key", m.needsKey ? `${key} ${m.scheme ? `as Authorization: ${m.scheme}` : `in ${m.header}`}` : "none"),
          entry(
            "Tools",
            ...picked.map((o) => {
              const words = wordsFor(m, o)
              return h.div.key(o.id).children(
                `${o.method} ${o.path}: ${words.description} (${words.classification}${
                  isWrite(o) ? ", approval on every call" : ""
                }${words.amountParam ? `, amount in ${words.amountParam}` : ""}${summaryOf(bodyOf(m, o))})`
              )
            })
          )
        ),
        ...(m.step === 2 ? problems.map((p) => h.p.key(p).class("error").children(p)) : []),
        m.error !== null && h.p.class("error").attr("role", "alert").children(m.error),
        h.div.class("row").children(
          h.button.attr("type", "button").on("click", WizardMessage.ClickedBack())
            .children(m.step === 0 ? "Cancel" : "Back"),
          m.step < STEPS.length - 1
            ? h.button.class("primary").attr("type", "button").disabled(!readyOf(m, keys))
              .on("click", WizardMessage.ClickedNext()).children("Next")
            : h.button.class("primary").attr("type", "button").disabled(h.isRunning(SaveIntegration))
              .on("click", WizardMessage.ClickedSave()).children("Save integration")
        )
      )
  }
})

// ---- The page ----

const IntegrationsPageMessage = UiSchema.TaggedEnum({
  ClickedNew: {},
  ClosedWizard: {},
  UpdatedSearch: { search: Schema.String },
  WentToPage: { page: Schema.Number }
})

/** What a search looks in, for an integration: who and where it is, and what it offers. */
const searchable = (i: Integration) => [
  i.id,
  i.title,
  i.baseUrl,
  i.createdBy,
  ...i.tools.flatMap((t) => [t.name, t.description])
]

/** REST APIs turned into agent tools from their OpenAPI document. */
export const IntegrationsPage = Html.component({
  name: "IntegrationsPage",
  props: Schema.Struct({ user: UserSchema, find: Schema.String }),
  model: Schema.Struct({ adding: Schema.Boolean, search: Schema.String, page: Schema.Number }),
  message: IntegrationsPageMessage,
  queries: { view: { query: GetIntegrations, args: () => ({}) } }
}).make({
  init: ($) => ({ adding: false, search: $.props.find, page: 0 }),
  update: {
    ClickedNew: ($) => $.evolve({ adding: true }),
    ClosedWizard: ($) => $.evolve({ adding: false }),
    // A new search starts from its first page.
    UpdatedSearch: ($, { search }) => $.evolve({ search, page: 0 }),
    WentToPage: ($, { page }) => $.evolve({ page })
  },
  view: (h, m) =>
    h.section(
      PageHeader(
        h,
        "APIs",
        "REST APIs turned into agent tools from their OpenAPI document. Agents get them through the generic worker, "
          + "which calls only the operations listed here. One that changes something (anything but a GET) is asked "
          + "for approval on every call."
      ),
      AsyncResult.match(h.queries.view, {
        onInitial: () => Loading(h),
        onFailure: (f) => Problem(h, failureText(f)),
        onSuccess: ({ value: view }) => {
          const found = view.integrations.filter((i) => matches(m.search, searchable(i)))
          const paged = paginate(found, m.page)
          return h.div(
            view.canCreate && !m.adding && h.button.class("primary").attr("type", "button")
              .on("click", IntegrationsPageMessage.ClickedNew()).children("New API integration"),
            view.integrations.length === 0 && !m.adding && EmptyState(
              h,
              "No API integrations yet.",
              view.canCreate
                ? "Start with its OpenAPI 3 document in JSON: paste it or choose the file."
                : "An API appears here once a tenant administrator has added one."
            ),
            m.adding && IntegrationWizard(h, {
              key: "form:wizard",
              props: { keys: view.keys, taken: view.integrations.map((i) => i.id), initial: null },
              onEmit: { Closed: () => IntegrationsPageMessage.ClosedWizard() }
            }),
            view.integrations.length > 0 && h.div.key("find").class("row", "wrapping", "filters").children(
              SearchBox(h, {
                label: "Find an API",
                placeholder: "Find by name, address or operation",
                value: m.search,
                onInput: (search) => IntegrationsPageMessage.UpdatedSearch({ search })
              }),
              Pager(h, {
                noun: "APIs",
                one: "API",
                paged,
                previous: IntegrationsPageMessage.WentToPage({ page: paged.page - 1 }),
                next: IntegrationsPageMessage.WentToPage({ page: paged.page + 1 })
              })
            ),
            view.integrations.length > 0 && found.length === 0 &&
              h.p.key("none").class("muted").children("No API matches. Clear the search."),
            ...paged.items.map((integration) =>
              IntegrationCard(h, {
                key: integration.id,
                props: {
                  integration,
                  keys: view.keys,
                  canChange: view.canCreate,
                  canOpenKeys: canOpen(h.props.user, "Keys")
                }
              })
            )
          )
        }
      })
    )
})
