import { parseRange } from "./range.js";
/********************************************************************************
 * Copyright (C) 2026 CoCreate and Contributors.
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published
 * by the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program. If not, see <https://www.gnu.org/licenses/>.
 *
 ********************************************************************************/

// Commercial Licensing Information:
// For commercial use of this software without the copyleft provisions of the AGPLv3,
// you must obtain a commercial license from CoCreate LLC.
// For details, visit <https://CoCreateJS.com/licenses/> or contact us at sales@CoCreateJS.com.

import * as render from '@cocreate/render/server';
import * as sitemap from '@cocreate/sitemap';
import { getCachePolicy, getLastModified, responseCacheControl } from './cachePolicy.js';
import { decodeContent, getContentType } from '@cocreate/utils/file';
import { dotNotationToObject } from '@cocreate/utils';

// Module-level reference injected during boot to prevent ESM circular loops
let server = null;

// Module default configuration
let fileServerConfig = {
    defaultCacheControl: 'public, max-age=3600',
    enableSitemapCheck: true,
    enableThemeDetection: true
};

/**
 * Loads file server configuration using the server Config API and queries database overrides
 * for 'fileServer' configurations.
 *
 * @returns {Promise<Object>} Resolved configuration object
 * @private
 * @environment server
 */
async function loadConfig() {
    const sysConfig = await server.config.get('fileServer');

    let dbConfig = null;
    if (server && server.organizationId) {
        dbConfig = await server.config.query('fileServer');
    }

    if (sysConfig) {
        dotNotationToObject(fileServerConfig, sysConfig);
    }

    if (dbConfig) {
        dotNotationToObject(fileServerConfig, dbConfig);
    }

    return fileServerConfig;
}

async function createRequestSession(request, organizationId, hostname, userId, clientId) {
    const cookies = (request.headers.cookie || "").split(";").map(value => value.trim());
    const readCookie = name => {
        const cookie = cookies.find(value => value.startsWith(`${name}=`));
        if (!cookie) return null;
        try { return decodeURIComponent(cookie.slice(name.length + 1)); } catch { return null; }
    };

    userId ??= readCookie("userId") ?? request.headers["x-cocreate-user-id"];
    clientId ??= readCookie("clientId") ?? request.headers["x-cocreate-client-id"];
    const authorization = request.headers.authorization;
    let token = typeof authorization === "string"
        ? authorization.match(/^Bearer\s+(.+)$/i)?.[1] : null;
    if (!token) {
        token = readCookie("token");
    }
    const payload = { organizationId, host: hostname, userId, clientId };
    if (token && server?.authenticate?.execute) {
        try {
            await server.authenticate.execute(payload, token);
        } catch { delete payload.userId; /* Invalid sessions remain anonymous. */ }
    } else delete payload.userId;
    return { userId: payload.userId || null, policies: [] };
}

/**
 * Main entry point for the CoCreate File System request handler.
 * Handles request URL routing, organization lookups, localization, theme detection, and rendering.
 *
 * @param {Object} request - Native Node HTTP request object
 * @param {Object} response - Native Node HTTP response object
 * @param {URL} requestUrl - Native URL parsed by the HTTP boundary.
 * @private
 * @environment server
 */
