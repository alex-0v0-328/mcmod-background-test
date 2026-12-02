#!/usr/bin/env node
/**
 * bgtest launcher: an MCP server (stdio, no dependencies) that starts a hidden development client of a NeoForge
 * ModDevGradle project in a throwaway game directory, and stops it again. The bgtest companion mod keeps the window
 * hidden and the mouse free and opens a world; MCPFabric, loaded beside it, is how an agent then sees and acts. The
 * tools here (key, click, screen, invoke, messages, call) reach the same game through MCPFabric's bridge.
 *
 *   node bgtest.mjs                 serve MCP on stdin/stdout (the project is BGTEST_PROJECT or the working directory)
 *   node bgtest.mjs start [json]    one start from the command line, printing the result
 *   node bgtest.mjs stop [json]
 *   node bgtest.mjs <tool> [json]   any other tool (key, click, screen, invoke, messages, call, status)
 *
 * The project describes itself in bgtest.json (see README.md). MCPFABRIC_TOKEN must hold the token the MCPFabric MCP
 * bridge uses, so both servers reach the same game.
 */
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const VERSION = '0.2.0';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const WIN = process.platform === 'win32';
// A running client: a ModDevGradle dev run (IDE or Gradle), a launcher-started NeoForge client, or vanilla.
const CLIENT = /clientRunProgramArgs|--launchTarget\s+forgeclient|net\.minecraft\.client\.main\.Main/;
const OPTIONS = {
    pauseOnLostFocus: 'false', onboardAccessibility: 'false', soundCategory_master: '0.0', fullscreen: 'false',
    maxFps: '60', enableVsync: 'false', skipMultiplayerWarning: 'true', joinedFirstServer: 'true', tutorialStep: 'none',
};
const WORLD = 'bgtest';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ----- project and state ----------------------------------------------------------------------------------------------

const HOME = path.resolve(process.env.BGTEST_PROJECT || process.cwd());

function loadProject(root = HOME) {
    const file = path.join(root, 'bgtest.json');
    if (!fs.existsSync(file)) throw new Error(`no bgtest.json in ${root}`);
    const config = JSON.parse(fs.readFileSync(file, 'utf8'));
    const at = (p) => (p ? path.resolve(root, p) : null);
    const temp = at(config.tempRoot) || path.join(root, 'build', 'bgtest');
    return {
        root, config, temp,
        pack: at(config.pack),
        gameDir: path.join(temp, 'bgtest-game'),
        stateFile: path.join(temp, 'bgtest-state.json'),
        savedWorld: path.join(temp, 'bgtest-saves', WORLD),
        shots: path.join(temp, 'bgtest-shots'),
        mdg: at(config.mdgDir || 'build/moddev'),
        companionJar: at(config.companionJar) || newestJar(path.join(HERE, '..', 'mod', 'build', 'libs'), /^bgtest-.*\.jar$/),
        mcpfabricJar: at(config.mcpfabric?.jar),
        port: config.mcpfabric?.port || 25599,
    };
}

// The project a start names: a key of bgtest.json's "projects", or a folder relative to the home project.
function projectRoot(name) {
    if (!name) return HOME;
    const home = loadProject();
    const root = path.resolve(HOME, home.config.projects?.[name] || name);
    if (!fs.existsSync(path.join(root, 'bgtest.json'))) {
        throw new Error(`project ${name}: no bgtest.json in ${root} (known: ${Object.keys(home.config.projects || {}).join(', ') || 'none'})`);
    }
    return root;
}

// One client at a time: the home project's temp folder remembers which project the running one belongs to.
const activeFile = () => path.join(loadProject().temp, 'bgtest-active.json');
function activeProject() {
    const file = activeFile();
    if (!fs.existsSync(file)) return loadProject();
    try {
        return loadProject(JSON.parse(fs.readFileSync(file, 'utf8')).root);
    } catch {
        // An unreadable pointer, or one to a project without bgtest.json, must not lock everyone out.
        fs.rmSync(file, { force: true });
        return loadProject();
    }
}

// A start holds this file from the queue until its state is written, so two waiters cannot both start.
function reserve() {
    const file = path.join(loadProject().temp, 'bgtest-start.lock');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            fs.writeFileSync(file, String(process.pid), { flag: 'wx' });
            return file;
        } catch (error) {
            if (error.code !== 'EEXIST') throw error;
            const holder = Number(fs.readFileSync(file, 'utf8'));
            if (!holder || alive(holder)) return null;
            fs.rmSync(file, { force: true });
        }
    }
    return null;
}

