# Changelog

## Version 35 - 2026-12-22

This update addresses security issues in app dependencies.

- Updated networking and message validation libraries
- Updated the offline diagram renderer

## Version 34 - 2026-12-21

Keep your session list tidy and continue from saved messages.

- Check inactive, empty archives after 24 hours and keep sessions with thread IDs or local drafts
- When a thread ID is missing, review recent messages in a new draft before sending

## Version 33 - 2026-12-21

Desktop session previews now render Markdown.

- Read headings, tables, lists, bold text and code blocks in Codex and Claude Code history
- See the Codex session name in the preview header

## Version 32 - 2026-12-20

See changed files sooner and review your settings before taking over a desktop session.

- Load Git patches and source on demand, with compression for file lists and text previews
- Choose permissions, model and reasoning effort before takeover and keep them after sending
- Group Codex and Claude Code runtime details and fix duplicate Claude Code messages
- Keep bottom inputs above the keyboard and preserve your place when returning to lists

## Version 31 - 2026-12-20

Return from a file preview and keep browsing where you left off.

- Keep your scroll position, search text and expanded folders in session and device file lists
- Use the same compact Markdown controls in the file browser and Git viewer, with file size next to the name
- Find the New Session button on the dashboard by its new chat bubble icon

## Version 30 - 2026-12-20

Chat menus are easier to read, and the dashboard’s New Session button matches the active navigation tab.

- Replace the dark gradient in the @ and slash menus with solid backgrounds and inset dividers
- Highlight selected settings with borders, bold text and amber indicators while keeping inline selection
- Add an amber gradient and layered highlights to New Session on phones and tablets

## Version 29 - 2026-12-20

Resume sessions, browse project files and preview your photos from the message you sent.

- Enjoy consistent header and footer textures across all three tabs and choose from 428 folder symbols
- Use single-row session options and transfer filters, more compact Git controls and updated list spacing
- Resume supported sessions on the original device and see desktop titles drawn from recent prompts
- Browse project files on an online device without resuming the session
- Spot your messages more easily and tap image references inside the bubble to preview them

## Version 28 - 2026-12-20

Pick session options directly and check for CLI updates separately from installing them.

- Choose the agent, model, reasoning effort or permission mode from a list, including shortcuts in collapsed settings
- Switch between full-width groups in a light or dark session settings panel without a dark strip at the bottom
- Review the current and target CLI versions together and confirm before upgrading
- Clear stale update notices when checks fail or the daemon restarts

## Version 27 - 2026-12-20

AgentHub conversations stay under their original project when a session ends or a device goes offline.

- A clock marks inactive sessions. Conversations you archive remain available from the project menu
- Fixed blank conversations when reopening older messages after the local cache was cleared
- Prevented stale updates from hiding resumed sessions and restored history when returning to a conversation

## Version 26 - 2026-12-20

Preview desktop conversations on supported devices and take over when you send your first message.

- Read recent Codex and Claude Code messages without starting an agent
- Resume the original session when possible and avoid duplicate takeovers after a disconnect
- Refresh the preview before sending if the desktop history has changed. Older daemons retain the original takeover action

## Version 25 - 2026-12-20

Project headings stand out and AgentHub sessions appear directly underneath.

- Tap the computer icon and count to browse desktop sessions, then select a session to take over
- Projects with active sessions come first and desktop activity no longer reshuffles them
- Fixed duplicate counts, hidden sessions reappearing and blank screens after unsuccessful takeovers

## Version 24 - 2026-12-15

Each project now shares a card with its sessions. A tinted section separates desktop sessions from regular ones.

- Browse wider cards with less space below search and subtle textures in the light and dark navigation bars
- Tap a project folder to choose its color and symbol. The symbol color adjusts automatically, and renaming a project preserves its icon
- Collapse devices while searching or filtering for replies. Clearing the filter restores the previous layout

## Version 23 - 2026-12-14

Check what your agent is doing and choose which messages to keep when you fork a session.

