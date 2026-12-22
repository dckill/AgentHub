#!/usr/bin/env node

/**
 * CLI entry point for the AgentHub command
 * 
 * Simple argument parsing without any CLI framework dependencies
 */


import chalk from 'chalk'
import { runClaude, StartOptions } from '@/claude/runClaude'
import { logger } from './ui/logger'
import { readCredentials, readSettings } from './persistence'
import { authAndSetupMachineIfNeeded } from './ui/auth'
import packageJson from '../package.json'
import { z } from 'zod'
import { startDaemon } from './daemon/run'
import { checkIfDaemonRunningAndCleanupStaleState, isDaemonRunningCurrentlyInstalledAgentHubVersion, stopDaemon } from './daemon/controlClient'
import { getLatestDaemonLog } from './ui/logger'
import { killRunawayAgentHubProcesses } from './daemon/doctor'
import { install } from './daemon/install'
import { uninstall } from './daemon/uninstall'
import { ApiClient } from './api/api'
import { runDoctorCommand, runDoctorDaemon } from './ui/doctor'
import { listDaemonSessions, stopDaemonSessionDetailed } from './daemon/controlClient'
import { handleAuthCommand, resolveAuthArgs } from './commands/auth'
import { handleSandboxCommand } from './commands/sandbox'
import { isSystemdDaemonInstalled, startSystemdDaemon } from './daemon/systemdSupervisor'
import { spawnAgentHubCLI } from './utils/spawnAgentHubCLI'
import { claudeCliPath } from './claude/claudeLocal'
import { execFileSync } from 'node:child_process'
import { extractNoSandboxFlag } from './utils/sandboxFlags'
import { handleResumeCommand } from '@/resume/handleResumeCommand'
import { ensureDaemonRunning } from './daemon/ensureDaemonRunning'
import { handleCodexCommand } from './commands/codexCommand'
import { ensureBundledTools } from './tools/ensureBundledTools'
import { runMaintenance, setAutostartPreference } from './daemon/maintenance'
import { handleUpdateCommand } from './commands/update'