function newestJar(dir, pattern) {
    if (!fs.existsSync(dir)) return null;
    const jars = fs.readdirSync(dir).filter((f) => pattern.test(f) && !/-sources\.jar$/.test(f))
        .map((f) => path.join(dir, f)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    return jars[0] || null;
}

const readState = (p) => (fs.existsSync(p.stateFile) ? JSON.parse(fs.readFileSync(p.stateFile, 'utf8')) : null);
const writeState = (p, state) => fs.writeFileSync(p.stateFile, JSON.stringify(state, null, 1));
const shown = ({ token, ...state }) => state;
// A start before 0.2.0 kept no token: it used the environment's.
const tokenOf = (state) => state.token || process.env.MCPFABRIC_TOKEN || '';

function alive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

function javaProcesses() {
    if (WIN) {
        const out = execFileSync('powershell', ['-NoProfile', '-Command',
            "Get-CimInstance Win32_Process -Filter \"Name='java.exe' OR Name='javaw.exe'\" | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress"],
        { encoding: 'utf8' }).trim();
        const rows = out ? JSON.parse(out) : [];
        return (Array.isArray(rows) ? rows : [rows]).map((r) => ({ pid: r.ProcessId, cmd: r.CommandLine || '' }));
    }
    return execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' }).split('\n').filter(Boolean)
        .map((line) => ({ pid: Number(line.trim().split(/\s+/)[0]), cmd: line.trim().replace(/^\d+\s+/, '') }));
}

// ----- game directory ------------------------------------------------------------------------------------------------

function copyInto(source, target) {
    if (fs.existsSync(source)) fs.cpSync(source, target, { recursive: true });
}

function editLines(file, edits, separator) {
    const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => l !== '') : [];
    const seen = new Set();
    const out = lines.map((line) => {
        const key = line.split(separator)[0].trim();
        if (key in edits) {
            seen.add(key);
            return `${key}${separator}${edits[key]}`;
        }
        return line;
    });
    for (const [key, value] of Object.entries(edits)) if (!seen.has(key)) out.push(`${key}${separator}${value}`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, out.join('\n') + '\n');
}

function packList(p, folder, choice, label) {
    if (choice === 'none' || choice === 'off' || !choice) return [];
    const dir = p.pack && path.join(p.pack, folder);
    if (!dir || !fs.existsSync(dir)) throw new Error(`${label}: the project has no pack ${folder} folder`);
    const all = fs.readdirSync(dir);
    const names = Array.isArray(choice) ? choice : typeof choice === 'string' && choice !== 'pack' ? [choice] : all;
    for (const name of names) if (!all.includes(name)) throw new Error(`${label}: ${name} is not in ${dir}`);
    return names;
}

function prepare(p, args, token) {
    if (fs.existsSync(p.gameDir)) {
        if (!fs.existsSync(path.join(p.gameDir, '.bgtest'))) throw new Error(`${p.gameDir} exists and is not bgtest's`);
        fs.rmSync(p.gameDir, { recursive: true, force: true });
    }
    const game = p.gameDir;
    fs.mkdirSync(path.join(game, 'mods'), { recursive: true });
    fs.writeFileSync(path.join(game, '.bgtest'), 'bgtest game directory; deleted on stop\n');
    const usePack = args.mods === 'pack';
    if (usePack) {
        if (!p.pack) throw new Error('mods "pack": bgtest.json names no pack');
        for (const jar of fs.readdirSync(path.join(p.pack, 'mods')).filter((f) => f.endsWith('.jar'))) {
            if ((args.removeMods || []).some((part) => jar.toLowerCase().includes(String(part).toLowerCase()))) continue;
            fs.copyFileSync(path.join(p.pack, 'mods', jar), path.join(game, 'mods', jar));
        }
        copyInto(path.join(p.pack, 'config'), path.join(game, 'config'));
    }
    for (const jar of [p.companionJar, p.mcpfabricJar, ...(args.addMods || []).map((m) => path.resolve(p.root, m))]) {
        if (!jar || !fs.existsSync(jar)) throw new Error(`mod jar missing: ${jar} (build the bgtest mod; set mcpfabric.jar)`);
        fs.copyFileSync(jar, path.join(game, 'mods', path.basename(jar)));
    }
    const packs = packList(p, 'resourcepacks', args.resourcepacks ?? 'none', 'resourcepacks');
    for (const name of packs) copyInto(path.join(p.pack, 'resourcepacks', name), path.join(game, 'resourcepacks', name));
    const shaders = packList(p, 'shaderpacks', args.shaders ?? 'off', 'shaders');
    for (const name of shaders) copyInto(path.join(p.pack, 'shaderpacks', name), path.join(game, 'shaderpacks', name));
    const iris = path.join(game, 'config', 'iris.properties');
    if (shaders.length && !(args.shaders === 'pack' && fs.existsSync(iris))) {
        editLines(iris, { shaderPack: shaders[0], enableShaders: 'true' }, '=');
    } else if (!shaders.length) {
        editLines(iris, { enableShaders: 'false' }, '=');
    }
    editLines(path.join(game, 'config', 'fml.toml'), { earlyWindowControl: ' false', versionCheck: ' false' }, '=');
    fs.writeFileSync(path.join(game, 'config', 'mcpfabric.config.json'), JSON.stringify({
        host: '127.0.0.1', port: p.port, token, requireAuth: true, writeDiscoveryFile: false, auditLog: false,
        enableUiControl: true, enableMenuUiControl: true, enableDevTools: true, requireApproval: [],
    }, null, 1));
    const options = path.join(game, 'options.txt');
    if (p.pack && fs.existsSync(path.join(p.pack, 'options.txt'))) fs.copyFileSync(path.join(p.pack, 'options.txt'), options);
    const view = String(args.viewDistance ?? 8);
    const resourcePacks = args.resourcepacks === 'pack' && fs.existsSync(options)
        ? {} : { resourcePacks: JSON.stringify(['vanilla', 'mod_resources', ...packs.map((n) => `file/${n}`)]) };
    editLines(options, { ...OPTIONS, renderDistance: view, simulationDistance: view, ...resourcePacks }, ':');
    // A kept world goes back where the companion mod looks for it; it then joins it instead of creating one.
    const kept = args.keepWorld && args.world !== false && fs.existsSync(p.savedWorld);
    if (kept) fs.cpSync(p.savedWorld, path.join(game, 'saves', WORLD), { recursive: true });
    return kept;
}

