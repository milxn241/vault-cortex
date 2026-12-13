import type { HealthQueries } from "../../../health/health-queries.js"

const failUnexpectedCall = (methodName: string) => {
  return async (): Promise<never> => {
    throw new Error(`unexpected health query: ${methodName}`)
  }
}

/** Health queries for handler tests that stub only the methods they call. A
 *  method left unstubbed fails the call that reaches it. */
export const stubHealthQueries = (methods: Partial<HealthQueries> = {}): HealthQueries => {
  return {
    goalsPath: "08 - Gesundheit/Gesundheitsziele.md",
    decisionsPath: "03 - Persönliches/Decisions.md",
    getOverview: failUnexpectedCall("getOverview"),
    getDays: failUnexpectedCall("getDays"),
    findPatterns: failUnexpectedCall("findPatterns"),
    listActiveAlerts: () => {
      throw new Error("unexpected health query: listActiveAlerts")
    },
    ...methods,
  }
}
