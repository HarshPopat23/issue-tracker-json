import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildSearchQueries,
  classifyMatchLabel,
  parseExactReference,
  rankCandidates,
  sanitizeSearchTerm,
  tokenize
} from '../src/search.js';
import {
  AuthError,
  GitHubApiError,
  NotFoundError,
  RateLimitError,
  ValidationError,
  discoverRepositories,
  fetchExactItem,
  isSafeGitHubHtmlUrl,
  searchGitHub
} from '../src/github.js';
import { MemoryCache, buildCacheKey, isValidScope } from '../src/storage.js';

function makeJsonResponse(body, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers }
  });
}

test('parseExactReference handles bare numbers, qualified refs, and GitHub URLs', () => {
  assert.deepEqual(parseExactReference('#2774', 'repo:json-schema-org/website'), {
    kind: 'exact',
    repo: 'json-schema-org/website',
    number: 2774,
    hintType: null
  });

  assert.deepEqual(parseExactReference('2774', 'repo:json-schema-org/json-schema-spec'), {
    kind: 'exact',
    repo: 'json-schema-org/json-schema-spec',
    number: 2774,
    hintType: null
  });

  const ambiguous = parseExactReference('#2774', 'org:json-schema-org');
  assert.equal(ambiguous.kind, 'ambiguous_number');
  assert.equal(ambiguous.number, 2774);

  assert.deepEqual(parseExactReference('json-schema-org/website#2774', 'org:json-schema-org'), {
    kind: 'exact',
    repo: 'json-schema-org/website',
    number: 2774,
    hintType: null
  });

  const outOfOrgRef = parseExactReference('other-org/repo#12', 'repo:json-schema-org/website');
  assert.equal(outOfOrgRef.kind, 'invalid_reference');

  const validUrl = parseExactReference(
    'https://github.com/json-schema-org/website/pull/999/?tab=files#discussion_r1',
    'org:json-schema-org'
  );
  assert.deepEqual(validUrl, {
    kind: 'exact',
    repo: 'json-schema-org/website',
    number: 999,
    hintType: 'pr'
  });

  assert.equal(
    parseExactReference('https://github.com/facebook/react/issues/1', 'repo:json-schema-org/website').kind,
    'invalid_reference'
  );
  assert.equal(
    parseExactReference('https://example.com/json-schema-org/website/issues/1', 'repo:json-schema-org/website').kind,
    'invalid_reference'
  );
  assert.equal(
    parseExactReference('https://github.com/json-schema-org/website/blob/main/README.md', 'repo:json-schema-org/website').kind,
    'invalid_reference'
  );
});

test('tokenize preserves JSON Schema terms, short tokens, numeric codes, and routes', () => {
  const tokens = tokenize(
    'Bug in $ref and $defs with $dynamicRef under draft-07 and 2020-12: allOf unevaluatedProperties returns 404 on /docs/guides/cue#rss-atom'
  );
  for (const expected of [
    '$ref',
    '$defs',
    '$dynamicref',
    'draft-07',
    '2020-12',
    'allof',
    'unevaluatedproperties',
    '404',
    'docs',
    'guides',
    'cue',
    'rss-atom'
  ]) {
    assert.ok(tokens.includes(expected), `Expected token ${expected} in ${JSON.stringify(tokens)}`);
  }

  assert.deepEqual(tokenize('... !!! ??? ---'), []);
  assert.deepEqual(tokenize('the and for with this is a bug error'), []);
});

test('buildSearchQueries isolates qualifiers and respects request budget and filters', () => {
  const res = buildSearchQueries({
    title: 'org:evil repo:other/repo is:closed $ref 404',
    description: 'Broken link on /docs/learn with draft-07 and 2020-12',
    scope: 'repo:json-schema-org/website',
    type: 'all',
    state: 'all',
    maxQueries: 3
  });

  assert.ok(res.queries.length >= 1 && res.queries.length <= 3);
  for (const qObj of res.queries) {
    assert.ok(qObj.q.startsWith('repo:json-schema-org/website '));
    assert.ok(!qObj.q.includes('is:issue'));
    assert.ok(!qObj.q.includes('is:pr'));
    assert.ok(!qObj.q.includes('org:evil'));
    assert.ok(!qObj.q.includes('repo:other/repo'));
  }

  const prOpen = buildSearchQueries({
    title: 'Update CUE guide',
    scope: 'org:json-schema-org',
    type: 'prs',
    state: 'open'
  });
  assert.ok(prOpen.queries[0].q.startsWith('org:json-schema-org is:pr is:open '));

  assert.equal(sanitizeSearchTerm('author:someone'), 'author someone');
});

