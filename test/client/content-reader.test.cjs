const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');

test('default binary mode preserves native File identity without reading its content', async () => {
    const helpers = await import('@cocreate/utils/file');
    const source = fs.readFileSync(require.resolve('../../src/client/index.js'), 'utf8');
    const code = source.slice(source.indexOf('async function readFile('), source.indexOf('\nfunction setFiles('));
    const readFile = vm.runInNewContext(`(${code})`, helpers);
    const file = new File([Uint8Array.of(0, 255, 20)], 'document.pdf', { type: 'application/pdf;charset=binary' });
    Object.defineProperty(file, 'arrayBuffer', { value: async () => { throw new Error('Binary content was read'); } });
    assert.equal(await readFile(file), file);
    assert.equal(file.src, file);
});

test('raster, PDF, audio, video, font, and unknown binary formats preserve native Files', async () => {
    const helpers = await import('@cocreate/utils/file');
    const source = fs.readFileSync(require.resolve('../../src/client/index.js'), 'utf8');
    const code = source.slice(source.indexOf('async function readFile('), source.indexOf('\nfunction setFiles('));
    const readFile = vm.runInNewContext(`(${code})`, helpers);
    for (const [name, type] of [
        ['image.png', 'image/png'], ['document.pdf', 'application/pdf'], ['track.mp3', 'audio/mpeg'],
        ['clip.mp4', 'video/mp4'], ['font.woff2', 'font/woff2'], ['payload.unknown', 'application/x-unknown']
    ]) {
        const file = new File([Uint8Array.of(0, 255, 20)], name, { type });
        Object.defineProperty(file, 'arrayBuffer', { value: async () => { throw new Error('Binary content was read'); } });
        assert.equal(await readFile(file), file);
        assert.equal(file.src, file);
    }
});

test('default binary mode preserves Blob identity without reading its content', async () => {
    const helpers = await import('@cocreate/utils/file');
    const source = fs.readFileSync(require.resolve('../../src/client/index.js'), 'utf8');
    const code = source.slice(source.indexOf('async function readFile('), source.indexOf('\nfunction setFiles('));
    const readFile = vm.runInNewContext(`(${code})`, helpers);
    const blob = new Blob([Uint8Array.of(0, 255)], { type: 'application/octet-stream' });
    Object.defineProperty(blob, 'arrayBuffer', { value: async () => { throw new Error('Binary content was read'); } });
    assert.equal(await readFile(blob), blob);
    assert.equal(blob.src, blob);
});

test('default textual MIME types decode to ordinary strings', async () => {
    const helpers = await import('@cocreate/utils/file');
    const source = fs.readFileSync(require.resolve('../../src/client/index.js'), 'utf8');
    const code = source.slice(source.indexOf('async function readFile('), source.indexOf('\nfunction setFiles('));
    const readFile = vm.runInNewContext(`(${code})`, helpers);
    for (const [name, type] of [
        ['index.html', 'text/html'], ['site.css', 'text/css'], ['app.js', 'text/javascript'],
        ['data.json', 'application/json'], ['icon.svg', 'image/svg+xml'], ['notes.txt', 'text/plain']
    ]) {
        const file = new File(['plain'], name, { type });
        assert.equal(await readFile(file), file);
        assert.equal(file.src, 'plain');
    }
});

test('explicit browser read modes remain available', async () => {
    const helpers = await import('@cocreate/utils/file');
    const source = fs.readFileSync(require.resolve('../../src/client/index.js'), 'utf8');
    const code = source.slice(source.indexOf('async function readFile('), source.indexOf('\nfunction setFiles('));
    const readFile = vm.runInNewContext(`(${code})`, helpers);
    const file = new File([Uint8Array.of(0, 255, 20)], 'document.pdf', { type: 'application/pdf;charset=binary' });

    await readFile(file, 'readAsDataURL');
    assert.equal(file.src, 'data:application/pdf;charset=binary;base64,AP8U');

    await readFile(file, 'readAsArrayBuffer');
    assert.equal(Object.prototype.toString.call(file.src), '[object ArrayBuffer]');
    assert.deepEqual(Array.from(new Uint8Array(file.src)), [0, 255, 20]);

    await readFile(file, 'readAsBinaryString');
    assert.equal(file.src, '\u0000ÿ\u0014');

    await readFile(file, 'readAsText');
    assert.equal(typeof file.src, 'string');

    await readFile(file, 'blob');
    assert.equal(file.src, file);
});

test('client rejects a failed read without replacing existing contents', async () => {
    const helpers = await import('@cocreate/utils/file');
    const source = fs.readFileSync(require.resolve('../../src/client/index.js'), 'utf8');
    const code = source.slice(source.indexOf('async function readFile('), source.indexOf('\nfunction setFiles('));
    const readFile = vm.runInNewContext(`(${code})`, helpers);
    const file = new File(['image'], 'image.png', { type: 'image/png' });
    file.src = 'previous';
    Object.defineProperty(file, 'arrayBuffer', { value: async () => { throw new Error('Read failed'); } });
    await assert.rejects(readFile(file, 'readAsText'), /Read failed/);
    assert.equal(file.src, 'previous');
});

