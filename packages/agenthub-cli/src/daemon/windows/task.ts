import { execFileSync } from 'node:child_process';
import { buildWindowsDaemonTaskAction } from './launcher';

export interface WindowsTask {
    state: string;
    enabled: boolean;
    managed: boolean;
    disallowBattery: boolean;
    stopOnBattery: boolean;
    limit: string;
    catchUp: boolean;
    retries: number;
    interval: string;
    lastResult: number;
}

export function windowsTaskDrift(task: WindowsTask) {
    return task.disallowBattery || task.stopOnBattery || task.limit !== 'PT0S' ||
        !task.catchUp || task.retries < 3 || !['PT1M', 'PT60S'].includes(task.interval);
}

export function windowsTaskProblems(task: WindowsTask) {
    const issues: string[] = [];
    if (task.state === 'Queued') issues.push('Windows 计划任务排队中 (Queued)，请检查任务启动条件');
    if (task.disallowBattery || task.stopOnBattery) issues.push('计划任务有电池供电限制');
    if (task.limit !== 'PT0S') issues.push('计划任务运行时限：' + task.limit);
    if (task.state === 'Ready' && task.lastResult && task.lastResult !== 0x41303)
        issues.push('计划任务上次返回 0x' + (task.lastResult >>> 0).toString(16));
    return issues;
}

// Pass paths as data, not interpolated PowerShell. Only manage the exact root task and launcher.
const script = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$name = 'AgentHubDaemon'
$mode = $env:AH_TASK_MODE
$arguments = $env:AH_TASK_ARGS
function Read-AgentHubTask {
    try { Get-ScheduledTask -TaskName $name -TaskPath '\' -ErrorAction Stop }
    catch {
        if ($_.CategoryInfo.Category -ne 'ObjectNotFound') { throw }
    }
}
function Test-AgentHubAction($t) {
    return ($t.Actions.Count -eq 1 -and $t.Actions[0].Execute -eq 'powershell.exe' -and
        ([string]$t.Actions[0].Arguments).Trim() -eq $arguments)
}
$t = Read-AgentHubTask
if (!$t -and $mode -ne 'install') { 'null'; exit 0 }
if ($mode -ne 'inspect' -and $t -and !(Test-AgentHubAction $t)) { throw 'Unexpected task action' }
if ($mode -eq 'install' -or $mode -eq 'refresh') {
    if ($t) { $s = $t.Settings } else { $s = New-ScheduledTaskSettingsSet }
    $s.DisallowStartIfOnBatteries = $false
    $s.StopIfGoingOnBatteries = $false
    $s.ExecutionTimeLimit = 'PT0S'
    $s.StartWhenAvailable = $true
    $s.RestartInterval = 'PT1M'
    $s.RestartCount = 3
    if ($t) {
        Set-ScheduledTask -TaskName $name -TaskPath '\' -Settings $s | Out-Null
    } else {
        $user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
        $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $arguments
        $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
        $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
        Register-ScheduledTask -TaskName $name -TaskPath '\' -Action $action -Trigger $trigger -Settings $s -Principal $principal | Out-Null
    }
    $t = Read-AgentHubTask
}
if ($mode -eq 'enable' -or ($mode -eq 'install' -and !$t.Settings.Enabled)) {
    Enable-ScheduledTask -InputObject $t | Out-Null
    $t = Read-AgentHubTask
}
if ($mode -eq 'start') {
    if ($t.State -eq 'Queued') {
        Stop-ScheduledTask -InputObject $t
        for ($i = 0; $i -lt 10; $i++) {
            $t = Read-AgentHubTask
            if ($t.State -ne 'Queued') { break }
            Start-Sleep -Milliseconds 200
        }
    }
    if ($t.State -eq 'Ready' -and (Test-AgentHubAction $t)) { Start-ScheduledTask -InputObject $t }
    $t = Read-AgentHubTask
}
$s = $t.Settings
$info = Get-ScheduledTaskInfo -InputObject $t
@{
    state = [string]$t.State
    managed = (Test-AgentHubAction $t)
    enabled = $s.Enabled
    disallowBattery = $s.DisallowStartIfOnBatteries
    stopOnBattery = $s.StopIfGoingOnBatteries
    limit = $s.ExecutionTimeLimit
    catchUp = $s.StartWhenAvailable
    retries = $s.RestartCount
    interval = $s.RestartInterval
    lastResult = $info.LastTaskResult
} | ConvertTo-Json -Compress
`;

export function windowsTask(launcher: string, mode: 'inspect' | 'install' | 'refresh' | 'enable' | 'start') {
    const args = buildWindowsDaemonTaskAction(launcher).slice('powershell.exe '.length);
    let task: WindowsTask | null;
    try {
        const output = execFileSync('powershell.exe', [
            '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64'),
        ], {
            windowsHide: true, timeout: 12000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
            env: { ...process.env, AH_TASK_MODE: mode, AH_TASK_ARGS: args },
        });
        task = JSON.parse(output.trim());
    } catch {
        throw new Error('Windows 计划任务操作失败 (' + mode + ')，请检查当前用户任务权限和 ScheduledTasks 模块');
    }
    if (mode !== 'inspect' && (!task?.managed ||
        (['install', 'refresh'].includes(mode) && windowsTaskDrift(task)))) {
        throw new Error('Windows 计划任务配置未生效或任务归属不匹配');
    }
    return task;
}
