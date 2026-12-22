import { windowsTask } from './task';
import { writeFileSync } from 'node:fs';
import { join } from 'path';
import { logger } from '@/ui/logger';
import { projectPath } from '@/projectPath';
import { configuration } from '@/configuration';
import {
    buildWindowsDaemonLauncherScript,
    getWindowsDaemonLauncherPath,
} from './launcher';

export async function install(): Promise<void> {
    try {
        const nodeExec = process.execPath;
        const entrypoint = join(projectPath(), 'dist', 'index.mjs');
        const launcherPath = getWindowsDaemonLauncherPath(configuration.agentHubHomeDir);
        const current = windowsTask(launcherPath, 'inspect');
        if (current && !current.managed) throw new Error('同名 Windows 任务不属于 AgentHub，已保留原配置');
        writeFileSync(
            launcherPath,
            buildWindowsDaemonLauncherScript(nodeExec, entrypoint),
            { encoding: 'utf8', mode: 0o600 },
        );

        windowsTask(launcherPath, 'install');

        logger.info('AgentHub daemon 已安装为 Windows 计划任务，将在用户登录时自动启动');
    } catch (error) {
        logger.debug('Windows 计划任务安装失败:', error);
        throw error;
    }
}
