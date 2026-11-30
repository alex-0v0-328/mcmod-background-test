# bgtest

Background testing for Minecraft mods: an AI agent starts a development client that never shows on the desktop,
then sees and acts in it over MCP. Built for NeoForge 1.21.1 projects that use ModDevGradle.

| Part | What it does |
| --- | --- |
| `mod/` | Client-only companion mod: the window is created hidden and unfocused, the game never grabs the mouse, and a fresh world (commands on) is created and joined on start. Inert unless the launcher sets its system properties. |
| `launcher/bgtest.mjs` | MCP server (stdio, no dependencies): `start`, `stop`, `status`. Builds the project, copies the chosen mods, resource packs and shaders into a throwaway game directory, launches the client with a JDWP port for an IDE debugger. |
| [MCPFabric](https://github.com/denfry/mcpfabric) | Loaded beside the companion mod: the agent's eyes and hands (screenshots, state, movement, commands, tick freeze). Its own MCP bridge is a dependency of the launcher package. |

## Setup

1. `cd mod && gradlew build` (the companion jar lands in `mod/build/libs/`).
2. `cd launcher && npm install --ignore-scripts` (installs the MCPFabric bridge).
3. Put the MCPFabric NeoForge jar somewhere and name it in the project's `bgtest.json`.
4. Register two MCP servers with the same `MCPFABRIC_TOKEN` (any random string):
   - `bgtest`: `node <repo>/launcher/bgtest.mjs`, env `BGTEST_PROJECT=<project>`, `MCPFABRIC_TOKEN`.
   - `mcpfabric`: `node <repo>/launcher/node_modules/mcpfabric-mcp-server/dist/index.js`, env `MCPFABRIC_URL=http://127.0.0.1:25599`, `MCPFABRIC_TOKEN`, `MCPFABRIC_TOOLSETS=play,operator,world,ui,devtools,compact` (playing, commands, world reads, screens, tick control and logs; short tool descriptions).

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
  "mcpfabric": { "jar": "path/to/mcpfabric-neoforge-1.0.1+1.21.1.jar", "port": 25599 }
}
```

- Every start builds first: `gradle` (a prefix, e.g. a lock wrapper) + `tasks` + `prepareClientRun bgtestClasspath`,
  with `bgtest-init.gradle` as an init script that exports the run classpath. The project's build files stay as they are.
- The client then starts the way ModDevGradle's `runClient` does: its VM and program argument files, that classpath,
  `net.neoforged.devlaunch.Main`, the throwaway game directory as working directory.
- `modFolders` lists each mod's class and resource outputs, as `fml.modFolders` expects them.
- `pack` is a game directory whose `mods/`, `resourcepacks/`, `shaderpacks/`, `config/` and `options.txt` a start may borrow; it is only read.

## start arguments

| Argument | Values | Default |
| --- | --- | --- |
| `mods` | `project`, `pack` (plus `addMods`, `removeMods`) | `project` |
| `resourcepacks` | `none`, `pack`, list of file names | `none` |
| `shaders` | `off`, `pack`, a shader pack file name | `off` |
| `size` | `WIDTHxHEIGHT` | `854x480` |
| `viewDistance` | chunks | `8` |
| `seed`, `world`, `debugPort`, `waitSeconds` | | random, `true`, `5005`, `540` |

A start refuses while any Minecraft client runs. Attach an IDE debugger to `127.0.0.1:<debugPort>` for breakpoints
and hot swap.