- See the current model, queued messages and pending approvals, with separate indicators for accepted requests and completed tasks
- Fork from a prompt alone or include the response and tool history from that turn
- Keep sessions in sync when switching devices or reconnecting over a weak network

## Version 22 - 2026-12-14

On Android, a brief message now confirms a device rename without requiring another tap.

- Open a single rename prompt even after repeated taps to prevent duplicate submissions
- Combine identical notices and wait until you finish typing before showing the next dialog
- Reduce flicker when the keyboard closes and finish pending requests when you cancel with Back

## Version 21 - 2026-12-14

Codex previews stay in the takeover list until the session is claimed.

- Check the device connection before starting a session and flag unconfirmed requests
- Retry uploads during attachment inventory checks and resend failed images separately
- Refresh the available CLI version before confirming an upgrade

## Version 20 - 2026-12-12

View images in chat and expand one progress card to inspect tool calls.

- Open attachments, project images and image links in full screen and retry failed previews
- Keep replies and task lists visible and improve branch selection and numbered list alignment
- Search and pin sessions, filter pending replies and trace branches and side chats
- Preserve drafts when switching sessions and inspect, retry or discard queued messages
- Prevent stale previews when changing machines or files and improve reconnect handling

## Version 19 - 2026-07-18

AgentHub completes a full-stack security and reliability hardening pass and aligns the active product scope around Claude Code and Codex, making the self-hosted remote workspace safer and more dependable for long-running work.

- Keep the Web root secret in memory only; refreshing or closing the page now requires signing in again instead of persisting the root secret in browser storage
- Harden server pairing, token lifetime and revocation, replay protection, request limits, concurrency backpressure, tenant boundaries, and sensitive-log redaction
- Improve daemon, runner, and systemd recovery so active turns, thinking state, and archives finish correctly during updates, stops, and abnormal exits
- Optimize long sessions, file previews, cancellable prefetching, bounded caches, and lazy-loaded resources to reduce memory and startup cost on large projects
- Add local sharing for explicitly selected content and revocable, time-limited, scope-limited end-to-end encrypted external shares
- Improve accessibility and interaction consistency across buttons, tabs, selection rows, focus states, touch targets, page states, and localized copy
- Limit the active runtime to Claude Code and Codex; legacy Provider messages remain read-only and no longer expose creation, authentication, or configuration entry points
- Align the release with CLI 1.0.4, the Android production arm64 package, and the server key-migration guidance

## Version 18 - 2026-07-07

AgentHub enters a new visual identity phase while completing official session synchronization, creating a more consistent experience across mobile, Web, and desktop.

- Refresh the AgentHub visual identity with richer glass, ceramic, highlight, and soft-texture treatments in both dark and light themes
- Unify the chat composer, tool-call cards, settings, file details, and code panels under the new visual language
- Add official Claude and Codex session synchronization and recovery so the App can take over and continue official threads more reliably
- Replace pull-to-sync on the session screen with a top-right manual sync action to avoid accidental refreshes while scrolling desktop session children
- Refine the mobile 1.0 experience across navigation, session titles, chat layout, settings, and common actions
- Refresh the AgentHub 1.0 documentation, brand boundaries, and project status for clearer release and collaboration workflows
- Fix stability issues found during the 1.0 audit and ensure the AgentHub CLI executable keeps the correct permissions

## Version 17 - 2026-07-04

The Android production package, daemon update workflow, and Web verification path now form a complete loop, substantially improving pre-release engineering reliability.

- Standardize Android production builds under the artifacts directory and automatically refresh the latest APK
- Improve Android splash, preview, and production build scripts to reduce manual delivery errors
- Harden daemon updates so systemd-managed processes are not terminated incorrectly and sessions do not remain stuck in a thinking state
- Ensure agent runners finish an active turn on SIGTERM, archive, and abnormal exit
- Establish an authenticated Web verification flow that avoids repeated QR scanning and reliably reuses a signed-in development environment
- Improve continuous branch rendering in Git Graph for more coherent lines in complex histories
- Fix weak hierarchy, harsh edges, and insufficient contrast across multiple light-theme surfaces