// ----- launch ----------------------------------------------------------------------------------------------------------

// ModDevGradle's own launch, as runClient does it: the run's VM and program argument files, the main source set's
// runtime classpath (handed over in CLASSPATH, which has no command-line length limit of its own), DevLaunch as the
// main class and the game directory as the working directory (the program arguments say --gameDir .).
function command(p, args) {
    const vmFile = path.join(p.mdg, 'clientRunVmArgs.txt');
    const programFile = path.join(p.mdg, 'clientRunProgramArgs.txt');
    const classpathFile = path.join(p.root, 'build', 'bgtest-classpath.txt');
    for (const file of [vmFile, programFile, classpathFile]) {
        if (!fs.existsSync(file)) throw new Error(`${file} is missing: the build must run prepareClientRun and bgtestClasspath`);
    }
    const [width, height] = String(args.size || '854x480').split('x').map(Number);
    const frozen = snapshotter(p);
    const folders = Object.entries(p.config.modFolders || {})
        .flatMap(([id, dirs]) => dirs.map((d) => `${id}%%${frozen(path.resolve(p.root, d))}`)).join(';');
    const vm = [
        `-Dfml.modFolders=${folders}`, `@${vmFile}`, '-Dbgtest.hidden=true',
        ...(args.world === false ? [] : [`-Dbgtest.world=${WORLD}`]),
        ...(args.seed != null ? [`-Dbgtest.seed=${args.seed}`] : []),
        ...(args.debugPort === 0 ? [] : [`-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=127.0.0.1:${args.debugPort || 5005}`]),
        ...(p.config.jvmArgs || []),
    ];
    const classpath = fs.readFileSync(classpathFile, 'utf8').split(/\r?\n/).filter(Boolean).map(frozen).join(path.delimiter);
    const java = p.config.java || (process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, 'bin', 'java') : 'java');
    return [java, [...vm, 'net.neoforged.devlaunch.Main', `@${programFile}`, '--width', String(width), '--height', String(height)],
        { ...process.env, CLASSPATH: classpath }];
}

// Build outputs (this project's classes, a sibling project's jar) are copied into the game directory before launch:
// a rebuild by the IDE or another session while the game runs must not pull files from under it. Libraries in
// Gradle's caches never change and stay where they are. An IDE debugger still hot-swaps over JDWP.
function snapshotter(p) {
    const copies = new Map();
    const root = path.join(p.gameDir, '.snapshot');
    return (entry) => {
        if (/[\\/](caches|\.gradle|wrapper)[\\/]/.test(entry) || !fs.existsSync(entry)) return entry;
        if (!copies.has(entry)) {
            const copy = path.join(root, `${copies.size}-${path.basename(entry)}`);
            fs.cpSync(entry, copy, { recursive: true });
            copies.set(entry, copy);
        }
        return copies.get(entry);
    };
}

