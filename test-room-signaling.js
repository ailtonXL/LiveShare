'use strict';
// Testa a sala com vários transmissores: entrada, estado ao vivo e roteamento da sinalização.
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const server = require('./server');

function sse(base, c) {
  const events = []; const waiters = [];
  const req = http.get(`${base}/api/events?roomId=${c.roomId}&memberId=${c.memberId}&token=${c.token}`, res => {
    let buf = '';
    res.on('data', d => {
      buf += d; let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
        if (!chunk.startsWith('data: ')) continue;
        const ev = JSON.parse(chunk.slice(6)); events.push(ev);
        for (const w of [...waiters]) if (w.match(ev)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(ev); }
      }
    });
  });
  return {
    close: () => req.destroy(),
    next: (match) => { const found = events.find(match); if (found) { events.splice(events.indexOf(found), 1); return Promise.resolve(found); }
      return new Promise((resolve, reject) => { waiters.push({ match: e => { if (!match(e)) return false; events.splice(events.indexOf(e), 1); return true; }, resolve }); setTimeout(() => reject(new Error('timeout')), 2000).unref(); }); }
  };
}

test('todos os participantes podem transmitir na mesma sala', async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(async r => ({ status: r.status, body: await r.json() }));
  try {
    const a = (await post('/api/rooms', { codecs: ['video/h264'] })).body;
    assert.ok(a.owner && a.memberId);
    const b = (await post('/api/join', { roomId: a.roomId, codecs: ['video/vp8'] })).body;
    assert.equal(b.owner, false);
    const resumed = await post('/api/join', { roomId: a.roomId, memberId: b.memberId, token: b.token });
    assert.equal(resumed.body.memberId, b.memberId, 'recarregar a página mantém a mesma vaga');

    const sa = sse(base, a);
    await sa.next(e => e.type === 'hello');
    const sb = sse(base, b);
    const helloB = await sb.next(e => e.type === 'hello');
    assert.deepEqual(helloB.members.map(m => m.id), [a.memberId]);
    const joined = await sa.next(e => e.type === 'member-joined');
    assert.equal(joined.member.id, b.memberId);

    // Os dois transmitem ao mesmo tempo.
    await post('/api/status', { roomId: a.roomId, memberId: a.memberId, token: a.token, live: true });
    await post('/api/status', { roomId: a.roomId, memberId: b.memberId, token: b.token, live: true });
    assert.equal((await sb.next(e => e.type === 'member-live')).member.id, a.memberId);
    assert.equal((await sa.next(e => e.type === 'member-live')).member.id, b.memberId);
    const info = await fetch(`${base}/api/rooms/${a.roomId}`).then(r => r.json());
    assert.equal(info.live, 2); assert.equal(info.online, 2);

    // A envia oferta a B (A publica); B envia oferta a A (B publica).
    assert.equal((await post('/api/signal', { roomId: a.roomId, memberId: a.memberId, token: a.token, to: b.memberId, pub: a.memberId, kind: 'offer', payload: { sdp: 'x' } })).status, 200);
    const s1 = await sb.next(e => e.type === 'signal');
    assert.deepEqual([s1.from, s1.pub, s1.kind], [a.memberId, a.memberId, 'offer']);
    await post('/api/signal', { roomId: a.roomId, memberId: b.memberId, token: b.token, to: a.memberId, pub: a.memberId, kind: 'answer', payload: { sdp: 'y' } });
    const s2 = await sa.next(e => e.type === 'signal');
    assert.deepEqual([s2.from, s2.pub, s2.kind], [b.memberId, a.memberId, 'answer']);

    // Segurança: token errado e "pub" de terceiros são recusados.
    assert.equal((await post('/api/signal', { roomId: a.roomId, memberId: b.memberId, token: 'errado', to: a.memberId, pub: b.memberId, kind: 'offer', payload: {} })).status, 403);
    assert.equal((await post('/api/signal', { roomId: a.roomId, memberId: b.memberId, token: b.token, to: a.memberId, pub: 'outro', kind: 'offer', payload: {} })).status, 400);

    await post('/api/leave', { roomId: a.roomId, memberId: b.memberId, token: b.token });
    assert.equal((await sa.next(e => e.type === 'member-left')).id, b.memberId);
    sa.close(); sb.close();
  } finally {
    server.closeAllConnections?.(); await new Promise(r => server.close(r));
  }
});
