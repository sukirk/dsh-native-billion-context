/**
 * Construct `ArraySessionData` across the DSH 0.2 / 0.3 seam.
 *
 * DSH 0.3 binds array data to the `sessionData` service that creates it, so
 * `new ArraySessionData(log, service)` takes a second argument. DSH 0.2 takes
 * only the log and ignores the extra value. This fixture passes a minimal
 * service (the tests do not read registered session states) and hides the
 * constructor-arity difference from the individual test files.
 */
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import type { CheckSessionLogResult } from '@deepseek-ai/dsh-session'

const dataService = {
  getState: () => undefined,
  getStates: () => ({ asOfSeq: -1, states: {}, meta: {} }),
}

const ArraySessionDataWithService = ArraySessionData as unknown as new (
  log: CheckSessionLogResult,
  service?: unknown,
) => ArraySessionData

export function newArraySessionData(log: CheckSessionLogResult): ArraySessionData {
  return new ArraySessionDataWithService(log, dataService)
}
