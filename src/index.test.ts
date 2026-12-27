import { Buffer } from 'node:buffer';
import { createHmac, createVerify, generateKeyPairSync } from 'node:crypto';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import worker from './index.ts';

// PKCS#1, the format GitHub issues App keys in.
const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const env: Env = {
  APP_ID: '5851419',
  APP_PRIVATE_KEY: privateKey,
  WEBHOOK_SECRET: 'webhook-secret',
};

const SHA = 'a343a5b6ae1f19dcfafa55176ca9d7978201d3da';
const REPO = '/repos/alunduil/example';
const TOKEN = 'POST /app/installations/7/access_tokens';
const RUN = `GET ${REPO}/actions/runs/99`;
const REPOSITORY = `GET ${REPO}`;
const COMPARE = `GET ${REPO}/compare/refs%2Fheads%2Ftrunk...${SHA}`;
const DECISION = `POST ${REPO}/actions/runs/99/deployment_protection_rule`;

const payload = {
  action: 'requested',
  environment: 'publish',
  deployment_callback_url: `https://api.github.com${REPO}/actions/runs/99/deployment_protection_rule`,
  installation: { id: 7 },
  repository: { full_name: 'alunduil/example', default_branch: 'forged' },
  sha: 'forged',
};

const sign = (body: string, secret = env.WEBHOOK_SECRET) =>
  `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

let routes: Record<string, () => Response>;
let calls: { route: string; authorization: string | null; body: string }[];

async function deliver(
  body: string,
  signature: string | null = sign(body),
  event = 'deployment_protection_rule',
): Promise<Response> {
  const headers = new Headers({ 'x-github-event': event });
  if (signature !== null) headers.set('x-hub-signature-256', signature);
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request('https://gate.example/', { method: 'POST', headers, body }) as never,
    env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}

const decisions = () =>
  calls
    .filter(({ route }) => route === DECISION)
    .map(({ body }) => JSON.parse(body) as { state: string; comment: string });

beforeEach(() => {
  calls = [];
  routes = {
    [TOKEN]: () => Response.json({ token: 'installation-token' }, { status: 201 }),
    [RUN]: () => Response.json({ event: 'release', head_sha: SHA }),
    [REPOSITORY]: () => Response.json({ default_branch: 'trunk' }),
    [COMPARE]: () => Response.json({ status: 'identical' }),
    [DECISION]: () => new Response(null, { status: 204 }),
  };
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const request = new Request(url, init);
    const route = `${request.method} ${new URL(url).pathname}`;
    calls.push({
      route,
      authorization: request.headers.get('authorization'),
      body: await request.text(),
    });
    return routes[route]?.() ?? new Response(null, { status: 404 });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('signature', () => {
  const body = JSON.stringify(payload);

  it.each([
    ['missing', null],
    ['empty', ''],
    ['made with another secret', sign(body, 'guess')],
    ['for another body', sign(`${body} `)],
    ['missing its algorithm', sign(body).slice('sha256='.length)],
    ['truncated', sign(body).slice(0, -1)],
  ])('makes no API call when it is %s', async (_, signature) => {
    const response = await deliver(body, signature);

    expect(response.status).toBe(401);
    expect(calls).toEqual([]);
  });

  it('matches nothing when the webhook secret is empty', async () => {
    const response = await worker.fetch(
      new Request('https://gate.example/', {
        method: 'POST',
        headers: { 'x-hub-signature-256': sign(body, '') },
        body,
      }) as never,
      { ...env, WEBHOOK_SECRET: '' },
      createExecutionContext(),
    );

    expect(response.status).toBe(401);
    expect(calls).toEqual([]);
  });
});

describe('deliveries it ignores', () => {
  it('ignores other actions', async () => {
    const response = await deliver(JSON.stringify({ ...payload, action: 'completed' }));

    expect(response.status).toBe(204);
    expect(calls).toEqual([]);
  });

  it('ignores other events', async () => {
    const body = JSON.stringify(payload);
    const response = await deliver(body, sign(body), 'ping');

    expect(response.status).toBe(204);
    expect(calls).toEqual([]);
  });
});

describe('decision', () => {
  it.each([
    ['identical', 'approved'],
    ['behind', 'approved'],
    ['ahead', 'rejected'],
    ['diverged', 'rejected'],
    ['a status GitHub adds later', 'rejected'],
    [undefined, 'rejected'],
  ])('when the compare reports %s, the run is %s', async (status, state) => {
    routes[COMPARE] = () => Response.json({ status });

    const response = await deliver(JSON.stringify(payload));

    expect(response.status).toBe(200);
    expect(decisions()).toEqual([
      {
        environment_name: 'publish',
        state,
        comment: `Comparing ${SHA} with trunk: ${status}.`,
      },
    ]);
  });

  it.each([
    ['push', 'approved'],
    ['release', 'approved'],
    ['workflow_dispatch', 'approved'],
    ['pull_request', 'rejected'],
    ['pull_request_review', 'rejected'],
    ['workflow_run', 'rejected'],
    [undefined, 'rejected'],
  ])('when %s triggered a default-branch commit, the run is %s', async (event, state) => {
    routes[RUN] = () => Response.json({ event, head_sha: SHA });

    await deliver(JSON.stringify(payload));

    expect(decisions()).toMatchObject([{ state }]);
  });

  it.each([
    ['run', RUN],
    ['repository', REPOSITORY],
    ['compare', COMPARE],
  ])('rejects the run when the %s request fails', async (_, route) => {
    routes[route] = () => new Response(null, { status: 500 });

    await deliver(JSON.stringify(payload));

    expect(decisions()).toMatchObject([
      { state: 'rejected', comment: expect.stringContaining('returned 500') as string },
    ]);
  });

  it('rejects the run when the compare request never completes', async () => {
    routes[COMPARE] = () => {
      throw new Error('timed out');
    };

    await deliver(JSON.stringify(payload));

    expect(decisions()).toMatchObject([{ state: 'rejected' }]);
  });

  it.each([
    ['run has no commit', RUN, { event: 'push' }],
    ['repository has no default branch', REPOSITORY, {}],
  ])('rejects the run when the %s', async (_, route, body) => {
    routes[route] = () => Response.json(body);

    await deliver(JSON.stringify(payload));

    expect(decisions()).toMatchObject([{ state: 'rejected' }]);
  });
});

describe('authentication', () => {
  it("signs in with the App's key and decides as the installation", async () => {
    await deliver(JSON.stringify(payload));

    const [minted, ...rest] = calls;
    const [header, claims, signature] = (minted?.authorization ?? '')
      .replace('Bearer ', '')
      .split('.') as [string, string, string];
    expect(minted?.route).toBe(TOKEN);
    expect(
      createVerify('RSA-SHA256')
        .update(`${header}.${claims}`)
        .verify(publicKey, signature, 'base64url'),
    ).toBe(true);
    const { iss, iat, exp } = JSON.parse(Buffer.from(claims, 'base64url').toString()) as {
      iss: string;
      iat: number;
      exp: number;
    };
    expect(iss).toBe('5851419');
    // GitHub refuses a longer lifetime.
    expect(exp - iat).toBeLessThanOrEqual(600);
    expect(new Set(rest.map(({ authorization }) => authorization))).toEqual(
      new Set(['Bearer installation-token']),
    );
  });

  it.each([
    ['the installation token', TOKEN],
    ['the decision', DECISION],
  ])('fails the delivery when GitHub refuses %s', async (_, route) => {
    routes[route] = () => new Response(null, { status: 403 });

    const response = await deliver(JSON.stringify(payload));

    expect(response.status).toBe(502);
  });
});