## Version 16 - 2026-06-28

File transfer, remote file workflows, and session synchronization receive focused improvements, making real project work on mobile more reliable.

- Add device file-transfer management for viewing and managing remote transfer tasks
- Improve remote downloads, retries, status feedback, and opening files on mobile
- Strengthen recovery after transfer failures so unstable networks are easier to resume from
- Fix Markdown code-block previews, empty code blocks, and file-preview edge cases
- Synchronize session thinking state to reduce disagreement between the App and the running Agent
- Fix the context-usage ring and usage queries so statistics reflect update times accurately
- Improve daemon restart and session convergence to reduce state drift after restarts

## Version 15 - 2026-06-27

Android interaction, theming, and client Agent support receive a full cleanup in preparation for release.

- Streamline Android session entry, recovery, and management flows
- Make output handling more consistent across Claude, Codex, and other client Agents
- Improve Android dark and light themes, the composer, tools, and common status displays
- Add App interaction previews and refine Codex output handling for better coverage of real chat scenarios
- Rework the Android preview-package pipeline for clearer artifacts and configuration
- Stop tracking APK and other build outputs to reduce repository size and commit noise
- Improve public deployment and stabilization verification for cross-device testing

## Version 14 - 2026-05-08

Settings, device management, synchronization protocols, and scaling gain foundational capabilities that make the App better suited to everyday long-running use.

- Add independent scaling for the session list, chat screen, and file preview to fit different displays and reading preferences
- Improve device grouping, group state, and navigation to machine details
- Introduce the v4 synchronization protocol foundation and harden server protocols and sensitive endpoints
- Expand v4 synchronization route coverage, recent features, and edge-case tests
- Fix client routing and authentication state for more reliable switching between Web and App pages
- Add 80 curated Twemoji PNG assets for project icons and visual identity
- Add a standalone Web test script for faster App page and interaction verification

## Version 13 - 2026-05-07

This release introduces project-grouped sessions, customizable project icons, and several stability and reliability improvements.

- Group sessions by project directory and support viewing archived sessions within each project
- Allow every project to use a custom name and one of 80 curated Emoji icons, editable from the project header
- Replace the old pixel, gradient, and brutalist Avatar systems with project Emoji icons
- Remove Avatar style and AI Provider icon choices from appearance settings
- Fix thinking-animation flicker during message synchronization
- Forward complete tool-call results to clients, including output and error state
- Support completed, failed, cancelled, and timed-out tool states from more AI Agent backends

## Version 12 - 2026-05-06

The file browser gains folder navigation and breadcrumbs, larger icons, and a dark-mode-aware preview panel.

- Add folder navigation to the file picker for browsing directories level by level
- Add a breadcrumb path bar for quick navigation to any parent directory
- Increase file icons throughout the directory tree and file list for easier recognition
- Use theme colors in the preview panel so it renders correctly in dark mode
- Add cache cleanup and automatic artifact naming to the Android build script

## Version 11 - 2026-05-05

The chat composer now supports image attachments and slash commands while a more focused interface removes social features.

- Send image attachments to AI directly from the photo library
- Add a unified attachment menu for project files and local images
- Add a slash-command menu for inserting common commands quickly
- Add folder creation to the file browser
- Refine the directory drawer and file-preview layout with a wider desktop preview area
- Remove friends, inbox, and activity features, leaving focused Sessions and Settings tabs
- Remove the voice button from the chat composer

## Version 10 - 2026-05-04

A new visual folder browser lets users choose remote directories when creating a session without typing paths manually.

- Add a visual folder browser to the new-session screen
- Add a Browse action to machine details for fast folder selection
- Support switching between browsing and manual path entry
- Support hidden folders plus quick access to recent paths and the home directory

## Version 9 - 2026-04-26

Voice-call reliability, content rendering, and a new diff viewer improve the day-to-day experience.

