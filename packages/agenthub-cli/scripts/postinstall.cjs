// Global installs only. A project dependency must never manage the user's service.
const { spawnSync } = require('node:child_process');
const { join, resolve, win32, posix } = require('node:path');
const { unpackTools, getToolsDir } = require('./unpack-tools.cjs');

function eligible(env, root, platform, uid, realpath = require('node:fs').realpathSync.native) {
    if (
        uid === 0 ||
        env.CI ||
        env.AGENTHUB_SKIP_MAINTENANCE === '1' ||
        env.AGENTHUB_HOME_DIR ||
        env.AGENTHUB_CLI_ROOT ||
        env.AGENTHUB_PROJECT_ROOT ||
        env.AGENTHUB_VARIANT === 'dev' ||
        env.AGENTHUB_SERVER_URL
    )
        return false;
    if (env.npm_config_global !== 'true' && env.npm_config_location !== 'global') return false;
    if (!['install', 'update', 'i'].includes(env.npm_command)) return false;
    const prefix = env.npm_config_prefix || env.npm_config_global_prefix;
    if (!prefix) return false;
    const path = platform === 'win32' ? win32 : posix;
    const expected = path.join(prefix, platform === 'win32' ? '' : 'lib', 'node_modules', '@artsum', 'agenthub');
    if (path.relative(root, expected) === '') return true;
    if (platform !== 'win32') return false;
    // nvm-windows exposes the active version through a directory junction.
    try {
        return path.relative(realpath(root), realpath(expected)) === '';
    } catch {
        return false;
    }
}

async function main() {
    await unpackTools({ toolsDir: getToolsDir() });
    const root = resolve(__dirname, '..');
    if (!eligible(process.env, root, process.platform, process.getuid?.())) return;
    const entry = join(root, 'dist', 'index.mjs');
    const version = require('../package.json').version;
    const probe = spawnSync(process.execPath, [entry, '--version'], {
        encoding: 'utf8',
        timeout: 15000,
        windowsHide: true,
    });
    if (probe.status !== 0 || !probe.stdout.trim().endsWith('version: ' + version)) {
        throw new Error('AgentHub CLI startup check failed. Reinstall the last working version.');
    }
    const result = spawnSync(process.execPath, [entry, 'doctor', '--fix', '--postinstall'], {
        timeout: 30000,
        windowsHide: true,
        stdio: 'inherit',
    });
    if (result.status !== 0) console.warn('AgentHub: run agenthub doctor to review remaining issues.');
}

module.exports = { eligible };
if (require.main === module)
    main().catch((error) => {
        console.error(error.message);
        process.exitCode = 1;
    });