async function send(request, response, requestUrl) {
    let binaryRequest = false;
    try {
        const activeDb = server ? server.db : null;

        const hostname = requestUrl.hostname;
        const pathname = requestUrl.pathname;

        // Protocol handlers are dispatched by File Server so all named paths
        // enter through the database-backed file request boundary.
        if (server?.oauth?.isReservedPath(pathname)) {
            return server.oauth.handleRequest(request, response, requestUrl);
        }
        if (server?.mcp?.path === pathname && typeof server.mcp.handle === 'function') {
            return server.mcp.handle(request, response, requestUrl);
        }
        if (pathname.startsWith('/webhooks/')) {
            return server?.api?.webhook?.(request, response, requestUrl);
        }

        // Resolve the organization through DB
        let organization = null;
        if (server?.db) {
            try {
                organization = await server.db.getOrganization({ host: hostname });
            } catch (err) {
                console.error("[@cocreate/file/server] Failed to resolve organization details internally:", err);
            }
        }

        // 1. Check Organization active status
        if (!organization?.uuid || organization.error) {
            const src = "Organization not found for host: " + hostname;
            const file = {
                src,
                "content-type": "text/plain; charset=utf-8",
                headers: { "cache-control": "no-store" }
            };
            await sendResponse({
                response,
                method: request.method,
                src,
                statusCode: 404,
                headers: { "Content-Type": file["content-type"] },
                file,
                organizationId: null,
                db: activeDb
            });
            return;
        }

        const session = await createRequestSession(request, organization.uuid, hostname,
            requestUrl.searchParams.get("userId") || request.headers["x-cocreate-user-id"],
            requestUrl.searchParams.get("clientId") || request.headers["x-cocreate-client-id"]);
        const organizationId = organization.uuid;
        const hostScope = Array.isArray(organization.host)
            ? organization.host.find(entry => typeof entry?.name === "string" &&
                entry.name.toLowerCase() === hostname.toLowerCase())
            : undefined;
        const scopeHeaders = { organization: organizationId };
        if (typeof hostScope?.storage === "string" && hostScope.storage.trim())
            scopeHeaders.storage = hostScope.storage;
        if (typeof hostScope?.database === "string" && hostScope.database.trim())
            scopeHeaders.database = hostScope.database;
        for (const [name, value] of Object.entries(scopeHeaders)) response.setHeader(name, value);
        response.setHeader("Access-Control-Allow-Origin", "*");
        response.setHeader("Access-Control-Allow-Methods", "");
        response.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");

        // 2. Trailing Slash Redirect
        if (handleTrailingSlash(pathname, requestUrl, response)) {
            return; // Redirect occurred, execution halted
        }

        // 3. Theme Detection
        const theme = fileServerConfig.enableThemeDetection ? detectTheme(request, response) : null;

        // 4. Resolve exact file resource and status code
        const { file, src, statusCode, resolvedPathname, byteRange, binary, contentType: binaryContentType } = await resolveFile({
            pathname,
            hostname,
            organizationId,
            db: activeDb,
            session,
            request,
            byteResponse: true,
            onBinaryResolution: value => { binaryRequest = value; }
        });

        if (statusCode === 304 && !binary) {
            await sendResponse({ response, src: null, statusCode, file, organizationId,
                scopeHeaders, cachePolicies: session.policies });
            return;
        }

        // 5. Language Localization Matching
        const { lang, langRegion } = parseLanguage(resolvedPathname, request?.headers);
        const state = request?.headers?.["x-state"] || request?.headers?.state;

        const contentType = binaryContentType || file?.["content-type"] || getContentType({
            value: src, pathname: resolvedPathname, fallback: "text/html"
        });

        // 6. Output Normalization and Rendering
        const finalSrc = binary ? src : await normalizeSrc({
            src,
            contentType: getContentType({ contentType }),
            pathname: resolvedPathname,
            file,
            organization,
            requestUrl,
            langRegion,
            lang,
            theme,
            state,
            session,
            db: activeDb
        });


        // 7. Send final response
        await sendResponse({
            response,
            method: request.method,
            src: finalSrc,
            statusCode,
            byteRange,
            headers: { "Content-Type": contentType },
            file,
            organizationId: organizationId,
            scopeHeaders,
            db: activeDb,
            cachePolicies: session.policies,
            organizationCacheControl: organization["cache-control"]
        });

        // 8. Async Sitemap Check
        if (!binary && fileServerConfig.enableSitemapCheck && file && statusCode < 400) {
            await sitemap.check({ file, host: hostname, db: activeDb });
        }

    } catch (error) {
        console.error("Critical error in FileSystem handler:", error);
        if (response.headersSent) { response.destroy(error); return; }
        response.writeHead(binaryRequest ? 500 : 400, { "Content-Type": "text/plain" });
        response.end(binaryRequest ? "File request failed" : "Invalid host format");
    }
}

