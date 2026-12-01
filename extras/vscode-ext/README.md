# LO language support

> NOTE: This extension depends on [wasm-wasi-core](https://marketplace.visualstudio.com/items?itemName=ms-vscode.wasm-wasi-core)

This extension adds the following commands:

- `LO: Download compiler (lo.wasm)` (downloads the latest `lo.wasm` from the GitHub into the workspace root, asks before overwriting an existing one)
- `LO: Run current file` (the runtime is [picked per file](#runtimes))
- `LO: Build as WASM4 HTML`, see [WASM-4](#wasm-4)

To compile `.lo` files to `.wasm` (using [WebShell](https://marketplace.visualstudio.com/items?itemName=ms-vscode.webshell)):

- Open Web Shell using Command Palette: `Terminal: Create New Web Shell`
- Run: `run lo.wasm compile <input>.lo > <output>.wasm`

To compile `.lo` files to `.wasm` (using [wasmtime](https://wasmtime.dev/)):

- Run: `wasmtime --dir=. lo.wasm compile <input>.lo > <output>.wasm`

> Check [the source](https://github.com/glebbash/LO) for more info

## Runtimes

`LO: Run current file` picks how to run the program:

| Runtime   | Trigger                        | What happens                                            |
| --------- | ------------------------------ | ------------------------------------------------------- |
| `wasm4`   | the file contains `wasm4` text | builds and runs as a [WASM-4](#wasm-4) game             |
| `wasi`    | the program exports `_start`   | runs as a WASI program and prints the output            |
| `generic` | _everything else_              | calls the first exported function and prints the result |

> `/// runtime: wasm4|wasi|generic` anywhere in the file overrides implicit runtime detection.

## WASM-4

- Saving any `.lo` file rebuilds the game while its tab is open.
- Build results and the output of `trace` calls go to the "WASM-4" output channel (`View: Toggle Output`, then pick "WASM-4" in the dropdown).

### Game tab buttons

| Button                  | Setting                  | Description                            |
| ----------------------- | ------------------------ | -------------------------------------- |
| Rebuild and restart     |                          | Always a full reload                   |
| Reload on save (`sync`) | `lo.wasm4.rebuildOnSave` | On by default                          |
| Hot swap (`beaker`)     | `lo.wasm4.hotSwap`       | Keeps the memory of the game on reload |

### Building HTML

`LO: Build as WASM4 HTML` writes a standalone page next to the source file (`dark-maze.lo` becomes `dark-maze.html`), the same format as `w4 bundle --html`. In the playground the message that follows has a Download button.

### WASM-4 setup details

**Runtime.** `assets/wasm4/` has two builds of the runtime from the `wasm4` npm package (ISC): the developer build with devtools for the tab and the slim build for the built page. The developer build expects the `w4 watch` server (it fetches `cart.wasm` and listens for `reload` and `hotswap` on a WebSocket), so the tab replaces both with a small shim (`devServerShim` in `src/wasm4.ts`). A rebuild posts the new cart to the webview, and what the game prints with `trace` is posted back to the extension.

**Vendored copy.** The runtime registers key listeners on `top`. The webview is same-origin, so without a patch the game would swallow keys typed in the editor. `assets/wasm4/update.sh [version]` refreshes the copy (latest by default) and removes that registration, failing if it cannot find it.

## Extension development

- Install deps: `npm install`
- Update the vendored WASM-4 runtime if needed: `assets/wasm4/update.sh [version]` (needs `curl`, `tar` and network access)
- Build extension in watch mode: `npm run dev`
- Run extension: `F5`
- Reload using the green button in the debug panel after making changes to the code
