const { test } = require('node:test');
const assert = require('node:assert/strict');

async function setup(records) {
    const requests = [];
    const server = {
        config: { async get() { return undefined; } },
        db: {
            async execute(request) {
                requests.push(request);
                const record = records.find(item => item.pathname === request.filter.query.pathname);
                return { object: record ? [record] : [] };
            }
        }
    };
    const { init } = await import('../../src/server/index.js');
    const file = await init(server);
    return { file, server, requests };
}

test('file lookup uses the exact pathname and UUID document identity', async () => {
    const record = {
        uuid: 'file-uuid',
        pathname: '/components/item.html',
        src: 'file contents',
        headers: { 'cache-control': 'public' }
    };
    const { file, server, requests } = await setup([record]);

    const result = await file.resolveFile({
        pathname: record.pathname,
        hostname: 'example.test',
        organizationId: 'organization-uuid',
        db: server.db,
        request: { method: 'GET', headers: {} }
    });

    assert.equal(result.statusCode, 200);
    assert.equal(result.src, record.src);
    assert.deepEqual(requests[0].filter.query, {
        host: { $in: ['example.test', '*'] },
        pathname: record.pathname
    });
    assert.equal(requests[0].organizationId, 'organization-uuid');
});

test('missing exact file returns 404 without probing a legacy wildcard path', async () => {
    const { file, server, requests } = await setup([]);

    const result = await file.resolveFile({
        pathname: '/components/missing.html',
        hostname: 'example.test',
        organizationId: 'organization-uuid',
        db: server.db,
        request: { method: 'GET', headers: {} }
    });

    assert.equal(result.statusCode, 404);
    assert.match(result.src, /File not found/);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].filter.query.pathname, '/components/missing.html');
});

test('complete DB binary src resolves its owner-local collection entry without changing the record', async () => {
    const bytes = new Uint8Array(new Uint8Array([90, 1, 2, 3, 91]).buffer, 1, 3);
    const record = { uuid: 'binary-file', pathname: '/media/example.bin', src: { $binary: 2 },
        $binary: [new Uint8Array([99]), new Uint8Array([98]), bytes], headers: { 'cache-control': 'public' } };
    const { file, server } = await setup([record]);
    const result = await file.resolveFile({ pathname: record.pathname, hostname: 'example.test',
        organizationId: 'organization-uuid', db: server.db, request: { method: 'GET', headers: {} } });
    assert.equal(result.src, bytes);
    assert.deepEqual([...result.src], [1, 2, 3]);
    assert.equal(result.src.byteOffset, bytes.byteOffset);
    assert.equal(record.src.$binary, 2);
    assert.equal(record.$binary[2], bytes);
});

test('complete empty DB binary src resolves and native and data URL sources stay unchanged', async () => {
    const cases = [
        { name: 'empty owner-local binary', source: new Uint8Array(0), ownerLocal: true },
        { name: 'native', source: new Uint8Array([4, 5]) },
        { name: 'data URL', source: 'data:application/octet-stream;base64,BAU=' },
        { name: 'html', source: '<p>ok</p>' },
        { name: 'css', source: 'body { color: red }' },
        { name: 'javascript', source: 'export default 1' },
        { name: 'json', source: '{"ok":true}' }
    ];
    for (const { name, source, ownerLocal } of cases) {
        const record = ownerLocal
            ? { uuid: name, pathname: `/${name}`, src: { $binary: 0 }, $binary: [source], headers: { 'cache-control': 'public' } }
            : { uuid: name, pathname: `/${name}`, src: source, headers: { 'cache-control': 'public' } };
        const { file, server } = await setup([record]);
        const result = await file.resolveFile({ pathname: record.pathname, hostname: 'example.test',
            organizationId: 'organization-uuid', db: server.db, request: { method: 'GET', headers: {} } });
        assert.equal(result.src, source, name);
    }
});