/**
 * Resolves organization files and applies their access policies.
 * Missing or denied files receive inline text responses.
 * @private
 * @environment server
 */
// Keep pathname resolution identical for metadata and full-content reads.
function fileQuery({ pathname, hostname, organizationId, metadataOnly = false }) {
    return {
        execute: "db.object.read",
        host: hostname,
        array: "files",
        organizationId,
        filter: {
            query: {
                host: { $in: [hostname, "*"] },
                pathname
            },
            ...(metadataOnly ? { key: { src: 0 } } : {}),
            limit: 1
        }
    };
}

// Internal metadata lookup for the range pipeline. Authorization and the
// binary size contract must be resolved before using it to serve content.
async function resolveFileMetadata({ pathname, hostname, organizationId, db }) {
    if (pathname.endsWith("/")) pathname += "index.html";
    const result = await db.execute(fileQuery({
        pathname, hostname, organizationId, metadataOnly: true
    }));
    return result?.object?.[0];
}

// Extend the authorized read rather than constructing an unrestricted read.
// Keep existing query predicates and projection restrictions intact.
function fileBytesQuery(request, uuid, { position, length }) {
    if (!uuid || !Number.isSafeInteger(position) || position < 0 ||
        !Number.isSafeInteger(length) || length <= 0 ||
        !Number.isSafeInteger(position + length)) {
        throw new RangeError("Invalid file byte range");
    }
    const filter = request.filter || {};
    const key = filter.key;
    if (key) {
        const entries = Object.entries(key);
        const inclusion = entries.some(([, value]) => value === 1);
        if (key.src === 0 || (inclusion && key.src !== 1) ||
            entries.some(([path]) => path.startsWith("src."))) {
            throw new Error("File content excluded by projection");
        }
    }
    return {
        ...request,
        filter: {
            ...filter,
            query: {
                $and: [
                    filter.query || {},
                    { uuid },
                    { src: { $bytes: { position, length, type: "Uint8Array" } } }
                ]
            },
            limit: 1
        }
    };
}

// DB binary references are local to the returned object and its $binary collection.
function sourceFromRecord(record) {
    const source = record?.src;
    if (!source || typeof source !== "object" || Array.isArray(source) ||
        !Object.prototype.hasOwnProperty.call(source, "$binary")) return source;

    const index = source.$binary;
    const binaries = record.$binary;
    if (Object.keys(source).length !== 1 || !Number.isSafeInteger(index) || index < 0 ||
        !Array.isArray(binaries) || index >= binaries.length || !(binaries[index] instanceof Uint8Array)) {
        throw new Error("Invalid DB binary src reference");
    }
    return binaries[index];
}

// Range is defined for GET only. If-Range requires a strong validator.
function requestRange(request, file) {
    if (request?.method !== "GET") return undefined;
    const headers = request.headers || {};
    const range = headers.range;
    const validator = headers["if-range"];
    if (validator === undefined) return range;
    if (typeof validator !== "string") return undefined;
    const value = validator.trim();
    const etag = Object.entries(file?.headers || {})
        .find(([name]) => name.toLowerCase() === "etag")?.[1];
    // Weak ETags and dates without a known strong validator fall back to GET.
    if (/^"[^"]*"$/.test(value) && value === etag) return range;
    return undefined;
}

