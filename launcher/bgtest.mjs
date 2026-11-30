#!/usr/bin/env node
/**
 * bgtest launcher: an MCP server (stdio, no dependencies) that starts a hidden development client of a NeoForge
 * ModDevGradle project in a throwaway game directory, and stops it again. The bgtest companion mod keeps the window
 * hidden and the mouse free and opens a fresh world; MCPFabric, loaded beside it, is how an agent then sees and acts.
 *
 *   node bgtest.mjs                 serve MCP on stdin/stdout (the project is BGTEST_PROJECT or the working directory)
 *   node bgtest.mjs start [json]    one start from the command line, printing the result
 *   node bgtest.mjs stop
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

const VERSION = '0.1.0';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const WIN = process.platform === 'win32';
// A running client: a ModDevGradle dev run (IDE or Gradle), a launcher-started NeoForge client, or vanilla.
const CLIENT = /clientRunProgramArgs|--launchTarget\s+forgeclient|net\.minecraft\.client\.main\.Main/;
const OPTIONS = {
    pauseOnLostFocus: 'false', onboardAccessibility: 'false', soundCategory_master: '0.0', fullscreen: 'false',
    maxFps: '60', enableVsync: 'false', skipMultiplayerWarning: 'true', joinedFirstServer: 'true', tutorialStep: 'none',
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ----- project and state ----------------------------------------------------------------------------------------------

function loadProject() {
    const root = path.resolve(process.env.BGTEST_PROJECT || process.cwd());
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
        mdg: at(config.mdgDir || 'build/moddev'),
        companionJar: at(config.companionJar) || newestJar(path.join(HERE, '..', 'mod', 'build', 'libs'), /^bgtest-.*\.jar$/),
        mcpfabricJar: at(config.mcpfabric?.jar),
        port: config.mcpfabric?.port || 25599,
    };
}

function newestJar(dir, pattern) {
    if (!fs.existsSync(dir)) return null;
    const jars = fs.readdirSync(dir).filter((f) => pattern.test(f) && !/-sources\.jar$/.test(f))
        .map((f) => path.join(dir, f)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    return jars[0] || null;
}

const readState = (p) => (fs.existsSync(p.stateFile) ? JSON.parse(fs.readFileSync(p.stateFile, 'utf8')) : null);
const writeState = (p, state) => fs.writeFileSync(p.stateFile, JSON.stringify(state, null, 1));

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
    return game;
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
        ...(args.world === false ? [] : ['-Dbgtest.world=bgtest']),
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
        const shell = WIN && /\.(bat|cmd)$/i.test(cmd[0]);
        const child = spawn(cmd[0], cmd.slice(1), { cwd, shell, windowsHide: true });
        let tail = '';
        const keep = (data) => { tail = (tail + data).slice(-4000); };
        child.stdout.on('data', keep);
        child.stderr.on('data', keep);
        const timer = setTimeout(() => child.kill(), timeoutMs);
        child.on('error', reject);
        child.on('close', (code) => {
            clearTimeout(timer);
            if (code === 0) resolve(tail);
            else reject(new Error(`${cmd.join(' ')} exited ${code}:\n${tail}`));
        });
    });
}

async function rpc(p, token, method, params = {}) {
    const response = await fetch(`http://127.0.0.1:${p.port}/rpc`, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ method, params }), signal: AbortSignal.timeout(10000),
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
    const p = loadProject();
    const token = process.env.MCPFABRIC_TOKEN || randomBytes(16).toString('hex');
    const previous = readState(p);
    if (previous && alive(previous.pid)) throw new Error(`bgtest already runs (pid ${previous.pid}); stop it first`);
    const others = javaProcesses().filter((j) => CLIENT.test(j.cmd));
    if (others.length) throw new Error(`a Minecraft client already runs (pid ${others.map((o) => o.pid).join(', ')}); close it first`);
    fs.mkdirSync(p.temp, { recursive: true });
    const started = Date.now();
    await run(buildCommand(p), p.root, 15 * 60 * 1000);
    prepare(p, args, token);
    const [java, argv, env] = command(p, args);
    const out = fs.openSync(path.join(p.gameDir, 'bgtest-launch.log'), 'w');
    // Detached: on Windows libuv otherwise puts the child in a kill-on-close job, and the game would die with this
    // process (a CLI start, or an MCP server restart). Only stop ends it.
    const child = spawn(java, argv, { cwd: p.gameDir, env, detached: true, windowsHide: true, stdio: ['ignore', out, out] });
    child.unref();
    const state = { pid: child.pid, gameDir: p.gameDir, port: p.port, debugPort: args.debugPort === 0 ? null : args.debugPort || 5005, started };
    writeState(p, state);
    const deadline = Date.now() + (args.waitSeconds ?? 540) * 1000;
    let phase = 'booting';
    while (Date.now() < deadline) {
        if (!alive(child.pid)) throw new Error(`the game exited while ${phase}:\n${logTail(p)}`);
        try {
            if (phase === 'booting' && (await rpc(p, token, 'info.status')).ok) phase = args.world === false ? 'ready' : 'joining';
            if (phase === 'joining' && (await rpc(p, token, 'player.getState')).ok) phase = 'ready';
        } catch { /* not listening yet */ }
        if (phase === 'ready') break;
        await sleep(1000);
    }
    return { ...state, phase, seconds: Math.round((Date.now() - started) / 1000),
        mcpfabric: `http://127.0.0.1:${p.port}`, tokenFromEnv: Boolean(process.env.MCPFABRIC_TOKEN) };
}