test('invalid and missing owner-local DB binary src references reject through the existing failure path', async () => {
    for (const [name, src, binaries] of [
        ['missing collection', { $binary: 0 }, undefined],
        ['out of bounds', { $binary: 1 }, [new Uint8Array([1])]],
        ['invalid index', { $binary: '0' }, [new Uint8Array([1])]],
        ['ambiguous reference', { $binary: 0, extra: true }, [new Uint8Array([1])]],
        ['non-byte entry', { $binary: 0 }, ['not bytes']]
    ]) {
        const record = { uuid: name, pathname: '/invalid', src, headers: { 'cache-control': 'public' } };
        if (binaries) record.$binary = binaries;
        const { file, server } = await setup([record]);
        await assert.rejects(file.resolveFile({ pathname: record.pathname, hostname: 'example.test',
            organizationId: 'organization-uuid', db: server.db,
            request: { method: 'GET', headers: {} } }), /Invalid DB binary src reference/, name);
    }
});

test('projected full read resolves src from its own second DB response', async () => {
    const bytes = new Uint8Array([7, 8]);
    const metadata = { uuid: 'projected-binary', pathname: '/projected.bin', headers: { 'cache-control': 'public' } };
    const payload = { ...metadata, src: { $binary: 1 }, $binary: [new Uint8Array([0]), bytes] };
    const requests = [];
    const server = { config: { async get() { return undefined; } }, db: { async execute(request) {
        requests.push(request);
        return { object: [requests.length === 1 ? metadata : payload] };
    } } };
    const { init } = await import('../../src/server/index.js');
    const file = await init(server);
    const result = await file.resolveFile({ pathname: metadata.pathname, hostname: 'example.test',
        organizationId: 'organization-uuid', db: server.db, request: { method: 'GET', headers: {} } });
    assert.equal(result.src, bytes);
    assert.equal(requests.length, 2);
});

test('empty binary resource returns an empty bounded view without requesting payload bytes', async () => {
    const metadata = { uuid: 'empty-range', pathname: '/empty.mp4', 'content-type': 'video/mp4',
        srcMetadata: { type: 'Uint8Array', size: 0 }, headers: { 'cache-control': 'public' } };
    const requests = [];
    const { file, server } = await setup([metadata]);
    const db = { async execute(request) {
        requests.push(request);
        if (request.filter.query.$and) throw new Error('zero-length retrieval must not request payload bytes');
        return server.db.execute(request);
    } };
    const result = await file.resolveFile({ pathname: metadata.pathname, hostname: 'example.test',
        organizationId: 'organization-uuid', db, request: { method: 'GET', headers: {} }, byteResponse: true });
    assert.equal(result.statusCode, 200);
    assert.equal(result.src instanceof Uint8Array, true);
    assert.equal(result.src.byteLength, 0);
    assert.equal(requests.length, 1);
});

test('bounded DB binary src resolves a nonzero owner-local index without copying the byte view', async () => {
    const bytes = new Uint8Array(new Uint8Array([99, 7, 8, 98]).buffer, 1, 2);
    const metadata = { uuid: 'bounded-owner', pathname: '/bounded.mp4', 'content-type': 'video/mp4',
        srcMetadata: { type: 'Uint8Array', size: 3 }, headers: { 'cache-control': 'public' } };
    const payload = { ...metadata, src: { $binary: 2 },
        $binary: [new Uint8Array([0]), new Uint8Array([1]), bytes] };
    const requests = [];
    const server = { config: { async get() { return undefined; } }, db: { async execute(request) {
        requests.push(request);
        return { object: [request.filter.key?.src === 0 ? metadata : payload] };
    } } };
    const { init } = await import('../../src/server/index.js');
    const file = await init(server);
    const result = await file.resolveFile({ pathname: metadata.pathname, hostname: 'example.test',
        organizationId: 'organization-uuid', db: server.db,
        request: { method: 'GET', headers: { range: 'bytes=1-2' } }, byteResponse: true });
    assert.equal(result.statusCode, 206);
    assert.equal(result.src, bytes);
    assert.equal(result.src.byteOffset, bytes.byteOffset);
    assert.deepEqual([...result.src], [7, 8]);
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[1].filter.query.$and[2].src.$bytes,
        { position: 1, length: 2, type: 'Uint8Array' });
});