// Provisional mock metadata contract; replace with DB-native metadata at FR09.
// Only public, untransformed native binary resources enter this fast path.
// Restricted resources retain the existing authorization lifecycle.
async function resolveByteResponse({ file, query, db, request, policy }) {
    const metadata = file?.srcMetadata;
    const size = metadata?.size;
    const contentType = file?.["content-type"];
    if (!file?.uuid || metadata?.type !== "Uint8Array" ||
        !Number.isSafeInteger(size) || size < 0 ||
        typeof contentType !== "string" ||
        !/^(video\/|audio\/|image\/(?!svg\+xml)|application\/(pdf|octet-stream)(?:;|$))/i.test(contentType) ||
        Object.entries(file.headers || {}).some(([name, value]) =>
            name.toLowerCase() === "content-encoding" && String(value).toLowerCase() !== "identity")) return;
    if (policy.policy !== "public") return;
    const range = parseRange(requestRange(request, file), size);
    let statusCode = policy.status;
    let src;
    let byteRange;
    if (statusCode !== 304) {
        byteRange = { size };
        if (range.status === "unsatisfiable") statusCode = 416;
        else if (range.status === "valid") {
            statusCode = 206;
            Object.assign(byteRange, { position: range.position, length: range.length });
        }
        if (request.method !== "HEAD" && statusCode !== 416) {
            const position = byteRange.position ?? 0;
            const length = byteRange.length ?? size;
            if (length === 0) src = new Uint8Array(0);
            else {
                const result = await db.execute(fileBytesQuery(query, file.uuid, { position, length }));
                const record = !result?.error && result?.object?.find(item => item.uuid === file.uuid);
                const recordSrc = sourceFromRecord(record);
                if (!record || getCachePolicy(record).policy !== "public" ||
                    record.srcMetadata?.size !== size || record.srcMetadata?.type !== metadata.type ||
                    record["content-type"] !== contentType ||
                    !(recordSrc instanceof Uint8Array) || recordSrc.byteLength !== length) {
                    throw new Error("Binary resource changed or byte retrieval failed");
                }
                src = recordSrc;
            }
        }
    }
    return { file, src, statusCode, byteRange, contentType };
}

async function resolveFile({ pathname, hostname, organizationId, db, session, request, recursive = false, byteResponse = false, onBinaryResolution }) {
    const activeDb = db || (server ? server.db : null);
    let statusCode = 200;
    let file;

    if (pathname.endsWith("/")) {
        pathname += "index.html";
    }

    const query = fileQuery({ pathname, hostname, organizationId });
    if (byteResponse && !recursive && (request?.method === "GET" || request?.method === "HEAD")) {
        onBinaryResolution?.(true);
        const metadata = await resolveFileMetadata({ pathname, hostname, organizationId, db: activeDb });
        const policy = getCachePolicy(metadata, { headers: request.headers, method: request.method });
        const binary = await resolveByteResponse({ file: metadata, query, db: activeDb, request, policy });
        if (binary) {
            session?.policies?.push(policy);
            return { ...binary, resolvedPathname: pathname, cachePolicy: policy, binary: true };
        }
        onBinaryResolution?.(false);
    }

    const result = await activeDb.execute(query);
    file = result?.object?.[0];
    if (!file) statusCode = 404;

    let cachePolicy = getCachePolicy(file, { headers: request?.headers, method: request?.method, recursive });
    if (statusCode === 200 && cachePolicy.policy !== "public") {
        if (!file?.uuid || !session?.userId) {
            statusCode = 403;
        } else if (cachePolicy.policy === "authorize") {
            const authorizationRequest = {
                execute: "db.object.read", host: hostname, array: "files",
                organizationId: organizationId, userId: session.userId,
                filter: { query: { uuid: file.uuid }, limit: 1 }
            };
            let permission;
            try {
                permission = await server?.authorize?.request(authorizationRequest);
            } catch {
                permission = null;
            }
            if (permission !== true) statusCode = 403;
            else {
                const result = await activeDb.execute(authorizationRequest);
                const allowed = !result?.error && result?.object?.find(item => String(item.uuid) === String(file.uuid));
                // A projection that excludes content must not trigger an unrestricted second read.
                if (!allowed || allowed.src == null) statusCode = 403;
                else file = allowed;
            }
        }
    }

    if (statusCode === 403 || statusCode === 404) {
        file = createResponseFile(pathname, statusCode);
    } else if (statusCode === 200) statusCode = cachePolicy.status;

    let src = statusCode === 304 ? null : sourceFromRecord(file) || "";
    if (statusCode !== 304 && file?.uuid && file.src == null) {
        const result = await activeDb.execute({
            execute: "db.object.read", host: hostname, array: file.array,
            object: { uuid: file.uuid }, organizationId: organizationId
        });
        const payload = result?.object?.find(item => String(item.uuid) === String(file.uuid));
        src = sourceFromRecord(payload) || "";
    }
    if (statusCode === 200 && !src) {
        statusCode = 404;
        file = createResponseFile(pathname, statusCode);
        src = file.src;
    }
    if (statusCode >= 400) cachePolicy = { ...cachePolicy, cacheControl: "no-store", status: statusCode };
    if (!recursive || statusCode !== 304) session?.policies?.push(cachePolicy);
    // Return per-request metadata without mutating a shared CRUD document.
    file = { ...file, src, status: statusCode };
    return { file, src, statusCode, resolvedPathname: pathname, cachePolicy };
}

