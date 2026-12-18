import { Schema } from "effect"

export const Pair = Schema.Struct({ name: Schema.String, value: Schema.String })
export const at = <A>(list: ReadonlyArray<A>, index: number, change: (a: A) => A) =>
  list.map((a, i) => i === index ? change(a) : a)
export const without = <A>(list: ReadonlyArray<A>, index: number) => list.filter((_, i) => i !== index)
export const failedWith = <M>(make: (args: { readonly reason: string }) => M) => (e: { readonly message: string }) =>
  make({ reason: e.message })