test('rankCandidates weights title above body, differentiates topics, and breaks ties deterministically', () => {
  const candidates = [
    {
      id: 1,
      number: 101,
      repository: 'json-schema-org/website',
      title: 'Update footer styling',
      body: 'Mentions $ref and 2020-12 in passing.',
      updated_at: '2026-01-01T00:00:00Z'
    },
    {
      id: 2,
      number: 102,
      repository: 'json-schema-org/website',
      title: '$ref resolution fails with 2020-12 unevaluatedProperties',
      body: 'Detailed reproduction for $ref and unevaluatedProperties.',
      updated_at: '2026-01-02T00:00:00Z'
    },
    {
      id: 3,
      number: 103,
      repository: 'json-schema-org/json-schema-spec',
      title: 'Clarify $ref and 2020-12',
      body: 'Specification wording.',
      updated_at: '2026-01-03T00:00:00Z'
    }
  ];

  const ranked = rankCandidates(candidates, {
    title: '$ref resolution with 2020-12 unevaluatedProperties',
    description: ''
  });

  assert.equal(ranked[0].number, 102);
  assert.equal(ranked[ranked.length - 1].number, 101);
  assert.ok(ranked[0].matchedTerms.includes('$ref'));
  assert.ok(!/duplicate confidence|probability/i.test(classifyMatchLabel(ranked[0].score)));

  // Deterministic tie-breaking
  const tied = rankCandidates(
    [
      { id: 10, number: 5, repository: 'json-schema-org/website', title: '$ref bug', body: '', updated_at: '2026-01-01T00:00:00Z' },
      { id: 11, number: 2, repository: 'json-schema-org/website', title: '$ref bug', body: '', updated_at: '2026-01-05T00:00:00Z' }
    ],
    { title: '$ref bug', description: '' }
  );
  assert.equal(tied[0].number, 2);
});

test('discoverRepositories paginates, preserves archived and issue-disabled repos, and puts website first', async () => {
  const page1 = Array.from({ length: 100 }, (_, i) => ({
    full_name: `json-schema-org/repo-${i}`,
    name: `repo-${i}`,
    archived: i === 0,
    has_issues: i !== 1,
    stargazers_count: 100 - i
  }));
  const page2 = [
    {
      full_name: 'json-schema-org/website',
      name: 'website',
      archived: false,
      has_issues: true,
      stargazers_count: 50
    }
  ];

  let calls = 0;
  const mockFetch = async (url) => {
    calls += 1;
    const pageParam = new URL(url).searchParams.get('page');
    if (pageParam === '1') {
      return makeJsonResponse(page1, {
        headers: { Link: '<https://api.github.com/orgs/json-schema-org/repos?page=2>; rel="next"' }
      });
    }
    return makeJsonResponse(page2);
  };

  const repos = await discoverRepositories({ fetchImpl: mockFetch });
  assert.equal(calls, 2);
  assert.equal(repos.length, 101);
  assert.equal(repos[0].full_name, 'json-schema-org/website');
  assert.ok(repos.some((r) => r.archived === true));
  assert.ok(repos.some((r) => r.has_issues === false));
});

test('searchGitHub deduplicates across repositories and surfaces incomplete_results', async () => {
  const mockFetch = async (url) => {
    if (url.includes('q1')) {
      return makeJsonResponse({
        total_count: 2,
        incomplete_results: false,
        items: [
          {
            id: 1,
            number: 10,
            repository_url: 'https://api.github.com/repos/json-schema-org/website',
            html_url: 'https://github.com/json-schema-org/website/issues/10',
            title: 'Issue 10 in website',
            state: 'open',
            user: { login: 'alice' },
            labels: []
          },
          {
            id: 2,
            number: 10,
            repository_url: 'https://api.github.com/repos/json-schema-org/tour',
            html_url: 'https://github.com/json-schema-org/tour/issues/10',
            title: 'Issue 10 in tour',
            state: 'open',
            user: { login: 'bob' },
            labels: []
          }
        ]
      });
    }
    return makeJsonResponse({
      total_count: 1,
      incomplete_results: true,
      items: [
        {
          id: 1,
          number: 10,
          repository_url: 'https://api.github.com/repos/json-schema-org/website',
          html_url: 'https://github.com/json-schema-org/website/issues/10',
          title: 'Issue 10 in website',
          state: 'open',
          user: { login: 'alice' },
          labels: []
        }
      ]
    });
  };

  const result = await searchGitHub({
    queries: [{ q: 'q1' }, { q: 'q2' }],
    fetchImpl: mockFetch
  });

  assert.equal(result.items.length, 2);
  assert.equal(result.incompleteResults, true);
  assert.deepEqual(
    result.items.map((i) => `${i.repository}#${i.number}`).sort(),
    ['json-schema-org/tour#10', 'json-schema-org/website#10']
  );
});