function createResponseFile(pathname, statusCode) {
    const missing = statusCode === 404;
    const message = missing ? `File not found: ${pathname}` : `Access denied: ${pathname}`;
    return {
        pathname,
        name: pathname.split("/").pop() || pathname,
        src: message,
        "content-type": "text/plain; charset=utf-8",
        headers: { "cache-control": "no-store" }
    };
}

/**
 * Detects color scheme from HTTP headers and updates client indicators.
 * @private
 * @environment server
 */
function detectTheme(request, response) {
    let theme;
    const headers = request?.headers || {};
    // Prefer the browser hint; custom headers provide a fallback for other clients.
    for (const name of [
        "sec-ch-prefers-color-scheme",
        "x-prefers-color-scheme",
        "x-color-scheme",
        "prefers-color-scheme"
    ]) {
        const value = headers[name];
        if (typeof value !== "string") continue;
        const token = value.split(",")[0].trim().replace(/^"|"$/g, "").toLowerCase();
        if (token === "dark" || token === "light") {
            theme = token;
            break;
        }
    }
    if (theme && response) {
        response.setHeader("X-Preferred-Color-Scheme", theme);
    }
    return theme;
}

/**
 * Standardizes directory matching redirection configurations.
 * @private
 * @environment server
 */
function handleTrailingSlash(pathname, requestUrl, response) {
    if (!pathname.endsWith("/")) {
        const lastSegment = pathname.split("/").slice(-1)[0];
        if (!lastSegment.includes(".")) {
            const search = requestUrl.search || "";
            response.writeHead(301, { Location: pathname + "/" + search });
            response.end();
            return true;
        }
    }
    return false;
}

/**
 * Extracts explicit or implicit preferred localization tokens from endpoints.
 * @private
 * @environment server
 */
function parseLanguage(pathname, headers) {
    const bcp47Regex = /^\/([a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})?)\//;
    const langMatch = pathname.match(bcp47Regex);
    let lang, langRegion;

    if (langMatch) {
        langRegion = langMatch[1];
        lang = langRegion.split("-")[0];
        const basePathname = pathname.replace("/" + langRegion, "");
        return { lang, langRegion, basePathname };
    }

    const acceptLang = headers?.["accept-language"];
    if (acceptLang) {
        const preferred = acceptLang.split(",")[0].trim();
        if (preferred) {
            lang = preferred.split("-")[0];
            langRegion = preferred;
        }
    }
    return { lang, langRegion, basePathname: pathname };
}

/**
 * Formats, cleans, parses, and executes rendering transformations based on content types.
 * @private
 * @environment server
 */
