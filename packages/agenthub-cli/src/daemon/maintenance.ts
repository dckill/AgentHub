import { accessSync, constants, existsSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { inspectTokenLifetime } from '@/auth/tokenLifecycle';
import { configuration } from '@/configuration';
import { readCredentials, readDaemonState } from '@/persistence';
import { projectPath } from '@/projectPath';
import { windowsTaskProblems } from './windows/task';
import { inspectService, enableLinger } from './serviceMaintenance';
import { planRepair, probeControl, type RepairMode, type ServiceSnapshot } from './maintenancePolicy';
import { assessDaemonOwnership } from './daemonOwnership';
import { readProcessIdentity } from './processIdentity';

function commandAvailable(name: string) {
    return (process.env.PATH || '')
        .split(delimiter)
        .filter(Boolean)
        .some((dir) =>
            (process.platform === 'win32' ? ['.exe', '.cmd', '.bat'] : ['']).some((ext) => {
                const file = join(dir, name + ext);
                try {
                    accessSync(file, constants.X_OK);
                    return statSync(file).isFile();
                } catch {
                    return false;
                }
            }),
        );
}

function canWrite(path: string) {
    try {
        accessSync(path, constants.W_OK);
        return true;
    } catch {
        return false;
    }
}
const optOut = () => join(configuration.agentHubHomeDir, 'daemon.autostart.disabled');
export function setAutostartPreference(enabled: boolean) {
    if (!enabled) {
        if (!existsSync(optOut())) writeFileSync(optOut(), 'disabled\n', { mode: 0o600, flag: 'wx' });
    } else if (existsSync(optOut())) unlinkSync(optOut());
}

async function snapshot() {
    const service = inspectService();
    const task = 'task' in service ? service.task : null;
    const state = await readDaemonState();
    const ownership = state ? assessDaemonOwnership(state, await readProcessIdentity(state.pid)) : 'missing';
    const control = state && ownership === 'confirmed' ? await probeControl(state) : { ok: false, runners: 0 };
    const sameOwner = !!state && ownership === 'confirmed' && service.pid === state.pid;
    const running = service.running || ownership === 'confirmed' || ownership === 'legacy-unknown';
    const isolated =
        resolve(configuration.agentHubHomeDir) !== resolve(homedir(), '.agenthub') ||
        !!process.env.AGENTHUB_CLI_ROOT ||
        !!process.env.AGENTHUB_PROJECT_ROOT ||
        process.env.AGENTHUB_VARIANT === 'dev' ||
        !!process.env.AGENTHUB_SERVER_URL ||
        existsSync(join(projectPath(), 'src', 'index.ts')) ||
        process.getuid?.() === 0;
    const time = state?.heartbeatAt ?? (state ? Date.parse(state.lastHeartbeat || state.startTime) : NaN);
    const heartbeatAge = Number.isFinite(time) ? Math.max(0, Math.round((Date.now() - time) / 1000)) : null;
    const version = state?.startedWithCliVersion;
    const credentials = await readCredentials().catch(() => null);
    const expired = !!credentials?.token && inspectTokenLifetime(credentials.token).status === 'expired';
    // A manager can be activating before the local owner record is written.
    const awaitingOwner = service.running && ownership === 'missing';
    const status: ServiceSnapshot = {
        authenticated: !!credentials?.token && !expired,
        isolated: isolated || !service.available,
        installed: service.installed,
        enabled: service.enabled,
        managed: service.managed,
        optedOut: existsSync(optOut()),
        running,
        healthy: control.ok,
        owner: sameOwner ? 'same' : running ? 'other' : 'none',
        stale:
            heartbeatAge !== null &&
            heartbeatAge > Math.max(180, ((state?.heartbeatIntervalMs ?? 60000) * 3) / 1000),
        outdated: running && !!version && version !== configuration.currentCliVersion,
        windowsTaskRunning: task?.state === 'Running',
        configDrift: service.configDrift,
        pathChanged: service.pathChanged,
        runnerCount: control.ok ? control.runners : undefined,
    };
    return {
        service,
        status,
        details: {
            windowsTask: task ?? undefined,
            expired,
            awaitingOwner,
            platform: process.platform,
            version: configuration.currentCliVersion,
            node: process.version,
            nodePath: process.execPath,
            entry: join(projectPath(), 'dist', 'index.mjs'),
            writable: canWrite(configuration.agentHubHomeDir),
            git: commandAvailable('git'),
            claude: commandAvailable('claude'),
            codex: commandAvailable('codex'),
            daemonVersion: running ? version : null,
            daemonPid: running ? state?.pid : null,
            heartbeatAge,
            runners: control.ok ? control.runners : null,
            linger: service.linger,
            transport: control.ok ? (control.transport ?? state?.transportHealth ?? 'unknown') : 'unknown',
        },
    };
}

export async function runMaintenance(mode: RepairMode, json = false) {
    let current = await snapshot();
    const completed: string[] = [];
    const issues: string[] = [];
    const planned = planRepair(current.status, mode);
    for (const action of planned) {
        try {
            if (action === 'restart' && mode !== 'restart') {
                const latest = await snapshot();
                if (
                    !latest.status.healthy ||
                    latest.status.owner !== 'same' ||
                    latest.details.runners !== 0 ||
                    latest.details.daemonPid !== current.details.daemonPid
                ) {
                    issues.push('会话状态已改变，暂缓重启');
                    break;
                }
            }
            await current.service.apply(action);
            completed.push(action);
        } catch {
            issues.push('服务操作未完成：' + action + '，请检查用户级服务权限和配置');
            break;
        }
    }
    if (
        mode !== 'inspect' &&
        !current.status.isolated &&
        current.status.authenticated &&
        !issues.length &&
        (current.status.managed || completed.includes('install')) &&
        (mode !== 'auto' || !current.status.optedOut)
    ) {
        if (mode !== 'auto' && current.status.optedOut) setAutostartPreference(true);
        if (
            process.platform === 'linux' &&
            current.service.linger === 'no' &&
            (mode !== 'auto' || completed.includes('install'))
        ) {
            try {
                enableLinger();
                completed.push('linger');
            } catch {
                issues.push('需要用户授权开启 linger，执行 loginctl enable-linger 后复查');
            }
        }
    }
    if (completed.length) {
        const wait = completed.some((action) => ['install', 'start', 'restart'].includes(action));
        const deadline = Date.now() + 10000;
        for (let i = 0; i < (wait ? 10 : 1) && (i === 0 || Date.now() < deadline); i++) {
            current = await snapshot();
            if (current.status.healthy) {
                if (!wait || !['pending', 'offline'].includes(current.details.transport)) break;
            } else if (current.status.owner === 'other' && !current.details.awaitingOwner) break;
            if (wait) await new Promise((resolve) => setTimeout(resolve, 500));
        }
    }
    const { status, details, service } = current;
    if (details.windowsTask) issues.push(...windowsTaskProblems(details.windowsTask));
    if (details.windowsTask?.state === 'Disabled') issues.push('Windows 计划任务已禁用，可运行 agenthub doctor --fix 启用');
    if ('taskUnavailable' in service && service.taskUnavailable) issues.push('Windows 计划任务查询失败，已保留原配置，请检查权限');
    if (!details.writable) issues.push('AgentHub 数据目录不可写');
    if (!details.git) issues.push('PATH 中没有 Git');
    if (!details.claude && !details.codex) issues.push('未检测到 Claude Code 或 Codex');
    if (details.expired) issues.push('登录凭据已过期，请执行 agenthub auth login 重新授权');
    else if (!status.authenticated) issues.push('请先执行 agenthub auth login');
    if (status.isolated) issues.push('当前为隔离环境、开发目录、特权账户或系统服务不可用，未修改自启配置');
    if (status.optedOut) issues.push('用户已关闭自启');
    if (!status.installed || !status.enabled) issues.push('未启用用户级自启动');
    if (service.linger === 'no') issues.push('未开启 linger，需登录后启动');
    if (completed.includes('refresh') && !details.windowsTask && status.running && !completed.includes('start') && !completed.includes('restart')) {
        issues.push('服务配置将在下次启动时生效。可在任务完成后执行 agenthub daemon repair --restart');
    }
    if (status.configDrift) issues.push('自启动配置与当前 Node、CLI 路径或恢复策略不一致');
    if (details.awaitingOwner) issues.push('系统服务尚未确认守护进程就绪，请稍后复查');
    else if (!status.healthy) issues.push(status.running ? '进程存在但本地控制接口未通过验证' : '守护进程未运行');
    if (status.stale) issues.push('守护进程心跳超时');
    if (status.outdated) issues.push('运行版本不一致，请等待下一次心跳后复查');
    if (['offline', 'degraded', 'auth-rejected', 'pending'].includes(details.transport))
        issues.push('机器连接或 RPC 注册异常：' + details.transport);
    if (status.owner === 'other' && !details.awaitingOwner && process.platform !== 'win32')
        issues.push('进程归属与用户服务不一致，已避免重复启动');
    if (status.installed && !status.managed) issues.push('检测到自定义服务配置，已保留原文件');
    const report = { ...details, ...status, completed, issues };
    if (json) console.log(JSON.stringify(report));
    else {
        console.log('AgentHub 维护检查 · CLI ' + details.version + ' · Node ' + details.node);
        console.log('Git ' + details.git + ' · Claude Code ' + details.claude + ' · Codex ' + details.codex);
        console.log(
            '自启 ' +
                status.enabled +
                ' · linger ' +
                (details.linger ?? '—') +
                ' · 控制接口 ' +
                status.healthy +
                ' · 连接 ' +
                details.transport +
                ' · 心跳 ' +
                (details.heartbeatAge === null ? '未知' : details.heartbeatAge + ' 秒前'),
        );
        if (completed.length) console.log('已执行：' + completed.join(', '));
        for (const issue of issues) console.log('⚠ ' + issue);
        if (issues.length && mode === 'inspect') console.log('安全修复：agenthub doctor --fix');
        if (status.running && !status.healthy && status.owner === 'same')
            console.log('确认重启：agenthub daemon repair --restart');
    }
    return report;
}