async function stop() {
    const p = loadProject();
    const state = readState(p);
    let killed = false;
    if (state && alive(state.pid)) {
        if (WIN) execFileSync('taskkill', ['/PID', String(state.pid), '/T', '/F'], { stdio: 'ignore' });
        else process.kill(-state.pid, 'SIGKILL');
        killed = true;
    }
    // The logs outlive the game directory: the last run's logs, crash reports and JVM error files stay in bgtest-logs/.
    const kept = path.join(p.temp, 'bgtest-logs');
    if (fs.existsSync(path.join(p.gameDir, '.bgtest'))) {
        await sleep(killed ? 1000 : 0);
        fs.rmSync(kept, { recursive: true, force: true });
        fs.mkdirSync(kept, { recursive: true });
        for (const name of fs.readdirSync(p.gameDir)) {
            if (/^(logs|crash-reports|bgtest-launch\.log|hs_err_pid\d+\.log)$/.test(name)) {
                fs.cpSync(path.join(p.gameDir, name), path.join(kept, name), { recursive: true });
            }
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
    if (fs.existsSync(p.stateFile)) fs.rmSync(p.stateFile);
    return { killed, removed: !fs.existsSync(p.gameDir), logs: kept };
}

async function status() {
    const p = loadProject();
    const state = readState(p);
    if (!state || !alive(state.pid)) return { running: false };
    let game = null;
    try {
        game = (await rpc(p, process.env.MCPFABRIC_TOKEN || '', 'info.status')).result ?? null;
    } catch { /* still booting */ }
    return { running: true, ...state, seconds: Math.round((Date.now() - state.started) / 1000), game };
}

// ----- MCP over stdio --------------------------------------------------------------------------------------------------

const PACK = 'Taken from the pack folder named in bgtest.json.';
const TOOLS = [
    {
        name: 'start',
        description: 'Build the project and start a hidden dev client (no window, no focus, mouse untouched) in a fresh '
            + 'throwaway game directory, then create and join a new world. Returns once MCPFabric answers and the player '
            + 'is in the world (phase "ready") or after waitSeconds (phase "booting"/"joining": poll status). Refuses while '
            + 'any Minecraft client runs. Then use the MCPFabric tools to look and act; stop when done.',
        inputSchema: {
            type: 'object',
            properties: {
                mods: { type: 'string', enum: ['project', 'pack'], description: `"project": only the project and its run classpath; "pack": also every pack mod. ${PACK}` },
                addMods: { type: 'array', items: { type: 'string' }, description: 'Extra mod jars (paths relative to the project).' },
                removeMods: { type: 'array', items: { type: 'string' }, description: 'Leave out pack jars whose file name contains any of these.' },
                resourcepacks: { description: `"none" (default), "pack" (the pack options' selection) or a list of file names. ${PACK}` },
                shaders: { type: 'string', description: `"off" (default), "pack" (the pack's Iris selection) or a shader pack file name. ${PACK}` },
                size: { type: 'string', description: 'Window size WIDTHxHEIGHT, default 854x480.' },
                viewDistance: { type: 'integer', description: 'Render and simulation distance in chunks, default 8.' },
                seed: { type: 'integer', description: 'World seed; random when left out.' },
                world: { type: 'boolean', description: 'Create and join a world (default true); false stops at the title screen.' },
                debugPort: { type: 'integer', description: 'JDWP port for an IDE debugger to attach (default 5005, 0 = off).' },
                waitSeconds: { type: 'integer', description: 'How long to wait for "ready", default 540.' },
            },
        },
    },
    { name: 'stop', description: 'Stop the bgtest client and delete its game directory.', inputSchema: { type: 'object', properties: {} } },
    { name: 'status', description: 'Whether the bgtest client runs, since when, and what MCPFabric reports.', inputSchema: { type: 'object', properties: {} } },
];
const HANDLERS = { start, stop, status };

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
                const result = await handler(params.arguments || {});
                return send({ id, result: { content: [{ type: 'text', text: JSON.stringify(result, null, 1) }] } });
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
        (result) => console.log(JSON.stringify(result, null, 1)),
        (error) => { console.error(String(error.message || error)); process.exitCode = 1; });
} else {
    console.error('usage: node bgtest.mjs [start [json] | stop | status]');
    process.exitCode = 2;
}