async function normalizeSrc({ src, contentType, pathname, file, organization, requestUrl, langRegion, lang, theme, state, session, db }) {
    const activeDb = db || (server ? server.db : null);
    const isBase64Only = (s) =>
        typeof s === "string" && s.length > 0 && /^[A-Za-z0-9+/=\-_]+$/.test(s.replace(/\s+/g, '')) && s.replace(/\s+/g, '').length % 4 === 0;

    const parseDataUri = (s) => {
        const m = /^data:([^;]+)(;base64)?,(.*)$/is.exec(s);
        if (!m) return null;
        return { mime: m[1].toLowerCase(), isBase64: !!m[2], data: m[3] };
    };

    // Fonts
    if (contentType.startsWith("font/") || /\.(woff2?|ttf|otf)$/i.test(pathname)) {
        if (Buffer.isBuffer(src)) return src;
        if (typeof src !== "string") return Buffer.from("");

        const cleanedSrc = src.trim();
        const d = parseDataUri(cleanedSrc);
        if (d?.isBase64) {
            return decodeContent({ value: d.data, encoding: "base64", format: "bytes" });
        }

        const stripped = cleanedSrc.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
        if (isBase64Only(stripped)) {
            return decodeContent({ value: stripped, encoding: "base64", format: "bytes" });
        }

        // Graceful fallback for binary or raw font strings instead of throwing
        try {
            return decodeContent({ value: src, encoding: "binary", format: "bytes" });
        } catch (_) {
            return decodeContent({ value: src, encoding: "utf8", format: "bytes" });
        }
    }

    // Data URIs
    if (typeof src === "string") {
        const d = parseDataUri(src);
        if (d) {
            if (d.mime === "image/svg+xml") {
                if (d.isBase64) return decodeContent({ value: d.data, encoding: "base64", format: "text" });
                try {
                    return decodeContent({ value: src, format: "text", fatal: true });
                } catch (_) {
                    return d.data;
                }
            }
            if (/^(image\/(png|jpe?g|webp|bmp|gif|x-icon|vnd\.microsoft\.icon|ico)|video\/.*|audio\/.*)$/i.test(d.mime)) {
                if (d.isBase64) return decodeContent({ value: d.data, encoding: "base64", format: "bytes" });
            }
            if (!d.isBase64) {
                try {
                    return decodeContent({ value: src, format: "text", fatal: true });
                } catch (_) {
                    return d.data;
                }
            }
        }
    }

    // Plain base64-only string
    if (isBase64Only(src)) {
        if (
            contentType.startsWith("image/") ||
            contentType.startsWith("font/") ||
            contentType.startsWith("video/") ||
            contentType.startsWith("audio/") ||
            contentType === "application/octet-stream"
        ) {
            return decodeContent({ value: src, encoding: "base64", format: "bytes" });
        }
        return src;
    }

    // HTML rendering
    if (contentType === "text/html") {
        const recursiveResolve = async (nestedPathname) => {
            const resolved = await resolveFile({
                pathname: nestedPathname,
                hostname: requestUrl.hostname,
                organizationId: organization.uuid,
                session,
                recursive: true,
                db: activeDb
            });
            return resolved?.file || null;
        };

        return await render.HTML({
            file,
            organization,
            urlObject: requestUrl,
            langRegion,
            lang,
            theme,
            state,
            resolveFile: recursiveResolve,
            db: activeDb
        });
    }

    // XML host replacement
    if ((contentType === "text/xml" || contentType === "application/xml") && typeof src === "string") {
        const protocol = "https://";
        return src.replaceAll("{{$host}}", `${protocol}${requestUrl.hostname}`);
    }

    return src;
}

/**
 * Handles setting response headers, caching guidelines, bandwidth tracking, and returning binary strings.
 * @private
 * @environment server
 */
