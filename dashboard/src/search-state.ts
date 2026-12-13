/** Search modes the dashboard can request from /api/search. */
export type SearchMode = 'lexical' | 'hybrid' | 'semantic';

/**
 * Request bookkeeping for the Search view, kept pure and React-free so the
 * race transitions (stale responses, mode re-runs, project switches) are
 * testable without a DOM.
 *
 * The state is immutable: every transition returns a new object, and the view
 * commits it only when the transition still applies. `requestId` is the
 * stale-response guard — only the response for the newest id may touch the UI.
 */
export interface SearchRequestState {
  /** Id of the newest request. Older responses/errors are discarded. */
  requestId: number;
  /** Newest submitted query, including one whose response is still pending. */
  latestQuery: string;
  /** Query of the newest successful request (drives additive surfaces). */
  lastExecuted: string;
  /** Mode that produced the rows currently on screen, or null when none. */
  resultMode: SearchMode | null;
}

export interface BegunRequest {
  state: SearchRequestState;
  requestId: number;
  /** True when the query differs from the last success: the rows on screen
   *  belong to another query and must be dropped before the response lands. */
  clearRows: boolean;
}

export function createSearchRequestState(): SearchRequestState {
  return { requestId: 0, latestQuery: '', lastExecuted: '', resultMode: null };
}

/**
 * Register a request as the newest. A same-query re-run (mode change) keeps the
 * visible rows and their mode until the new response arrives; a new query
 * drops them immediately.
 */
export function beginRequest(state: SearchRequestState, query: string): BegunRequest {
  const clearRows = query !== state.lastExecuted;
  const requestId = state.requestId + 1;
  return {
    requestId,
    clearRows,
    state: {
      requestId,
      latestQuery: query,
      lastExecuted: state.lastExecuted,
      // The old rows' mode survives only while the old rows are visible.
      resultMode: clearRows ? null : state.resultMode,
    },
  };
}

/**
 * Accept a response only when no newer request superseded it. Returns null for
 * a stale response so the caller leaves the newer request alone.
 */
export function acceptResponse(
  state: SearchRequestState,
  requestId: number,
  query: string,
  mode: SearchMode
): SearchRequestState | null {
  if (!isCurrent(state, requestId)) return null;
  return { ...state, lastExecuted: query, resultMode: mode };
}

/**
 * Accept a failure only when it is still the newest request. The helper drops
 * only the result mode; the view is what clears the rows (and additive symbol
 * matches), so an errored query cannot leave another query's rows visible
 * under the error.
 */
export function rejectRequest(
  state: SearchRequestState,
  requestId: number
): SearchRequestState | null {
  if (!isCurrent(state, requestId)) return null;
  return { ...state, resultMode: null };
}

/** True when `requestId` is still the newest request. */
export function isCurrent(state: SearchRequestState, requestId: number): boolean {
  return state.requestId === requestId;
}

/**
 * Latest submitted query — pending included. A mode change re-runs this, never
 * the last successfully completed query. Drafts are not part of this state.
 */
export function queryToRerun(state: SearchRequestState): string {
  return state.latestQuery;
}

/**
 * Project switch: the rows on screen belong to the old project, so the result
 * mode is dropped and `requestId` is bumped. The bump is defensive: it makes
 * an in-flight request from the old project stale on its own, so the switch
 * stays correct even if the caller does not re-run. The view still re-runs
 * `queryToRerun` synchronously when it is non-empty.
 */
export function switchProject(state: SearchRequestState): SearchRequestState {
  return { ...state, requestId: state.requestId + 1, resultMode: null };
}
