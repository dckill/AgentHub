import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { LogSink } from './logSink';

const PORT = parseInt(process.env.PORT || '8787');
const agenthubHome = process.env.AGENTHUB_HOME_DIR
    ? process.env.AGENTHUB_HOME_DIR.replace(/^~/, homedir())
    : join(homedir(), '.agenthub');
const logsDir = join(agenthubHome, 'app-logs');
const logSink = new LogSink({ directory: logsDir, maxFileBytes: 5 * 1024 * 1024, maxDirectoryBytes: 50 * 1024 * 1024 });
const MAX_LOG_BODY_BYTES = 64 * 1024;
const HOST = process.env.AGENTHUB_APP_LOG_HOST || '127.0.0.1';
const LOG_TOKEN = process.env.AGENTHUB_APP_LOG_TOKEN;

function formatTime(iso: string): string {
    try {
        const date = new Date(iso);
        const two = (value: number) => String(value).padStart(2, '0');
        return `${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}.${String(date.getMilliseconds()).padStart(3, '0')}`;
    } catch { return iso; }
}
function setCors(response: ServerResponse): void {
    response.setHeader('Access-Control-Allow-Origin', '*');
    response.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    response.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}
function readBody(request: IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
        let body = ''; let bytes = 0;
        request.on('data', (chunk: Buffer) => {
            bytes += chunk.length;
            if (bytes > MAX_LOG_BODY_BYTES) { request.destroy(); reject(new Error('Log request body too large')); return; }
            body += chunk;
        });
        request.on('end', () => resolve(body));
        request.on('error', reject);
    });
}
function isAuthorized(request: IncomingMessage): boolean {
    if (HOST === '127.0.0.1' || HOST === '::1') return true;
    if (!LOG_TOKEN) return false;
    const candidate = Buffer.from(request.headers.authorization?.replace(/^Bearer\s+/i, '') ?? '');
    const expected = Buffer.from(LOG_TOKEN);
    return expected.length === candidate.length && timingSafeEqual(expected, candidate);
}
function busy(response: ServerResponse): void {
    response.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '1' });
    response.end('{"error":"log receiver busy"}');
}

const server = createServer(async (request, response) => {
    setCors(response);
    if (request.method === 'OPTIONS') { response.writeHead(204); response.end(); return; }
    if (request.method !== 'POST' || request.url !== '/logs') { response.writeHead(404, { 'Content-Type': 'application/json' }); response.end('{"error":"not found"}'); return; }
    if (!isAuthorized(request)) { response.writeHead(401, { 'Content-Type': 'application/json' }); response.end('{"error":"unauthorized"}'); return; }
    if (logSink.writableNeedDrain) { busy(response); return; }
    try {
        const { timestamp, level, message, source, platform } = JSON.parse(await readBody(request));
        const line = `[${formatTime(timestamp || new Date().toISOString())}] [${(level || 'info').toUpperCase().padEnd(5)}] [${source || 'app'}/${platform || '?'}] ${message}\n`;
        if (!logSink.write(line)) { busy(response); return; }
        process.stdout.write(line);
        response.writeHead(200, { 'Content-Type': 'application/json' }); response.end('{"ok":true}');
    } catch { response.writeHead(400, { 'Content-Type': 'application/json' }); response.end('{"error":"bad request"}'); }
});
server.listen(PORT, HOST, () => {
    console.log(`📱 App log receiver listening on http://${HOST}:${PORT}`);
    console.log(`📝 Writing bounded, rotated logs under ${logsDir}`);
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => { logSink.close(); server.close(); });