function buildCommand(p) {
    const gradle = p.config.gradle || [WIN ? 'gradlew.bat' : './gradlew'];
    return [...gradle, ...(p.config.tasks || ['classes']), 'prepareClientRun', 'bgtestClasspath',
        '--init-script', path.join(HERE, 'bgtest-init.gradle'), '--console=plain'];
}

function run(command, cwd, timeoutMs) {
    // Script arguments that name files in the project become absolute, so wrappers that spawn them (gradlew.bat
    // through a lock helper, say) find them whatever their own working directory.
    const cmd = command.map((a) => (/\.(bat|cmd|sh|py)$/i.test(a) && fs.existsSync(path.join(cwd, a)) ? path.join(cwd, a) : a));
    return new Promise((resolve, reject) => {
        // A batch file runs through cmd.exe as one command line: arguments with spaces are quoted.
        const shell = WIN && /\.(bat|cmd)$/i.test(cmd[0]);
        const child = shell
            ? spawn(cmd.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' '), { cwd, shell: true, windowsHide: true })
            : spawn(cmd[0], cmd.slice(1), { cwd, windowsHide: true });
        let tail = '';
        const keep = (data) => { tail = (tail + data).slice(-4000); };
        child.stdout.on('data', keep);
        child.stderr.on('data', keep);
        // The whole tree: killing only cmd.exe or Python would leave Gradle building without its lock.
        const timer = setTimeout(() => {
            if (WIN) {
                try {
                    execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
                } catch { /* already gone */ }
            } else {
                child.kill('SIGKILL');
            }
            reject(new Error(`${cmd.join(' ')} took longer than ${Math.round(timeoutMs / 60000)} min:\n${tail}`));
        }, timeoutMs);
        child.on('error', reject);
        child.on('close', (code) => {
            clearTimeout(timer);
            if (code === 0) resolve(tail);
            else reject(new Error(`${cmd.join(' ')} exited ${code}:\n${tail}`));
        });
    });
}

async function rpc(p, token, method, params = {}, timeoutMs = 10000) {
    const response = await fetch(`http://127.0.0.1:${p.port}/rpc`, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ method, params }), signal: AbortSignal.timeout(timeoutMs),
    });
    return response.json();
}

function logTail(p, lines = 15) {
    // The JVM's own output first: a launch that dies before logging only reports there.
    return ['bgtest-launch.log', path.join('logs', 'latest.log')].map((name) => path.join(p.gameDir, name))
        .filter((file) => fs.existsSync(file))
        .map((file) => `== ${path.basename(file)}\n` + fs.readFileSync(file, 'utf8').split(/\r?\n/).slice(-lines).join('\n'))
        .join('\n');
}

