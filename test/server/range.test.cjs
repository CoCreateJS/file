const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

test('HTTP binary ranges through the File server', async (t) => {
    const source = new Uint8Array(10000);
    for (let i = 0; i < source.length; i++) source[i] = i % 256;
    const record = {
        uuid: 'file-uuid', pathname: '/video.mp4',
        'content-type': 'video/mp4',
        srcMetadata: { type: 'Uint8Array', size: source.length },
        headers: { 'cache-control': 'public, max-age=60', etag: '"v1"' },
        src: { $binary: 1 },
        $binary: [new Uint8Array([99]), source]
    };
    const requests = [];
    let alterBytes;
    const server = {
        config: { async get() { return undefined; } },
        db: {
            async getOrganization() { return { uuid: 'org-uuid' }; },
            async execute(request) {
                requests.push(request);
                const query = request.filter.query;
                const predicates = query.$and || [query];
                const path = predicates.find(item => item.pathname)?.pathname;
                const uuid = predicates.find(item => item.uuid)?.uuid;
                if ((path && path !== record.pathname) || (uuid && uuid !== record.uuid))
                    return { object: [] };
                const result = { ...record, $binary: [...record.$binary] };
                const bytes = predicates.find(item => item.src?.$bytes)?.src.$bytes;
                if (request.filter.key?.src === 0) delete result.src;
                else if (bytes) {
                    assert.equal(bytes.type, 'Uint8Array');
                    assert.equal(uuid, record.uuid);
                    assert.equal(request.organizationId, 'org-uuid');
                    const selected = source.subarray(bytes.position, bytes.position + bytes.length);
                    const view = new Uint8Array(selected.byteLength + 4);
                    view.set(selected, 2);
                    result.$binary[1] = view.subarray(2, 2 + selected.byteLength);
                    if (alterBytes) await alterBytes(result);
                }
                return { object: [result] };
            }
        }
    };
    const { init } = await import('../../src/server/index.js');
    const file = await init(server);
    const listener = http.createServer((req, res) =>
        file.send(req, res, new URL(req.url, 'http://example.test')));
    await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => listener.close(resolve)));
    async function request(headers = {}, method = 'GET', path = record.pathname) {
        requests.length = 0;
        return new Promise((resolve, reject) => {
            const req = http.request({ hostname: '127.0.0.1',
                port: listener.address().port, path, method, headers }, res => {
                const chunks = [];
                res.on('data', chunk => chunks.push(chunk));
                res.on('error', reject);
                res.on('end', () => resolve({ status: res.statusCode,
                    headers: res.headers, body: Buffer.concat(chunks) }));
            });
            req.on('error', reject);
            req.setTimeout(5000, () => req.destroy(new Error('HTTP timeout')));
            req.end();
        });
    }
    const cases = [
        [undefined, 200, 0, 10000],
        ['bytes=0-999', 206, 0, 1000],
        ['bytes=2000-2999', 206, 2000, 1000],
        ['bytes=5000-', 206, 5000, 5000],
        ['bytes=-1000', 206, 9000, 1000],
        ['bytes=9000-15000', 206, 9000, 1000],
        ['bytes=0-0', 206, 0, 1],
        ['bytes=10000-', 416, 0, 0],
        ['bytes=-0', 416, 0, 0],
        ['bytes=500-100', 200, 0, 10000],
        ['bytes=0-1,4-5', 200, 0, 10000],
        ['items=0-1', 200, 0, 10000]
    ];
    for (const [range, status, position, length] of cases) {
        await t.test(String(range), async () => {
            const res = await request(range === undefined ? {} : { range });
            assert.equal(res.status, status);
            assert.equal(res.headers['accept-ranges'], 'bytes');
            assert.equal(res.headers['content-length'], String(length));
            assert.equal(res.headers['content-range'], status === 206
                ? 'bytes ' + position + '-' + (position + length - 1) + '/10000'
                : status === 416 ? 'bytes */10000' : undefined);
            assert.deepEqual(res.body, Buffer.from(source.slice(position, position + length)));
            assert.equal(requests[0].filter.key.src, 0);
            assert.equal(requests.length, length ? 2 : 1);
            if (length) {
                const bytes = requests[1].filter.query.$and.find(item => item.src).src.$bytes;
                assert.deepEqual(bytes, { position, length, type: 'Uint8Array' });
            }
        });
    }
    await t.test('HEAD ignores Range and does not read bytes', async () => {
        const res = await request({ range: 'bytes=0-9' }, 'HEAD');
        assert.equal(res.status, 200);
        assert.equal(res.headers['content-length'], '10000');
        assert.equal(res.body.length, 0);
        assert.equal(requests.length, 1);
    });
    await t.test('If-Range strong match and mismatch', async () => {
        assert.equal((await request({ range: 'bytes=0-9', 'if-range': '"v1"' })).status, 206);
        assert.equal((await request({ range: 'bytes=0-9', 'if-range': '"v2"' })).status, 200);
        assert.equal((await request({ range: 'bytes=0-9', 'if-range': 'W/"v1"' })).status, 200);
    });
    await t.test('conditional 304 precedes Range', async () => {
        const res = await request({ range: 'bytes=0-9', 'if-none-match': '"v1"' });
        assert.equal(res.status, 304);
        assert.equal(res.body.length, 0);
        assert.equal(requests.length, 1);
    });
    await t.test('private resource is denied without byte retrieval', async () => {
        const original = record.headers['cache-control'];
        record.headers['cache-control'] = 'private';
        try {
            const res = await request({ range: 'bytes=0-9' });
            assert.equal(res.status, 403);
            assert.equal(requests.some(r => r.filter.query.$and), false);
        } finally { record.headers['cache-control'] = original; }
    });
    await t.test('conditional response removes conflicting stored framing', async () => {
        const original = record.headers;
        record.headers = { ...original, 'Transfer-Encoding': 'chunked',
            'Content-Length': '999', 'Content-Range': 'bytes 0-998/10000' };
        try {
            const res = await request({ range: 'bytes=0-9', 'if-none-match': '"v1"' });
            assert.equal(res.status, 304);
            assert.equal(res.body.length, 0);
            assert.equal(res.headers['transfer-encoding'], undefined);
            assert.equal(res.headers['content-length'], undefined);
            assert.equal(res.headers['content-range'], undefined);
            assert.equal(res.headers.etag, '"v1"');
            assert.equal(requests.length, 1);
        } finally { record.headers = original; }
    });
    for (const [name, alter] of [
        ['DB rejection', () => { throw new Error('fixture DB failure'); }],
        ['wrong binary type', result => { result.$binary[1] = 'not binary'; }],
        ['wrong binary length', result => { result.$binary[1] = new Uint8Array(1); }],
        ['changed size', result => { result.srcMetadata = { ...result.srcMetadata, size: 9999 }; }],
        ['changed MIME', result => { result['content-type'] = 'audio/mp4'; }],
        ['changed access policy', result => { result.headers = { 'cache-control': 'private' }; }],
        ['changed UUID', result => { result.uuid = 'other'; }]
    ]) {
        await t.test(name + ' fails closed', async () => {
            alterBytes = alter;
            try {
                const res = await request({ range: 'bytes=0-9' });
                assert.equal(res.status, 500);
                assert.equal(res.headers['content-range'], undefined);
                assert.equal(res.body.toString(), 'File request failed');
                assert.equal(requests.length, 2);
            } finally { alterBytes = undefined; }
        });
    }
    await t.test('missing resource', async () => {
        assert.equal((await request({ range: 'bytes=0-9' }, 'GET', '/missing.mp4')).status, 404);
    });
});