test('fetchExactItem uses authoritative PR metadata for merged vs closed PRs', async () => {
  const mockFetch = async (url) => {
    if (url.endsWith('/issues/42')) {
      return makeJsonResponse({
        id: 42,
        number: 42,
        html_url: 'https://github.com/json-schema-org/website/pull/42',
        title: 'Fix broken anchor',
        state: 'closed',
        pull_request: { url: 'https://api.github.com/repos/json-schema-org/website/pulls/42' },
        user: { login: 'alice' },
        labels: []
      });
    }
    if (url.endsWith('/pulls/42')) {
      return makeJsonResponse({
        id: 42,
        number: 42,
        state: 'closed',
        merged: false,
        merged_at: null,
        draft: false
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const item = await fetchExactItem({
    repo: 'json-schema-org/website',
    number: 42,
    fetchImpl: mockFetch
  });

  assert.equal(item.isPullRequest, true);
  assert.equal(item.state, 'closed');
  assert.equal(item.merged, false);
});

test('error handling covers 401, 403, 429, 404, 422, non-JSON, and network failures', async () => {
  await assert.rejects(
    () => fetchExactItem({
      repo: 'json-schema-org/website',
      number: 1,
      fetchImpl: async () => makeJsonResponse({ message: 'Bad credentials' }, { status: 401 })
    }),
    AuthError
  );

  await assert.rejects(
    () => searchGitHub({
      queries: [{ q: 'repo:json-schema-org/website test' }],
      fetchImpl: async () => makeJsonResponse(
        { message: 'API rate limit exceeded' },
        { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1900000000' } }
      )
    }),
    (err) => err instanceof RateLimitError && err.resetAtMs === 1900000000 * 1000
  );

  await assert.rejects(
    () => searchGitHub({
      queries: [{ q: 'repo:json-schema-org/website test' }],
      fetchImpl: async () => makeJsonResponse(
        { message: 'secondary rate limit' },
        { status: 429, headers: { 'retry-after': '45' } }
      )
    }),
    (err) => err instanceof RateLimitError && err.retryAfterSeconds === 45 && err.isSecondary === true
  );

  await assert.rejects(
    () => fetchExactItem({
      repo: 'json-schema-org/website',
      number: 999999,
      fetchImpl: async () => makeJsonResponse({ message: 'Not Found' }, { status: 404 })
    }),
    NotFoundError
  );

  await assert.rejects(
    () => searchGitHub({
      queries: [{ q: 'repo:json-schema-org/website bad' }],
      fetchImpl: async () => makeJsonResponse({ message: 'Validation Failed' }, { status: 422 })
    }),
    ValidationError
  );

  await assert.rejects(
    () => searchGitHub({
      queries: [{ q: 'repo:json-schema-org/website test' }],
      fetchImpl: async () => new Response('<html>bad gateway</html>', { status: 200 })
    }),
    (err) => err instanceof GitHubApiError && err.code === 'invalid_json'
  );

  await assert.rejects(
    () => searchGitHub({
      queries: [{ q: 'repo:json-schema-org/website test' }],
      fetchImpl: async () => { throw new TypeError('Failed to fetch'); }
    }),
    (err) => err instanceof GitHubApiError && err.code === 'network_error'
  );
});

test('MemoryCache enforces TTL and bounded eviction and buildCacheKey excludes tokens', () => {
  const cache = new MemoryCache({ maxEntries: 2, ttlMs: 1000 });
  cache.set('a', 1, 100);
  cache.set('b', 2, 100);
  cache.set('c', 3, 100);
  assert.equal(cache.size, 2);
  assert.equal(cache.get('a', 200), null);
  assert.equal(cache.get('b', 200), 2);
  assert.equal(cache.get('b', 1500), null);

  const key = buildCacheKey({
    kind: 'search',
    scope: 'repo:json-schema-org/website',
    query: '$ref',
    type: 'all',
    state: 'all',
    authMode: 'token'
  });
  assert.ok(!key.includes('ghp_'));
  assert.ok(isValidScope('repo:json-schema-org/website', []));
  assert.ok(!isValidScope('repo:other/repo', []));
  assert.ok(isSafeGitHubHtmlUrl('https://github.com/json-schema-org/website/issues/1'));
  assert.ok(!isSafeGitHubHtmlUrl('javascript:alert(1)'));
  assert.ok(!isSafeGitHubHtmlUrl('https://github.com/other/repo/issues/1'));
});
