# bgtest

Background testing for Minecraft mods: an AI agent starts a development client that never shows on the desktop,
then sees and acts in it over MCP. Built for NeoForge 1.21.1 projects that use ModDevGradle.

| Part | What it does |
| --- | --- |
| `mod/` | Client-only companion mod: the window is created hidden and unfocused, the game never grabs the mouse, and a world (commands on) is joined on start, created first unless a kept one is there. With MCPFabric loaded it adds the `bgtest.*` bridge methods behind `key`, `click`, `screen`, `invoke` and `messages`. Inert unless the launcher sets its system properties. |
| `launcher/bgtest.mjs` | MCP server (stdio, no dependencies): `start`, `stop`, `status`, plus `key`, `click`, `screen`, `invoke`, `messages` and `call` (any bridge method). Builds the project, copies the chosen mods, resource packs and shaders into a throwaway game directory, launches the client with a JDWP port for an IDE debugger. |
| [MCPFabric](https://github.com/denfry/mcpfabric) | Loaded beside the companion mod: the agent's eyes and hands (screenshots, state, movement, commands, tick freeze). Its own MCP bridge is a dependency of the launcher package. |

## Setup

1. Put the MCPFabric NeoForge jar (`mcpfabric-neoforge-1.0.1+1.21.1.jar`) in `launcher/cache/`; the project's
   `bgtest.json` names it too.
2. `cd mod && gradlew build` (the companion jar lands in `mod/build/libs/`; it compiles against that jar, or the one
   `-Pmcpfabric_jar` names).
3. `cd launcher && npm install --ignore-scripts` (installs the MCPFabric bridge).
4. Register two MCP servers with the same `MCPFABRIC_TOKEN` (any random string):
   - `bgtest`: `node <repo>/launcher/bgtest.mjs`, env `BGTEST_PROJECT=<project>`, `MCPFABRIC_TOKEN`.
   - `mcpfabric`: `node <repo>/launcher/node_modules/mcpfabric-mcp-server/dist/index.js`, env `MCPFABRIC_URL=http://127.0.0.1:25599`, `MCPFABRIC_TOKEN`, `MCPFABRIC_TOOLSETS=play,operator,world,entities,ui,devtools` (playing, screenshots, console commands, world and entity reads, screens, tick control and logs).
     Leave out `compact`: it is a filter that serves only about 30 high-level tools and hides `screenshot`, `run_command`,
     `query_entities`, `get_ui`/`click_widget` and `tick_control`.

   Claude Code reads both from the project's `.mcp.json`; Gemini CLI from `mcpServers` in `.gemini/settings.json`
   (same `command`, `args` and `env`).

## bgtest.json (in the project root)

```json
{
  "gradle": ["gradlew.bat"],
  "tasks": ["classes"],
  "modFolders": { "examplemod": ["build/classes/java/main", "build/resources/main"] },
  "pack": "run",
  "tempRoot": "build/bgtest",
  "mcpfabric": { "jar": "path/to/mcpfabric-neoforge-1.0.1+1.21.1.jar", "port": 25599 },
  "prebuild": [{ "cwd": "../dependency", "command": ["gradlew.bat", "jar"] }],
  "projects": { "sibling": "../sibling-project" }
}
```

- Every start builds first: `gradle` (a prefix, e.g. a lock wrapper) + `tasks` + `prepareClientRun bgtestClasspath`,
  with `bgtest-init.gradle` as an init script that exports the run classpath. The project's build files stay as they are.
- The client then starts the way ModDevGradle's `runClient` does: its VM and program argument files, that classpath,
  `net.neoforged.devlaunch.Main`, the throwaway game directory as working directory.
- `modFolders` lists each mod's class and resource outputs, as `fml.modFolders` expects them.
- `pack` is a game directory whose `mods/`, `resourcepacks/`, `shaderpacks/`, `config/` and `options.txt` a start may borrow; it is only read.
- `prebuild` (optional) runs before the build, each command in its `cwd`: a sibling project whose jar this one runs with.
- `projects` (optional) names other projects a start can pick with `project`; each has its own `bgtest.json`.

## start arguments

| Argument | Values | Default |
| --- | --- | --- |
| `mods` | `project`, `pack` (plus `addMods`, `removeMods`) | `project` |
| `resourcepacks` | `none`, `pack`, list of file names | `none` |
| `shaders` | `off`, `pack`, a shader pack file name | `off` |
| `size` | `WIDTHxHEIGHT` | `854x480` |
| `viewDistance` | chunks | `8` |
| `project` | a key of `projects` or a folder | this project |
| `owner`, `reason` | who starts it and what for, shown when the busy client refuses someone | none |
| `queueSeconds` | how long to wait for another session's client to stop | `0` (refuse at once) |
| `keepWorld` | join the world the last `stop {keepWorld: true}` of the same project kept | `false` (a new world) |
| `setup` | commands run as the server console once the player is in (`@p` is the player); reported as not run when start returns before that | none |
| `seed`, `world`, `debugPort`, `waitSeconds` | | random, `true`, `5005`, `540` |

A start refuses while any Minecraft client runs, unless `queueSeconds` lets it wait. `stop {keepWorld: true}` saves
the world and keeps it under the project's `<tempRoot>/bgtest-saves/` for its next `start {keepWorld: true}`; when the
save does not finish, the previous kept world stays. `status` lists which projects have a kept world.

## Acting in the game

| Tool | What it does |
| --- | --- |
| `key` | Presses a key mapping (`key.inventory`) or key (`key.keyboard.b`) through `KeyboardHandler`, so mod key handlers and NeoForge input events fire; held `ticks` client ticks (default 2). |
| `screen` | The open screen: slots with their GUI centre, item and the carried stack (`components: true` adds data components); widgets with centre and text. |
| `click` | Clicks GUI coordinates through `MouseHandler`, so NeoForge screen events fire and overlays such as JEI see it (MCPFabric's container clicks and `click_widget` skip them). |
| `invoke` | Calls a method or reads a field on the server or render thread: `pkg.Class#member` or `$token#member` (`$player`, `$level`, `$menu`, `$last`; server `$server`; client `$minecraft`, `$screen`), private members included. About 0.1 s a call; `timeoutMs` up to 120 s. Item stacks (and lists of them) come back with their data components; longs past 2^53, NaN and infinities come back as text, and a long argument may be passed as a string. |
| `messages` | The action bar, title and subtitle texts the HUD showed (last 100), with `seq` and game time; `since` returns only newer ones. |
| `call` | Any MCPFabric bridge method by name, also ones no MCP tool covers (`container.click`, `container.state`); images come back as images and are saved under `bgtest-shots/`. |

For breakpoints, attach a debugger to `127.0.0.1:<debugPort>`: IDEA through the JetBrains MCP tool
`xdebug_attach_to_process {pid}` (the pid `status` reports), or
`jdb -connect com.sun.jdi.SocketAttach:hostname=127.0.0.1,port=5005` (plain `-attach` tries shared memory on Windows
and fails). Only one debugger can attach at a time. Through IDEA: set a breakpoint (`jvm_debug_set_method_breakpoint`),
wait (`xdebug_control_session WAIT_FOR_PAUSE`), evaluate, `RESUME`, and `STOP` detaches while the game runs on. The
first debugger call from an agent waits for an approval in IDEA; until it is given, every call times out.