- Fix voice calls ending during a second session so repeated calls remain reliable
- Allow horizontal scrolling for tables and code blocks instead of overflowing the screen
- Add a syntax-highlighted diff viewer with unified and split layouts on desktop and Web
- Persist model and effort-level selections on mobile
- Preserve accept and reject permission prompts
- Prevent settings from resetting unpredictably during synchronization
- Add a scroll-to-bottom action to chat
- Allow unused machines to be deleted from Settings

## Version 7 - 2026-04-08

This update adds current Gemini models, smarter voice guidance, and more reliable plan approval and Codex turns in AgentHub CLI sessions.

- Update AgentHub CLI by running `npm i -g /agenthub`
- Add current Gemini models to the model picker
- Improve first-use voice guidance and make free-tier upgrade guidance clearer
- Fix AgentHub CLI plan approval so accept and reject actions appear reliably in plan mode
- Fix background task updates and occasional Codex turns that hang or fail to complete

## Version 6 - 2026-03-19

Our largest update since launch introduces a new session-creation experience, Git worktree management, and broader Agent support.

- Redesign session creation with machine and worktree selection, draft persistence, and visibility for offline machines
- Add Git worktree listing, creation, and selection, with automatic cleanup when a session is deleted
- Switch automatically into plan mode when the Agent enters plan mode
- Add OpenClaw alongside Claude Code and Codex as an optional AI Agent
- Add session quick actions for faster interaction with active sessions
- Resume sessions from where they stopped
- Delete sessions directly from session information
- Rename the bypass permission mode to yolo and refresh its styling
- Improve Markdown rendering and message formatting
- Fix edge cases and improve message synchronization reliability
- Refine UI details including send-loading animation, hidden internal tool calls, and spacing

## Version 5 - 2025-12-22

This update broadens AI Agent support, refines voice interactions, and improves Markdown rendering for a better chat experience.

- Begin adding Gemini through ACP and prepare the same approach for Codex stability improvements
- Remove mobile Agent model configuration because model changes outpaced the App; configure it through the CLI and AgentHub will use the default
- Require a subscription after three free ElevenLabs voice calls while preparing support for connecting a user-owned ElevenLabs Agent
- Render real formatted Markdown tables in chat instead of ASCII pipe layouts, with further layout refinements still in progress

## Version 4 - 2025-09-12

Codex integration and daemon mode transform remote development with instant AI assistance while preserving full control of the development environment.

- Add Codex support for advanced AI-assisted code completion and generation
- Make daemon mode the default so remote sessions can start immediately without launching the CLI manually
- Start sessions from a mobile device with one tap and connect to the development machine automatically
- Add account connections for Anthropic and GPT

## Version 3 - 2025-08-29

This update brings developer identity into AgentHub through seamless GitHub integration while maintaining our commitment to privacy and security.

- Add GitHub account connection through a secure OAuth flow
- Synchronize profile data including GitHub avatar, name, and bio
- Store tokens encrypted on the backend for additional protection
- Enhance Settings with the connected personalized profile
- Add one-tap GitHub disconnection with confirmation protection
- Improve account management with clear connection-state indicators

## Version 2 - 2025-06-26

This release focuses on seamless device connection, visual polish, and intelligent voice interactions.

- Add QR authentication for instant, secure cross-platform device pairing
- Introduce a complete dark theme with automatic system-preference detection
- Improve voice-assistant speed and latency
- Show visual indicators for modified files directly in the session list
- Add preferred-language selection for the voice assistant with support for more than 15 languages

## Version 1 - 2025-05-12

Welcome to AgentHub, your secure and encrypted mobile companion for Claude Code. The first release establishes private, powerful AI interaction from anywhere.

- Implement end-to-end encrypted session management for complete privacy
- Integrate an intelligent voice assistant for natural conversations
- Add an experimental file manager with syntax highlighting and tree navigation
- Build seamless real-time synchronization across devices
- Support iOS, Android, and responsive Web interfaces
