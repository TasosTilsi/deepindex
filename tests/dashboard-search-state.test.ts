import { describe, expect, it } from 'vitest';
import {
  acceptResponse,
  beginRequest,
  createSearchRequestState,
  isCurrent,
  queryToRerun,
  rejectRequest,
  switchProject,
  type SearchRequestState,
} from '../dashboard/src/search-state.js';

/** Drive a request to a successful response and return the resulting state. */
function succeed(
  state: SearchRequestState,
  query: string,
  mode: 'lexical' | 'hybrid' | 'semantic'
): SearchRequestState {
  const begun = beginRequest(state, query);
  const next = acceptResponse(begun.state, begun.requestId, query, mode);
  if (!next) throw new Error('request was unexpectedly stale');
  return next;
}

describe('dashboard search request state', () => {
  it('starts with no request, no query and no result mode', () => {
    expect(createSearchRequestState()).toEqual({
      requestId: 0,
      latestQuery: '',
      lastExecuted: '',
      resultMode: null,
    });
  });

  it('records the latest submitted query and clears rows for a new query', () => {
    const begun = beginRequest(createSearchRequestState(), 'auth');

    expect(begun.requestId).toBe(1);
    expect(begun.clearRows).toBe(true);
    expect(begun.state).toMatchObject({
      requestId: 1,
      latestQuery: 'auth',
      lastExecuted: '',
      resultMode: null,
    });
  });

  it('labels rows with the mode that produced them', () => {
    const next = succeed(createSearchRequestState(), 'auth', 'lexical');

    expect(next.lastExecuted).toBe('auth');
    expect(next.resultMode).toBe('lexical');
  });

  it('keeps the old rows and mode for a same-query re-run until it lands', () => {
    const done = succeed(createSearchRequestState(), 'auth', 'lexical');
    const rerun = beginRequest(done, 'auth');

    // Mode change: the rows on screen are still the lexical ones.
    expect(rerun.clearRows).toBe(false);
    expect(rerun.state.resultMode).toBe('lexical');
    expect(rerun.state.lastExecuted).toBe('auth');

    const relabelled = acceptResponse(rerun.state, rerun.requestId, 'auth', 'hybrid');
    expect(relabelled?.resultMode).toBe('hybrid');
    expect(relabelled?.lastExecuted).toBe('auth');
  });

  it('does not mutate the state it is given', () => {
    const initial = createSearchRequestState();
    beginRequest(initial, 'auth');

    expect(initial).toEqual(createSearchRequestState());
  });

  it('rejects a stale response from a superseded query', () => {
    const first = beginRequest(createSearchRequestState(), 'auth');
    const second = beginRequest(first.state, 'login');

    expect(isCurrent(second.state, first.requestId)).toBe(false);
    expect(acceptResponse(second.state, first.requestId, 'auth', 'lexical')).toBeNull();
    expect(queryToRerun(second.state)).toBe('login');
  });

  it('accepts the newest response even when an older one lands first', () => {
    const first = beginRequest(createSearchRequestState(), 'auth');
    const second = beginRequest(first.state, 'login');

    const afterNewest = acceptResponse(second.state, second.requestId, 'login', 'hybrid');
    expect(afterNewest?.lastExecuted).toBe('login');
    expect(afterNewest?.resultMode).toBe('hybrid');

    // The overdue first response cannot overwrite the newer result.
    expect(acceptResponse(afterNewest!, first.requestId, 'auth', 'lexical')).toBeNull();
    expect(afterNewest?.lastExecuted).toBe('login');
  });

  it('re-runs the latest pending query, never the last successful one', () => {
    // `auth` completed, `login` is still in flight when the mode changes.
    const done = succeed(createSearchRequestState(), 'auth', 'lexical');
    const pending = beginRequest(done, 'login');

    expect(queryToRerun(pending.state)).toBe('login');

    // A mode change re-runs the pending query, which supersedes the original.
    const rerun = beginRequest(pending.state, queryToRerun(pending.state));
    expect(rerun.requestId).toBeGreaterThan(pending.requestId);
    expect(acceptResponse(rerun.state, pending.requestId, 'login', 'lexical')).toBeNull();
    expect(acceptResponse(rerun.state, rerun.requestId, 'login', 'semantic')?.resultMode).toBe('semantic');
  });

  it('rejects a stale error so it cannot blank the newer request', () => {
    const done = succeed(createSearchRequestState(), 'auth', 'lexical');
    // Two same-query re-runs keep the lexical rows visible while they race.
    const first = beginRequest(done, 'auth');
    const second = beginRequest(first.state, 'auth');

    expect(rejectRequest(second.state, first.requestId)).toBeNull();
    expect(second.state.resultMode).toBe('lexical');
  });

  it('clears the result mode when the current request fails', () => {
    const done = succeed(createSearchRequestState(), 'auth', 'lexical');
    const retry = beginRequest(done, 'auth');

    const failed = rejectRequest(retry.state, retry.requestId);
    expect(failed).not.toBeNull();
    expect(failed?.resultMode).toBeNull();
    // The successful query is still the additive-symbol query.
    expect(failed?.lastExecuted).toBe('auth');
    expect(queryToRerun(failed!)).toBe('auth');
  });

  it('drops the result mode on a project switch but keeps the queries', () => {
    const done = succeed(createSearchRequestState(), 'auth', 'hybrid');
    const pending = beginRequest(done, 'login');
    const switched = switchProject(pending.state);

    expect(switched.resultMode).toBeNull();
    expect(switched.latestQuery).toBe('login');
    expect(switched.lastExecuted).toBe('auth');
    // The switch re-runs the pending query, not the last success.
    expect(queryToRerun(switched)).toBe('login');
  });

  it('invalidates an in-flight request across a project switch without a re-run', () => {
    const done = succeed(createSearchRequestState(), 'auth', 'lexical');
    const pending = beginRequest(done, 'login');
    const switched = switchProject(pending.state);

    // The switch itself supersedes the old request, so it cannot land as current
    // even if the caller never re-runs `login`.
    expect(isCurrent(switched, pending.requestId)).toBe(false);
    expect(acceptResponse(switched, pending.requestId, 'login', 'hybrid')).toBeNull();
    expect(rejectRequest(switched, pending.requestId)).toBeNull();
  });
});
