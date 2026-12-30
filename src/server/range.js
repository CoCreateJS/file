/**
 * Normalize a single HTTP byte range against the representation's byte size.
 * HTTP endpoints are inclusive; the DB consumes position and length.
 * Non-valid results distinguish absent, malformed, unsupported and
 * unsatisfiable requests so the HTTP caller can choose its response policy.
 */
export function parseRange(range, size) {
    if (!Number.isSafeInteger(size) || size < 0) {
        throw new RangeError("Invalid representation size");
    }
    if (range == null) return { status: "absent" };
    if (typeof range !== "string") return { status: "malformed" };

    const match = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+)=(.*)$/.exec(range.trim());
    if (!match) return { status: "malformed" };
    if (match[1].toLowerCase() !== "bytes") return { status: "unsupported" };

    const ranges = match[2].split(",");
    const parsed = [];
    for (const item of ranges) {
        const part = /^(\d*)-(\d*)$/.exec(item.trim());
        if (!part || (!part[1] && !part[2])) return { status: "malformed" };
        const start = part[1] ? BigInt(part[1]) : null;
        const end = part[2] ? BigInt(part[2]) : null;
        if (start !== null && end !== null && end < start) {
            return { status: "malformed" };
        }
        parsed.push({ start, end });
    }
    if (parsed.length !== 1) return { status: "unsupported" };

    const { start, end } = parsed[0];
    const total = BigInt(size);
    if (total === 0n) return { status: "unsatisfiable" };

    let position, length;
    if (start === null) {
        if (end === 0n) return { status: "unsatisfiable" };
        length = end > total ? total : end;
        position = total - length;
    } else {
        if (start >= total) return { status: "unsatisfiable" };
        position = start;
        const last = end === null || end >= total ? total - 1n : end;
        length = last - start + 1n;
    }
    return { status: "valid", position: Number(position), length: Number(length) };
}
