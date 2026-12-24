import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { FakeReply, FakeRequest, FakeRoute, FakeSession } from './http.ts';
import { announcementRoute } from './routes/announcements.ts';
import { assignmentRoute } from './routes/assignments.ts';
import { attemptRoute } from './routes/attempt.ts';
import { authRoute } from './routes/auth.ts';
import { boardRoute } from './routes/board.ts';
import { composeRoute } from './routes/compose.ts';
import { detailRoute } from './routes/detail.ts';
import { fileRoute } from './routes/files.ts';
import { materialsRoute } from './routes/materials.ts';
import { messageRoute } from './routes/messages.ts';
import { readRoute } from './routes/read.ts';
import { submissionRoute } from './routes/submissions.ts';
import { createState } from './state.ts';
import type { FakeState } from './state.ts';

export interface FakeWebClass {
  baseUrl: string;
  /** 届いた要求を順に並べたもの。答えずに切った要求も入る。 */
  requests: FakeRequest[];
  state: FakeState;
  /** 先頭に足すと、試験ごとの画面を先に返せる。 */
  routes: FakeRoute[];
  close(): Promise<void>;
}

/** 本物の流れをまねた HTTP サーバーを、空いているポートに立てる。値はすべて架空。 */
export async function startFakeWebClass(): Promise<FakeWebClass> {
  const state = createState();
  const requests: FakeRequest[] = [];
  const routes: FakeRoute[] = [
    authRoute,
    readRoute,
    announcementRoute,
    assignmentRoute,
    attemptRoute,
    boardRoute,
    composeRoute,
    detailRoute,
    fileRoute,
    materialsRoute,
    messageRoute,
    submissionRoute
  ];

  const server = createServer((incoming, outgoing) => {
    void (async () => {
      const { request, isNew } = await readRequest(incoming, state);
      requests.push(request);
      const fault = state.faults.find(({ method, path }) => (method ?? request.method) === request.method && path.test(request.path));
      if (fault) {
        fault.times = (fault.times ?? 1) - 1;
        if (fault.times <= 0) state.faults.splice(state.faults.indexOf(fault), 1);
        if (fault.effect === 'drop') return void incoming.socket.destroy();
      }
      const reply = fault ? { status: fault.effect as number, body: 'fault' } : answer(routes, request, state);
      outgoing.statusCode = reply.status ?? 200;
      for (const [name, value] of Object.entries(reply.headers ?? {})) outgoing.setHeader(name, value);
      if (isNew) outgoing.appendHeader('set-cookie', [`WBT_Session=${request.session.id}; path=/; HttpOnly`, 'TS0123abcd=0; Path=/']);
      outgoing.end(reply.body ?? '');
    })().catch((error: unknown) => {
      console.error('fake-webclass:', error);
      incoming.socket.destroy();
    });
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));

  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    state,
    routes,
    close: () =>
      new Promise(done => {
        server.close(() => done());
        server.closeAllConnections();
      })
  };
}

function answer(routes: readonly FakeRoute[], request: FakeRequest, state: FakeState): FakeReply {
  for (const route of routes) {
    const reply = route(request, state);
    if (reply) return reply;
  }
  return { status: 404, headers: { 'content-type': 'text/html' }, body: '<h1>Not Found</h1>' };
}

async function readRequest(incoming: IncomingMessage, state: FakeState): Promise<{ request: FakeRequest; isNew: boolean }> {
  const chunks: Buffer[] = [];
  for await (const chunk of incoming) chunks.push(chunk as Buffer);
  const body = Buffer.concat(chunks);
  const url = new URL(incoming.url ?? '/', 'http://fake');

  const cookie = /(?:^|;\s*)WBT_Session=([^;]+)/.exec(incoming.headers.cookie ?? '')?.[1];
  const known = cookie === undefined ? undefined : state.sessions.get(cookie);
  const session: FakeSession = known ?? { id: randomUUID(), loggedIn: false };
  state.sessions.set(session.id, session);

  const request = {
    method: incoming.method ?? 'GET',
    path: decodeURIComponent(url.pathname),
    query: url.searchParams,
    headers: incoming.headers,
    body,
    fields: await readFields(incoming.headers['content-type'], body),
    session
  };
  return { request, isNew: !known };
}

async function readFields(contentType: string | undefined, body: Buffer): Promise<FakeRequest['fields']> {
  if (contentType === undefined || !/^(?:multipart\/form-data|application\/x-www-form-urlencoded)/.test(contentType)) return [];
  const form = await new Response(new Uint8Array(body), { headers: { 'content-type': contentType } }).formData();
  const fields: FakeRequest['fields'] = [];
  for (const [name, value] of form) {
    if (typeof value === 'string') fields.push([name, value]);
    else fields.push([name, { fileName: value.name, contentType: value.type, data: Buffer.from(await value.arrayBuffer()) }]);
  }
  return fields;
}
