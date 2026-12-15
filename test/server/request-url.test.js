import assert from 'node:assert/strict';
import test from 'node:test';
import { init } from '../../src/server/index.js';

for (const consumer of ['oauth', 'mcp', 'api']) {
    test(`File forwards the original request, response, and URL to ${consumer}`, async () => {
        const path = consumer === 'oauth' ? '/.well-known/oauth-authorization-server'
            : consumer === 'mcp' ? '/mcp' : '/webhooks/provider';
        const request = {
            method: 'POST',
            url: `${path}?event=paid`,
            rawBody: Buffer.from('{"id":"evt_1"}'),
            headers: { host: 'tenant.example', 'content-type': 'application/json' }
        };
        const response = { writableEnded: false };
        const requestUrl = new URL(`https://tenant.example${path}?event=paid`);
        let seen;
        const receive = (...args) => { seen = args; };
        const server = {
            config: { async get() { return { enableSitemapCheck: false }; } },
            ...(consumer === 'oauth' && { oauth: {
                isReservedPath: value => value === path,
                handleRequest: receive
            } }),
            ...(consumer === 'mcp' && { mcp: { path, handle: receive } }),
            ...(consumer === 'api' && { api: { webhook: receive } })
        };

        const fileServer = await init(server);
        await fileServer.send(request, response, requestUrl);

        assert.strictEqual(seen[0], request);
        assert.strictEqual(seen[1], response);
        assert.strictEqual(seen[2], requestUrl);
        assert.strictEqual(seen[0].rawBody, request.rawBody);
        assert.equal(seen[2].searchParams.get('event'), 'paid');
    });
}