(async () => {
  try {
    await ensureBundledTools()
  } catch (error) {
    console.error(`AgentHub could not prepare its bundled tools: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }

  const args = process.argv.slice(2)

  // If --version is passed - do not log, its likely daemon inquiring about our version
  if (!args.includes('--version')) {
    logger.debug('Starting AgentHub CLI with args: ', process.argv)
  }

  // Check if first argument is a subcommand
  const subcommand = args[0]
  
  const authArgs = resolveAuthArgs(args)

  if (subcommand === 'doctor' || (subcommand === 'daemon' && args[1] === 'repair')) {
    const repair = subcommand === 'daemon' || args.includes('--fix')
    if (args.includes('--help') || args.includes('-h')) {
      console.log('agenthub doctor [--json] [--fix] | agenthub daemon repair [--restart] [--json] | agenthub doctor clean')
      return
    }
    if (repair || args.includes('--json')) {
      const mode = args.includes('--postinstall') ? 'auto' : !repair ? 'inspect' : args.includes('--restart') ? 'restart' : 'fix'
      const report = await runMaintenance(mode, args.includes('--json'))
      if (mode !== 'auto' && report.issues.length) process.exitCode = 1
      return
    }
    // Check for clean subcommand
    if (args[1] === 'clean') {
      const result = await killRunawayAgentHubProcesses()
      console.log(`Cleaned up ${result.killed} runaway processes`)
      if (result.errors.length > 0) {
        console.log('Errors:', result.errors)
      }
      process.exit(0)
    }
    await runDoctorCommand();
    await runMaintenance('inspect')
    return;
  } else if (authArgs !== null) {
    // Handle auth subcommands
    try {
      await handleAuthCommand(authArgs);
    } catch (error) {
      console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
      if (process.env.DEBUG) {
        console.error(error)
      }
      process.exit(1)
    }
    return;
  } else if (subcommand === 'connect') {
    console.error(chalk.yellow('agenthub connect 已下线；请使用 agenthub auth login 完成受支持的 Claude Code/Codex 认证。'))
    process.exit(1)
    return;
  } else if (subcommand === 'sandbox') {
    try {
      await handleSandboxCommand(args.slice(1));
    } catch (error) {
      console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
      if (process.env.DEBUG) {
        console.error(error)
      }
      process.exit(1)
    }
    return;
  } else if (subcommand === 'bye') {
    console.log('Bye!');
    process.exit(0);
  } else if (subcommand === 'resume') {
    try {
      await handleResumeCommand(args.slice(1));
    } catch (error) {
      console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
      if (process.env.DEBUG) {
        console.error(error)
      }
      process.exit(1)
    }
    return;
  } else if (subcommand === 'codex') {
    // Handle codex command
    try {
      await handleCodexCommand(args.slice(1));
      // Do not force exit here; allow instrumentation to show lingering handles
    } catch (error) {
      console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
      if (process.env.DEBUG) {
        console.error(error)
      }
      process.exit(1)
    }
    return;
  } else if (subcommand === 'logout') {
    // Keep for backward compatibility - redirect to auth logout
    console.log(chalk.yellow('Note: "agenthub logout" is deprecated. Use "agenthub auth logout" instead.\n'));
    try {
      await handleAuthCommand(['logout']);
    } catch (error) {
      console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
      if (process.env.DEBUG) {
        console.error(error)
      }
      process.exit(1)
    }
    return;
  } else if (subcommand === 'notify') {
    // Handle notification command
    try {
      await handleNotifyCommand(args.slice(1));
    } catch (error) {
      console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
      if (process.env.DEBUG) {
        console.error(error)
      }
      process.exit(1)
    }
    return;
  } else if (subcommand === 'daemon') {
    // Show daemon management help
    const daemonSubcommand = args[1]

    if (daemonSubcommand === 'list') {
      try {
        const sessions = await listDaemonSessions()

        if (sessions.length === 0) {
          console.log('No active sessions this AgentHub daemon is aware of (they might have been started by a previous daemon version)')
        } else {
          console.log('Active sessions:')
          console.log(JSON.stringify(sessions, null, 2))
        }
      } catch (error) {
        console.log('No daemon running')
      }
      return

    } else if (daemonSubcommand === 'stop-session') {
      const sessionId = args[2]
      if (!sessionId) {
        console.error('Session ID required')
        process.exit(1)
      }

      try {
        const result = await stopDaemonSessionDetailed(sessionId)
        console.log(result.success ? `Session stop requested (${result.state})` : `Failed to stop session (${result.state})`)
      } catch (error) {
        console.log('No daemon running')
      }
      return

    } else if (daemonSubcommand === 'start') {
      if (isSystemdDaemonInstalled()) {
        startSystemdDaemon();
      } else {
        const child = spawnAgentHubCLI(['daemon', 'start-sync'], {
          detached: true,
          stdio: 'ignore',
          env: process.env
        });
        child.unref();
      }

      // Wait for daemon to write state file (up to 5 seconds)
      let started = false;
      for (let i = 0; i < 50; i++) {
        if (await checkIfDaemonRunningAndCleanupStaleState()) {
          started = true;
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 100));
      }

      if (started) {
        console.log('Daemon started successfully');
      } else {
        console.error('Failed to start daemon');
        process.exit(1);
      }
      process.exit(0);
    } else if (daemonSubcommand === 'start-sync') {
      await startDaemon()
      process.exit(0)
    } else if (daemonSubcommand === 'stop') {
      await stopDaemon()
      process.exit(0)
    } else if (daemonSubcommand === 'status') {
      await runDoctorDaemon()
      process.exit(0)
    } else if (daemonSubcommand === 'logs') {
      // Simply print the path to the latest daemon log file
      const latest = await getLatestDaemonLog()
      if (!latest) {
        console.log('No daemon logs found')
      } else {
        console.log(latest.path)
      }
      process.exit(0)
    } else if (daemonSubcommand === 'install') {
      try {
        await install()
        setAutostartPreference(true)
      } catch (error) {
        console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
        process.exit(1)
      }
    } else if (daemonSubcommand === 'uninstall') {
      try {
        await uninstall()
        setAutostartPreference(false)
      } catch (error) {
        console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
        process.exit(1)
      }
    } else {
      console.log(`
${chalk.bold('agenthub daemon')} - Daemon management

${chalk.bold('Usage:')}
  agenthub daemon start           Start the daemon (detached)
  agenthub daemon stop            Stop the daemon (sessions stay alive)
  agenthub daemon status          Show daemon status
  agenthub daemon list            List active sessions

${chalk.bold('Compatibility aliases:')}
  agenthub daemon start              Start the daemon (detached)
  agenthub daemon stop               Stop the daemon (sessions stay alive)
  agenthub daemon status             Show daemon status
  agenthub daemon list               List active sessions
  agenthub daemon repair             Check and repair user service configuration
  agenthub daemon install            Install auto-start at login (no sudo needed)
  agenthub daemon uninstall          Remove auto-start

  If you want to kill all AgentHub related processes run
  ${chalk.cyan('agenthub doctor clean')}

${chalk.bold('Note:')} The daemon runs in the background and manages AgentHub sessions.
`)
    }
    return;
  } else if (subcommand === 'update') {
    try {
      await handleUpdateCommand(args.slice(1))
    } catch (error) {
      console.error(chalk.red('CLI update failed:'), error instanceof Error ? error.message : 'Unknown error')
      process.exitCode = 1
    }
    return;
  } else {

    // If the first argument is claude, remove it
    if (args.length > 0 && args[0] === 'claude') {
      args.shift()
    }

    // Parse command line arguments for main command
    const options: StartOptions = {}
    let showHelp = false
    let showVersion = false
    let chromeOverride: boolean | undefined = undefined  // Track explicit --chrome or --no-chrome
    const unknownArgs: string[] = [] // Collect unknown args to pass through to claude
    const parsedSandboxFlag = extractNoSandboxFlag(args)
    options.noSandbox = parsedSandboxFlag.noSandbox
    args.length = 0
    args.push(...parsedSandboxFlag.args)

    for (let i = 0; i < args.length; i++) {
      const arg = args[i]

      if (arg === '-h' || arg === '--help') {
        showHelp = true
        // Also pass through to claude
        unknownArgs.push(arg)
      } else if (arg === '-v' || arg === '--version') {
        showVersion = true
        // Also pass through to claude (will show after our version)
        unknownArgs.push(arg)
      } else if (arg === '--agenthub-starting-mode') {
        options.startingMode = z.enum(['local', 'remote']).parse(args[++i])
      } else if (arg === '--yolo') {
        // Shortcut for --dangerously-skip-permissions
        unknownArgs.push('--dangerously-skip-permissions')
      } else if (arg === '--model') {
        options.model = args[++i]
      } else if (arg === '--started-by') {
        options.startedBy = args[++i] as 'daemon' | 'terminal'
      } else if (arg === '--js-runtime') {
        const runtime = args[++i]
        if (runtime !== 'node' && runtime !== 'bun') {
          console.error(chalk.red(`Invalid --js-runtime value: ${runtime}. Must be 'node' or 'bun'`))
          process.exit(1)
        }
        options.jsRuntime = runtime
      } else if (arg === '--claude-env') {
        // Parse KEY=VALUE environment variable to pass to Claude
        const envArg = args[++i]
        if (envArg && envArg.includes('=')) {
          const eqIndex = envArg.indexOf('=')
          const key = envArg.substring(0, eqIndex)
          const value = envArg.substring(eqIndex + 1)
          options.claudeEnvVars = options.claudeEnvVars || {}
          options.claudeEnvVars[key] = value
        } else {
          console.error(chalk.red(`Invalid --claude-env format: ${envArg}. Expected KEY=VALUE`))
          process.exit(1)
        }
      } else if (arg === '--chrome') {
        chromeOverride = true
        // We'll add --chrome to claudeArgs after resolving settings default
      } else if (arg === '--no-chrome') {
        chromeOverride = false
        // AgentHub-specific flag to disable chrome even if default is on
      } else if (arg === '--settings') {
        // Intercept --settings flag - AgentHub uses this internally for session hooks
        const settingsValue = args[++i] // consume the value
        console.warn(chalk.yellow(`Warning: --settings is used internally by AgentHub for session tracking.`))
        console.warn(chalk.yellow(`   Your settings file "${settingsValue}" will be ignored.`))
        console.warn(chalk.yellow(`   To configure Claude, edit ~/.claude/settings.json instead.`))
        // Don't pass through to claudeArgs
      } else {
        // Pass unknown arguments through to claude
        unknownArgs.push(arg)
        // Check if this arg expects a value (simplified check for common patterns)
        if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
          unknownArgs.push(args[++i])
        }
      }
    }

    // Add unknown args to claudeArgs
    if (unknownArgs.length > 0) {
      options.claudeArgs = [...(options.claudeArgs || []), ...unknownArgs]
    }

    // Resolve Chrome mode: explicit flag > settings > false
    const settings = await readSettings()
    const chromeEnabled = chromeOverride ?? settings.chromeMode ?? false
    if (chromeEnabled) {
      options.claudeArgs = [...(options.claudeArgs || []), '--chrome']
    }

    // Show help
    if (showHelp) {
      console.log(`
${chalk.bold('AgentHub - Claude Code and Codex workspace')}

${chalk.bold('Usage:')}
  agenthub [options]     Start Claude with AgentHub control
  agenthub auth          Manage authentication
  agenthub login         Sign in and connect this machine (alias for auth login)
  agenthub resume        Resume a previous AgentHub session by AgentHub session ID
  agenthub codex         Start Codex mode
  agenthub sandbox       Configure and manage OS-level sandboxing
  agenthub notify        Send push notification
  agenthub daemon        Manage background service that allows
                            launching sessions away from your computer
  agenthub doctor        System diagnostics & troubleshooting

${chalk.bold('Compatibility alias:')}
  agenthub [options]         Start Claude with mobile control
  agenthub auth              Manage authentication
  agenthub resume            Resume a previous AgentHub session by AgentHub session ID
  agenthub codex             Start Codex mode
  agenthub sandbox           Configure and manage OS-level sandboxing
  agenthub notify            Send push notification
  agenthub daemon            Manage background service that allows
                            to spawn new sessions away from your computer
  agenthub doctor            System diagnostics & troubleshooting

${chalk.bold('Examples:')}
  agenthub                 Start session
  agenthub resume cmmij8   Resume a previous session by AgentHub session ID
  agenthub --yolo          Start with bypassing permissions
                            AgentHub shorthand for --dangerously-skip-permissions
  agenthub --chrome        Enable Chrome browser access for this session
  agenthub --no-chrome     Disable Chrome even if default is on
  agenthub --no-sandbox    Disable AgentHub sandbox for this session
  agenthub --js-runtime bun
                            Use bun instead of node to spawn Claude Code
  agenthub --claude-env ANTHROPIC_BASE_URL=http://127.0.0.1:3456
                           Use a custom API endpoint (e.g., claude-code-router)
  agenthub auth login      Sign in or renew credentials
  agenthub doctor          Run diagnostics
  agenthub doctor --fix    Repair safe local service issues
  agenthub update          Update CLI and verify startup

${chalk.bold('AgentHub supports ALL Claude options!')}
  Use any claude flag with agenthub as you would with claude. Our favorite:

  agenthub --resume

${chalk.gray('─'.repeat(60))}
${chalk.bold.cyan('Claude Code Options (from `claude --help`):')}
`)
      
      // Run claude --help and display its output
      // Use execFileSync directly with claude CLI for runtime-agnostic compatibility
      try {
        const claudeHelp = execFileSync(claudeCliPath, ['--help'], { encoding: 'utf8', windowsHide: true })
        console.log(claudeHelp)
      } catch (e) {
        console.log(chalk.yellow('Could not retrieve claude help. Make sure claude is installed.'))
      }
      
      process.exit(0)
    }

    // Show version
    if (showVersion) {
      console.log(`agenthub version: ${packageJson.version}`)
      process.exit(0)
    }

    try {
      const { credentials } = await authAndSetupMachineIfNeeded();
      if (options.startedBy !== 'daemon') {
        await ensureDaemonRunning()
      }
      await runClaude(credentials, options);
    } catch (error) {
      console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
      if (process.env.DEBUG) {
        console.error(error)
      }
      process.exit(1)
    }
  }
})();


/**
 * Handle notification command
 */
async function handleNotifyCommand(args: string[]): Promise<void> {
  let message = ''
  let title = ''
  let showHelp = false

  // Parse arguments
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]

    if (arg === '-p' && i + 1 < args.length) {
      message = args[++i]
    } else if (arg === '-t' && i + 1 < args.length) {
      title = args[++i]
    } else if (arg === '-h' || arg === '--help') {
      showHelp = true
    } else {
      console.error(chalk.red(`Unknown argument for notify command: ${arg}`))
      process.exit(1)
    }
  }

  if (showHelp) {
    console.log(`
${chalk.bold('agenthub notify')} - Send notification

${chalk.bold('Usage:')}
  agenthub notify -p <message> [-t <title>]    Send notification with custom message and optional title
  agenthub notify -h, --help                   Show this help

${chalk.bold('Options:')}
  -p <message>    Notification message (required)
  -t <title>      Notification title (optional, defaults to "AgentHub")

${chalk.bold('Examples:')}
  agenthub notify -p "Deployment complete!"
  agenthub notify -p "System update complete" -t "Server Status"
  agenthub notify -t "Alert" -p "Database connection restored"
`)
    return
  }

  if (!message) {
    console.error(chalk.red('Error: Message is required. Use -p "your message" to specify the notification text.'))
    console.log(chalk.gray('Run "agenthub notify --help" for usage information.'))
    process.exit(1)
  }

  // Load credentials
  let credentials = await readCredentials()
  if (!credentials) {
    console.error(chalk.red('Error: Not authenticated. Please run "agenthub auth login" first.'))
    process.exit(1)
  }

  console.log(chalk.blue('📱 Sending push notification...'))

  try {
    // Create API client and send push notification
    const api = await ApiClient.create(credentials);

    // Use custom title or default to "AgentHub"
    const notificationTitle = title || 'AgentHub'

    // Send the push notification
    const delivered = await api.push().sendToAllDevices(
        notificationTitle,
        message,
        {
            source: 'cli',
            timestamp: Date.now()
        }
    )

    if (!delivered) {
        throw new Error('No push notification was delivered')
    }

    console.log(chalk.green('✓ Push notification sent successfully!'))
    console.log(chalk.gray(`  Title: ${notificationTitle}`))
    console.log(chalk.gray(`  Message: ${message}`))
    console.log(chalk.gray('  Check your mobile device for the notification.'))

  } catch (error) {
    console.error(chalk.red('✗ Failed to send push notification'))
    throw error
  }
}