async function sendResponse({ response, src, statusCode, headers, file, organizationId, scopeHeaders, db, organizationCacheControl, cachePolicies, byteRange, method }) {
    try {
        const responseHeaders = { ...headers };
        const getHeaderKey = (name) => Object.keys(responseHeaders)
            .find((key) => key.toLowerCase() === name.toLowerCase());
        const getHeader = (name) => {
            const key = getHeaderKey(name);
            return key ? responseHeaders[key] : undefined;
        };
        const setHeader = (name, value) => {
            const key = getHeaderKey(name);
            if (key && key !== name) delete responseHeaders[key];
            responseHeaders[name] = value;
        };

        if (file?.headers && typeof file.headers === "object" && !Array.isArray(file.headers)) {
            for (const [name, value] of Object.entries(file.headers)) {
                if (value !== undefined && value !== null) setHeader(name, value);
            }
        }

        // Host scope is resolved by the server and must not be overridden by file metadata.
        for (const [name, value] of Object.entries(scopeHeaders ?? {})) {
            if (value !== undefined && value !== null) setHeader(name, value);
        }

        const updated = getLastModified(file);
        if (updated && getHeader("Last-Modified") === undefined) setHeader("Last-Modified", updated);
        const cacheControl = statusCode >= 400
            ? "no-cache, no-store, must-revalidate"
            : responseCacheControl(cachePolicies?.length ? cachePolicies : [getCachePolicy(file)]);
        setHeader("Cache-Control", cacheControl);
        if (getHeader("Accept-CH") === undefined) {
            setHeader("Accept-CH", "Sec-CH-Prefers-Color-Scheme");
        }
        if (getHeader("Accept-CH-Lifetime") === undefined) {
            setHeader("Accept-CH-Lifetime", "86400");
        }
        if (getHeader("Critical-CH") === undefined) {
            setHeader("Critical-CH", "Sec-CH-Prefers-Color-Scheme");
        }
        const vary = getHeader("Vary");
        const themeHeaders = "Sec-CH-Prefers-Color-Scheme, Prefers-Color-Scheme, X-Prefers-Color-Scheme, X-Color-Scheme, X-State, State";
        setHeader("Vary", vary === "*" ? "*" : vary ? `${vary}, ${themeHeaders}` : themeHeaders);

        if (src instanceof Uint8Array || Buffer.isBuffer(src)) {
            // Binary formats passed directly
        } else if (typeof src === "object") {
            src = JSON.stringify(src);
        }

        // Bodyless conditional responses must not inherit stored framing.
        // Remove every case variant, including duplicate configured names.
        if (statusCode === 304) {
            for (const name of Object.keys(responseHeaders)) {
                if (["content-length", "transfer-encoding", "content-range"].includes(name.toLowerCase())) {
                    delete responseHeaders[name];
                }
            }
        }

        // Range framing is server-owned, not configurable file metadata.
        if (byteRange) {
            const { size, position, length } = byteRange;
            if (!Number.isSafeInteger(size) || size < 0) {
                throw new RangeError("Invalid representation size");
            }
            for (const name of Object.keys(responseHeaders)) {
                if (["content-range", "content-length", "transfer-encoding", "content-encoding"].includes(name.toLowerCase())) {
                    delete responseHeaders[name];
                }
            }
            setHeader("Accept-Ranges", "bytes");
            if (statusCode === 206) {
                if (!Number.isSafeInteger(position) || position < 0 ||
                    !Number.isSafeInteger(length) || length <= 0 ||
                    length > size - position ||
                    !(src instanceof Uint8Array) || src.byteLength !== length) {
                    throw new RangeError("Invalid partial response");
                }
                setHeader("Content-Range", `bytes ${position}-${position + length - 1}/${size}`);
                setHeader("Content-Length", length);
            } else if (statusCode === 416) {
                src = undefined;
                setHeader("Content-Range", `bytes */${size}`);
                setHeader("Content-Length", 0);
            } else if (statusCode === 200) {
                if (method !== "HEAD" && (!(src instanceof Uint8Array) || src.byteLength !== size)) {
                    throw new RangeError("Invalid complete binary response");
                }
                setHeader("Content-Length", size);
            }
        }

        if (organizationId && method !== "HEAD" && statusCode !== 304) {
            process.emit("usage", {
                type: "egress",
                data: src,
                organizationId: organizationId
            });
        }
        response.writeHead(statusCode, responseHeaders);
        response.end(statusCode === 304 || method === "HEAD" ? undefined : src);
    } catch (error) {
        console.error("Error finalizing response payload:", error);
        throw error;
    }
}

/**
 * Initializes the FileServer module.
 *
 * @param {Object} serverInstance - Core server instance
 * @returns {Promise<Object>} FileServer interface object containing methods and config
 * @public
 * @environment server
 */
export async function init(serverInstance) {
    server = serverInstance;

    await loadConfig();

    const fileServer = {
        config: fileServerConfig,
        send,
        resolveFile
    };

    return fileServer;
}

export default { init };

/**
 * Serves organization files over HTTP, resolves database-backed file records, and provides cache, authorization, localization, and theme handling.
 *
 * @module file
 * @environment server
 */
