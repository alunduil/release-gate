/**
 * Answers GitHub's `deployment_protection_rule` webhooks for the
 * alunduil-release-gate App: approves a run only when its commit is reachable
 * from its repository's default branch.
 */

import { Buffer } from 'node:buffer';
import { createHmac, createSign, timingSafeEqual } from 'node:crypto';

const API = 'https://api.github.com';
const API_TIMEOUT_MS = 5_000;

// Events whose runs execute the commit in `head_sha`. A pull request's run
// executes a merge with its base, a branch its author picks, while `head_sha`
// names only the head.
const TRUSTED_EVENTS = ['push', 'release', 'workflow_dispatch'];

interface ProtectionRuleRequest {
  action: string;
  environment: string;
  deployment_callback_url: string;
  installation: { id: number };
  repository: { full_name: string };
}

interface Decision {
  state: 'approved' | 'rejected';
  comment: string;
}

function signatureMatches(body: Buffer, header: string | null, secret: string): boolean {
  if (!secret || !header) return false;
  const expected = Buffer.from(`sha256=${createHmac('sha256', secret).update(body).digest('hex')}`);
  const supplied = Buffer.from(header);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

function appJwt(env: Env): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  // Backdated for clock drift. GitHub refuses a lifetime over ten minutes.
  const claims = { iss: env.APP_ID, iat: now - 60, exp: now + 300 };
  const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode(claims)}`;
  const signature = createSign('RSA-SHA256')
    .update(unsigned)
    .sign(env.APP_PRIVATE_KEY, 'base64url');
  return `${unsigned}.${signature}`;
}

async function github(path: string, token: string, body?: object): Promise<Response> {
  const method = body ? 'POST' : 'GET';
  const response = await fetch(`${API}${path}`, {
    method,
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${token}`,
      'user-agent': 'alunduil-release-gate',
      'x-github-api-version': '2022-11-28',
    },
    body: body ? JSON.stringify(body) : null,
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`${method} ${path} returned ${response.status}`);
  }
  return response;
}

async function getJson<T>(path: string, token: string): Promise<T> {
  const response = await github(path, token);
  return response.json<T>();
}

async function installationToken(installationId: number, env: Env): Promise<string> {
  const path = `/app/installations/${installationId}/access_tokens`;
  const response = await github(path, appJwt(env), {});
  const { token } = await response.json<{ token: string }>();
  return token;
}

async function decide(repo: string, runId: string, token: string): Promise<Decision> {
  try {
    const [run, repository] = await Promise.all([
      getJson<{ event: string; head_sha: string }>(`${repo}/actions/runs/${runId}`, token),
      getJson<{ default_branch: string }>(repo, token),
    ]);
    const { event, head_sha: sha } = run;
    const { default_branch: branch } = repository;
    if (!sha || !branch) throw new Error('GitHub omitted the commit or the default branch');

    if (!TRUSTED_EVENTS.includes(event)) {
      return { state: 'rejected', comment: `Runs triggered by ${event} aren't approved.` };
    }

    // Fully qualified, so a tag named after the branch can't stand in for it.
    const base = encodeURIComponent(`refs/heads/${branch}`);
    const { status } = await getJson<{ status: string }>(
      `${repo}/compare/${base}...${sha}?per_page=1`,
      token,
    );
    const onDefaultBranch = status === 'identical' || status === 'behind';

    return {
      state: onDefaultBranch ? 'approved' : 'rejected',
      comment: `Comparing ${sha} with ${branch}: ${status}.`,
    };
  } catch (error) {
    return { state: 'rejected', comment: `Couldn't compare the commit: ${String(error)}.` };
  }
}

async function answer(request: ProtectionRuleRequest, env: Env): Promise<Response> {
  const repo = `/repos/${request.repository.full_name}`;
  const runId = /\/actions\/runs\/(\d+)\/deployment_protection_rule$/.exec(
    request.deployment_callback_url,
  )?.[1];
  if (!runId) return new Response('no run in the callback URL\n', { status: 400 });

  try {
    const token = await installationToken(request.installation.id, env);
    const decision = await decide(repo, runId, token);
    await github(`${repo}/actions/runs/${runId}/deployment_protection_rule`, token, {
      environment_name: request.environment,
      ...decision,
    });
    console.log({ repo, runId, ...decision });
    return new Response(`${decision.state}: ${decision.comment}\n`);
  } catch (error) {
    // Undelivered, so the run keeps waiting. The status marks the delivery
    // failed in the App's log, where it can be redelivered.
    console.error({ repo, runId, error: String(error) });
    return new Response('could not answer the run\n', { status: 502 });
  }
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    if (request.method !== 'POST') {
      return new Response('method not allowed\n', { status: 405 });
    }

    const body = Buffer.from(await request.arrayBuffer());
    if (!signatureMatches(body, request.headers.get('x-hub-signature-256'), env.WEBHOOK_SECRET)) {
      return new Response('bad signature\n', { status: 401 });
    }

    if (request.headers.get('x-github-event') !== 'deployment_protection_rule') {
      return new Response(null, { status: 204 });
    }
    const payload = JSON.parse(body.toString()) as ProtectionRuleRequest;
    if (payload.action !== 'requested') return new Response(null, { status: 204 });

    // GitHub hangs up after ten seconds, which would otherwise cancel the work.
    const answered = answer(payload, env);
    ctx.waitUntil(answered);
    return answered;
  },
} satisfies ExportedHandler<Env>;