async function start(args = {}) {
    const p = loadProject(projectRoot(args.project));
    if (args.setup != null && !Array.isArray(args.setup)) throw new Error('setup must be a list of commands');
    const token = process.env.MCPFABRIC_TOKEN || randomBytes(16).toString('hex');
    // Busy: wait up to queueSeconds for the running client (bgtest's or anyone's) to stop, then take the turn.
    const queueUntil = Date.now() + (args.queueSeconds ?? 0) * 1000;
    let reservation = null;
    for (;;) {
        const busy = await occupant();
        if (!busy && (reservation = reserve())) break;
        if (Date.now() >= queueUntil) {
            throw new Error(`bgtest is busy: ${busy || 'another start is building'}. Stop it first, or start with queueSeconds to wait for it.`);
        }
        await sleep(3000);
    }
    let child;
    let kept;
    let state;
    const started = Date.now();
    try {
        fs.mkdirSync(p.temp, { recursive: true });
        for (const step of p.config.prebuild || []) await run(step.command, path.resolve(p.root, step.cwd || '.'), 15 * 60 * 1000);
        await run(buildCommand(p), p.root, 15 * 60 * 1000);
        kept = prepare(p, args, token);
        const [java, argv, env] = command(p, args);
        const out = fs.openSync(path.join(p.gameDir, 'bgtest-launch.log'), 'w');
        // Detached: on Windows libuv otherwise puts the child in a kill-on-close job, and the game would die with
        // this process (a CLI start, or an MCP server restart). Only stop ends it.
        child = spawn(java, argv, { cwd: p.gameDir, env, detached: true, windowsHide: true, stdio: ['ignore', out, out] });
        try {
            await new Promise((resolve, reject) => {
                child.once('spawn', resolve);
                child.once('error', reject);
            });
        } catch (error) {
            throw new Error(`cannot start ${java}: ${error.message} (set "java" in bgtest.json or JAVA_HOME)`);
        } finally {
            fs.closeSync(out);
        }
        child.unref();
        state = { pid: child.pid, project: p.root, gameDir: p.gameDir, port: p.port,
            debugPort: args.debugPort === 0 ? null : args.debugPort || 5005, started, token,
            ...(args.owner ? { owner: String(args.owner) } : {}), ...(args.reason ? { reason: String(args.reason) } : {}) };
        writeState(p, state);
        fs.writeFileSync(activeFile(), JSON.stringify({ root: p.root }));
    } finally {
        fs.rmSync(reservation, { force: true });
    }
    const deadline = Date.now() + (args.waitSeconds ?? 540) * 1000;
    let phase = 'booting';
    while (Date.now() < deadline) {
        if (!alive(child.pid)) {
            const error = new Error(`the game exited while ${phase}:\n${logTail(p)}`);
            await stop().catch(() => undefined);
            throw error;
        }
        try {
            if (phase === 'booting' && (await rpc(p, token, 'info.status')).ok) phase = args.world === false ? 'ready' : 'joining';
            if (phase === 'joining' && (await rpc(p, token, 'player.getState')).ok) phase = 'ready';
        } catch { /* not listening yet */ }
        if (phase === 'ready') break;
        await sleep(1000);
    }
    const inWorld = phase === 'ready' && args.world !== false;
    let players = null;
    const setup = [];
    if (inWorld) {
        try {
            players = (await rpc(p, token, 'players.list')).result ?? null;
        } catch { /* the hints still hold */ }
    }
    for (const line of args.setup || []) {
        if (!inWorld) {
            setup.push({ command: line, ok: false, output: `not run: ${args.world === false ? 'no world' : `phase ${phase}`}; run it with call command.run once status shows the player` });
            continue;
        }
        const reply = await rpc(p, token, 'command.run', { command: String(line).replace(/^\//, '') }, 30000)
            .catch((error) => ({ ok: false, error: { message: error.message } }));
        setup.push({ command: line, ok: Boolean(reply.ok && reply.result?.success !== false),
            output: reply.result?.output ?? reply.error?.message ?? null });
    }
    return { ...shown(state), phase, seconds: Math.round((Date.now() - started) / 1000),
        world: args.world === false ? 'none' : kept ? 'kept' : 'new', mcpfabric: `http://127.0.0.1:${p.port}`,
        tokenFromEnv: Boolean(process.env.MCPFABRIC_TOKEN), players, ...(setup.length ? { setup } : {}), hints: HINTS };
}

const clients = () => javaProcesses().filter((j) => CLIENT.test(j.cmd));

// Who holds the one client, in words for a refusal; null when it is free. A dead run (or a pid now reused by
// another program) is cleaned up on the way, so its logs are kept and its state no longer blocks anyone.
async function occupant() {
    const running = activeProject();
    const state = readState(running);
    const live = clients();
    if (state && live.some((c) => c.pid === state.pid)) {
        const minutes = Math.round((Date.now() - state.started) / 60000);
        return `pid ${state.pid} (${path.basename(running.root)}) for ${minutes} min`
            + (state.owner ? `, started by ${state.owner}` : '') + (state.reason ? ` to ${state.reason}` : '');
    }
    if (state) await cleanup(running, {});
    return live.length ? `a Minecraft client runs (pid ${live.map((c) => c.pid).join(', ')}) that bgtest did not start` : null;
}

// The traps earlier agents fell into, returned with every start.
const HINTS = [
    'run_command runs as the server console: @s finds no one; use @p or the player name, or send_chat "/<command>" to run it as the player.',
    'Mod screens: key (a key mapping such as key.inventory, or key.keyboard.b) opens them like a player; screen lists slots and widgets with GUI coordinates; click clicks one of them.',
    'click goes through MouseHandler, so NeoForge screen events and overlays such as JEI see it; MCPFabric container clicks and click_widget skip them.',
    'invoke calls game or mod code on the server or render thread and returns the value (about 0.1 s, no breakpoint). Breakpoints: IDEA attaches with the JetBrains MCP tool xdebug_attach_to_process {pid}; set breakpoints, evaluate, resume, then xdebug_control_session STOP detaches and the game runs on (the first debugger call waits for an approval in IDEA). jdb: -connect com.sun.jdi.SocketAttach:hostname=127.0.0.1,port=<debugPort>.',
    'Two clicks on one slot within 250 ms are a double click (collect all); key.use with ticks 0 is exactly one use, ticks N holds it (charging).',
    'messages returns the action bar, title and subtitle texts with game time (pass since = the last seq you saw); invoke returns item stacks with their data components, screen {components: true} adds them per slot.',
];

async function stop(args = {}) {
    const p = activeProject();
    const state = readState(p);
    let killed = false;
    let saved = null;
    let unsaved = null;
    // Only a pid that is still a game client is killed: a reused pid may belong to anything by now.
    if (state && alive(state.pid) && clients().some((c) => c.pid === state.pid)) {
        if (args.keepWorld) {
            // Killing does not save: flush the world first, or the kept copy misses the last minutes. An integrated
            // server has no save-all command, so the companion mod calls the server's own save, with time for it.
            const reply = await rpc(p, tokenOf(state), 'bgtest.invoke',
                { target: '$server#saveEverything', args: [true, true, true], timeoutMs: 55000 }, 60000)
                .catch((error) => ({ error: { message: error.message } }));
            saved = reply.result?.value === true;
            if (!saved) unsaved = reply.error?.message || 'the save reported false';
        }
        if (WIN) execFileSync('taskkill', ['/PID', String(state.pid), '/T', '/F'], { stdio: 'ignore' });
        else process.kill(-state.pid, 'SIGKILL');
        killed = true;
    }
    // A world whose save did not finish is not kept: the previous kept world, if any, stays as it was.
    const { keptWorld, logs } = await cleanup(p, { keepWorld: Boolean(args.keepWorld && saved), killed });
    return { killed, removed: !fs.existsSync(p.gameDir), logs,
        ...(args.keepWorld ? { saved, keptWorld: keptWorld ? p.savedWorld : null } : {}),
        ...(unsaved ? { note: `world not kept (${unsaved}); the previous kept world stays` } : {}) };
}

// After a run: its logs, crash reports and JVM error files go to bgtest-logs/ (and the world to bgtest-saves/ when
// asked), then the game directory, the state and the pointer to it go.
async function cleanup(p, { keepWorld = false, killed = false }) {
    const logs = path.join(p.temp, 'bgtest-logs');
    let keptWorld = false;
    if (fs.existsSync(path.join(p.gameDir, '.bgtest'))) {
        await sleep(killed ? 1000 : 0);
        fs.rmSync(logs, { recursive: true, force: true });
        fs.mkdirSync(logs, { recursive: true });
        for (const name of fs.readdirSync(p.gameDir)) {
            if (/^(logs|crash-reports|bgtest-launch\.log|hs_err_pid\d+\.log)$/.test(name)) {
                fs.cpSync(path.join(p.gameDir, name), path.join(logs, name), { recursive: true });
            }
        }
        const world = path.join(p.gameDir, 'saves', WORLD);
        if (keepWorld && fs.existsSync(world)) {
            fs.rmSync(p.savedWorld, { recursive: true, force: true });
            fs.cpSync(world, p.savedWorld, { recursive: true, filter: (source) => path.basename(source) !== 'session.lock' });
            keptWorld = true;
        }
    }
    for (let attempt = 0; attempt < 20 && fs.existsSync(p.gameDir); attempt++) {
        try {
            if (fs.existsSync(path.join(p.gameDir, '.bgtest'))) fs.rmSync(p.gameDir, { recursive: true, force: true });
            else break;
        } catch {
            await sleep(500);
        }
    }
    fs.rmSync(p.stateFile, { force: true });
    fs.rmSync(activeFile(), { force: true });
    return { keptWorld, logs };
}

// Each project keeps its own world: start {keepWorld} must name the same project again.
function keptWorlds() {
    const home = loadProject();
    const roots = { [path.basename(HOME)]: HOME };
    for (const [name, folder] of Object.entries(home.config.projects || {})) roots[name] = path.resolve(HOME, folder);
    return Object.fromEntries(Object.entries(roots).map(([name, root]) => {
        try {
            return [name, fs.existsSync(loadProject(root).savedWorld)];
        } catch {
            return [name, false];
        }
    }));
}

async function status() {
    const p = activeProject();
    const state = readState(p);
    if (!state || !alive(state.pid)) return { running: false, keptWorlds: keptWorlds() };
    let game = null;
    try {
        game = (await rpc(p, tokenOf(state), 'info.status')).result ?? null;
    } catch { /* still booting */ }
    return { running: true, ...shown(state), seconds: Math.round((Date.now() - state.started) / 1000), game, keptWorlds: keptWorlds() };
}

// ----- bridge calls ----------------------------------------------------------------------------------------------------

// The running game's bridge, or an error that says what to do.
async function bridge(method, params, timeoutMs = 30000) {
    const p = activeProject();
    const state = readState(p);
    if (!state || !alive(state.pid)) throw new Error('bgtest is not running: start it first');
    const reply = await rpc(p, tokenOf(state), method, params, timeoutMs);
    if (!reply.ok) throw new Error(`${method}: ${reply.error?.code || 'error'}: ${reply.error?.message || JSON.stringify(reply)}`);
    return { p, result: reply.result };
}

const forward = (method) => async (args) => (await bridge(method, args)).result;

async function call(args = {}) {
    if (!args.method) throw new Error('method is required, e.g. container.click');
    const { p, result } = await bridge(args.method, args.params || {});
    if (typeof result?.base64 !== 'string') return result;
    // An image comes back as one, and stays on disk for the report.
    fs.mkdirSync(p.shots, { recursive: true });
    const file = path.join(p.shots, `${new Date().toISOString().replace(/[:.]/g, '-')}.png`);
    fs.writeFileSync(file, Buffer.from(result.base64, 'base64'));
    const { base64, ...rest } = result;
    return { image: base64, text: { ...rest, savedTo: file } };
}

// ----- MCP over stdio --------------------------------------------------------------------------------------------------

const PACK = 'Taken from the pack folder named in bgtest.json.';
const NONE = { type: 'object', properties: {} };
const TOOLS = [
    {
        name: 'start',
        description: 'Build the project and start a hidden dev client (no window, no focus, mouse untouched) in a fresh '
            + 'throwaway game directory, then join a world. Returns once MCPFabric answers and the player is in the world '
            + '(phase "ready") or after waitSeconds (phase "booting"/"joining": poll status). Refuses while any Minecraft '
            + 'client runs (see queueSeconds). Then use the MCPFabric tools and key/click/screen/invoke/messages/call to look '
            + 'and act; stop when done.',
        inputSchema: {
            type: 'object',
            properties: {
                owner: { type: 'string', description: 'Who starts it (your session title), shown to anyone the busy client refuses.' },
                reason: { type: 'string', description: 'What for, in a few words, shown with owner.' },
                queueSeconds: { type: 'integer', description: 'When another session holds the client, wait up to this long for it to stop (default 0: refuse at once).' },
                project: { type: 'string', description: 'Another project to start: a key of bgtest.json "projects" (e.g. "guworld") or a folder relative to this one.' },
                mods: { type: 'string', enum: ['project', 'pack'], description: `"project": only the project and its run classpath; "pack": also every pack mod. ${PACK}` },
                addMods: { type: 'array', items: { type: 'string' }, description: 'Extra mod jars (paths relative to the project).' },
                removeMods: { type: 'array', items: { type: 'string' }, description: 'Leave out pack jars whose file name contains any of these.' },
                resourcepacks: { description: `"none" (default), "pack" (the pack options' selection) or a list of file names. ${PACK}` },
                shaders: { type: 'string', description: `"off" (default), "pack" (the pack's Iris selection) or a shader pack file name. ${PACK}` },
                size: { type: 'string', description: 'Window size WIDTHxHEIGHT, default 854x480.' },
                viewDistance: { type: 'integer', description: 'Render and simulation distance in chunks, default 8.' },
                seed: { type: 'integer', description: 'World seed for a new world; random when left out.' },
                world: { type: 'boolean', description: 'Join a world (default true); false stops at the title screen.' },
                keepWorld: { type: 'boolean', description: 'Join the world the last stop {keepWorld: true} of this same project kept, if there is one, instead of a new one.' },
                setup: { type: 'array', items: { type: 'string' }, description: 'Commands run as the server console once the player is in, in order (e.g. "give @p minecraft:apple 3", "time set day"); each output is returned.' },
                debugPort: { type: 'integer', description: 'JDWP port for a debugger to attach (default 5005, 0 = off).' },
                waitSeconds: { type: 'integer', description: 'How long to wait for "ready", default 540.' },
            },
        },
    },
    {
        name: 'stop',
        description: 'Stop the bgtest client and delete its game directory (logs are kept in bgtest-logs).',
        inputSchema: { type: 'object', properties: { keepWorld: { type: 'boolean', description: 'Save and keep the world for the next start {keepWorld: true} of this project; when the save fails the previous kept world stays.' } } },
    },
    { name: 'status', description: 'Whether the bgtest client runs, since when, its pid, and what MCPFabric reports.', inputSchema: NONE },
    {
        name: 'key',
        description: 'Press a key the way GLFW delivers it, so mod key handlers and NeoForge input events fire: a key mapping '
            + 'name (key.inventory, key.guzhenren.open_info) or a key name (key.keyboard.b, key.mouse.right). Held for ticks client ticks.',
        inputSchema: { type: 'object', required: ['key'], properties: {
            key: { type: 'string' },
            ticks: { type: 'integer', description: 'Client ticks to hold before release (default 2; 0 = press and release at once).' },
        } },
    },
    {
        name: 'click',
        description: 'Click at GUI coordinates (the units screen returns) through MouseHandler, so NeoForge screen events '
            + 'fire and overlays such as JEI see it. Returns the screen before and after and the carried stack. Two clicks '
            + 'on one slot within 250 ms are a double click (collect all), as for a player.',
        inputSchema: { type: 'object', required: ['x', 'y'], properties: {
            x: { type: 'number' }, y: { type: 'number' },
            button: { type: 'integer', description: '0 left (default), 1 right, 2 middle.' },
            action: { type: 'string', enum: ['click', 'press', 'release', 'move'], description: 'Default click (press + release); move only hovers.' },
        } },
    },
    {
        name: 'screen',
        description: 'The open screen: class, title, GUI size, and for container screens every slot (index, centre x/y, item) and the carried stack; widgets with centre x/y and text.',
        inputSchema: { type: 'object', properties: { components: { type: 'boolean', description: 'Add the data components of each stack (default false).' } } },
    },
    {
        name: 'messages',
        description: 'Action bar, title and subtitle texts the HUD showed, oldest first, with seq and client game time; the last 100 are kept.',
        inputSchema: { type: 'object', properties: { since: { type: 'integer', description: 'Only messages after this seq (the "last" of a previous call).' } } },
    },
    {
        name: 'invoke',
        description: 'Call a method or read a field on the server or render thread and return the result (type, value or text; item stacks with their data components). '
            + 'target is "pkg.Class#member" (static) or "$token#member"; tokens: $player $level $menu $last, server $server, '
            + 'client $minecraft $screen. $last is the previous result. Arguments are numbers, strings (also enum names and '
            + 'ids for ResourceLocation), booleans, null or tokens. Private members work.',
        inputSchema: { type: 'object', required: ['target'], properties: {
            target: { type: 'string' },
            args: { type: 'array', description: 'Arguments in order.' },
            side: { type: 'string', enum: ['server', 'client'], description: 'Default server.' },
            timeoutMs: { type: 'integer', description: 'How long the game thread may take, default 10000, at most 120000.' },
        } },
    },
    {
        name: 'call',
        description: 'Call any MCPFabric bridge method by name, also ones no MCP tool covers (container.click {slot, mode, button}, '
            + 'container.state, entities.query, vision.screenshot). Images come back as images and are saved under bgtest-shots.',
        inputSchema: { type: 'object', required: ['method'], properties: { method: { type: 'string' }, params: { type: 'object' } } },
    },
];
const HANDLERS = {
    start, stop, status, call,
    key: forward('bgtest.key'), click: forward('bgtest.click'), screen: forward('bgtest.screen'),
    invoke: async (args) => (await bridge('bgtest.invoke', args, Math.min(Number(args.timeoutMs) || 10000, 120000) + 5000)).result,
    messages: forward('bgtest.messages'),
};

function content(result) {
    if (result && typeof result.image === 'string' && 'text' in result) {
        return [{ type: 'image', data: result.image, mimeType: 'image/png' }, { type: 'text', text: JSON.stringify(result.text, null, 1) }];
    }
    return [{ type: 'text', text: JSON.stringify(result, null, 1) }];
}

function serve() {
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
    const lines = createInterface({ input: process.stdin });
    lines.on('line', async (line) => {
        if (!line.trim()) return;
        let request;
        try {
            request = JSON.parse(line);
        } catch {
            return send({ id: null, error: { code: -32700, message: 'parse error' } });
        }
        const { id, method, params } = request;
        if (id === undefined) return;
        if (method === 'initialize') {
            return send({ id, result: { protocolVersion: params?.protocolVersion || '2025-06-18',
                capabilities: { tools: {} }, serverInfo: { name: 'bgtest', version: VERSION } } });
        }
        if (method === 'ping') return send({ id, result: {} });
        if (method === 'tools/list') return send({ id, result: { tools: TOOLS } });
        if (method === 'tools/call') {
            const handler = HANDLERS[params?.name];
            if (!handler) return send({ id, error: { code: -32602, message: `unknown tool ${params?.name}` } });
            try {
                return send({ id, result: { content: content(await handler(params.arguments || {})) } });
            } catch (error) {
                return send({ id, result: { isError: true, content: [{ type: 'text', text: String(error.message || error) }] } });
            }
        }
        return send({ id, error: { code: -32601, message: `unknown method ${method}` } });
    });
}

const [verb, json] = process.argv.slice(2);
if (!verb) {
    serve();
} else if (HANDLERS[verb]) {
    HANDLERS[verb](json ? JSON.parse(json) : {}).then(
        (result) => console.log(JSON.stringify(result?.image ? result.text : result, null, 1)),
        (error) => { console.error(String(error.message || error)); process.exitCode = 1; });
} else {
    console.error(`usage: node bgtest.mjs [${Object.keys(HANDLERS).join(' | ')} [json]]`);
    process.exitCode = 2;
}
