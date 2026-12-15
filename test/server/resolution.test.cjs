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
