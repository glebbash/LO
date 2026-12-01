// Runs LO programs for the WASM-4 fantasy console (https://wasm4.org) in an editor tab. The program is compiled with the
// compiler of the workspace, shown with the WASM-4 developer runtime (assets/wasm4/) and rebuilt when a file is saved.
import * as vscode from "vscode";
import { runWasiProgram } from "./run-wasi";

export function activateWasm4(context: vscode.ExtensionContext) {
    const output = vscode.window.createOutputChannel("WASM-4", "log");
    const vendorCache = new Map<string, Promise<string>>();
    let panel: vscode.WebviewPanel | undefined;
    let gameLoaded = false; // the page of the panel has the runtime in it
    let entry: vscode.Uri | undefined; // uri of the .lo file that is built
    let building = false;
    let rebuildAgain = false;
    let rebuildFull = false; // a queued rebuild has to restart the game
    let rebuildTimer: ReturnType<typeof setTimeout> | undefined;
    let loModule:
        { key: string; module: Promise<WebAssembly.Module> } | undefined;

    context.subscriptions.push(
        output,
        // Not contributed in package.json, `LO: Run current file` calls it.
        vscode.commands.registerCommand("lo.wasm4.run", runActiveFile),
        vscode.commands.registerCommand("lo.wasm4.buildHtml", buildHtml),
        vscode.commands.registerCommand("lo.wasm4.reload", reloadGame),
        // The title bar shows a different icon for each state of a toggle, so each toggle is a pair of commands (see package.json).
        ...[
            "lo.wasm4.toggleReloadOnSave",
            "lo.wasm4.reloadOnSaveIsOn",
            "lo.wasm4.reloadOnSaveIsOff",
        ].map((id) =>
            vscode.commands.registerCommand(id, () =>
                toggleSetting("rebuildOnSave", true),
            ),
        ),
        ...[
            "lo.wasm4.toggleHotSwap",
            "lo.wasm4.hotSwapIsOn",
            "lo.wasm4.hotSwapIsOff",
        ].map((id) =>
            vscode.commands.registerCommand(id, () =>
                toggleSetting("hotSwap", false),
            ),
        ),
        vscode.workspace.onDidSaveTextDocument(rebuildAfterSave),
        // After a reload of the page VS Code brings the panel back (in its editor group) and asks for its content.
        vscode.window.registerWebviewPanelSerializer("wasm4", {
            deserializeWebviewPanel: restorePanel,
        }),
    );

    // Commands

    async function runActiveFile() {
        const doc = vscode.window.activeTextEditor?.document;
        const uri = doc && isLo(doc.uri) ? doc.uri : entry;
        if (!uri) {
            return vscode.window.showErrorMessage(
                "WASM-4: open the .lo file of the game first.",
            );
        }

        if (doc && doc.uri.toString() === uri.toString()) {
            await doc.save();
        }
        await run(uri).catch(() => {});
    }

    async function run(uri: vscode.Uri) {
        entry = uri;
        const cart = await build(uri).catch((e) => {
            vscode.window
                .showErrorMessage("WASM-4: the build failed", "Show output")
                .then((a) => a && output.show());
            throw e;
        });
        if (!panel) {
            adopt(await createPanel(uri));
        }
        panel!.title = `WASM-4: ${fileName(uri)}`;
        await showCart(cart, false);
    }

    function reloadGame() {
        if (!entry) {
            return vscode.window.showErrorMessage(
                "WASM-4: run a .lo file first.",
            );
        }

        return rebuild({ full: true });
    }

    function rebuildAfterSave(doc: vscode.TextDocument) {
        const rebuildOnSave = settings().get("rebuildOnSave", true);
        if (!panel || !entry || !isLo(doc.uri) || !rebuildOnSave) {
            return;
        }

        clearTimeout(rebuildTimer);
        rebuildTimer = setTimeout(rebuild, 150);
    }

    /** Rebuilds the running game. It is hot swapped when the setting is on, unless `full` asks for a restart. */
    async function rebuild({ full = false } = {}) {
        if (!entry) {
            return;
        }

        if (building) {
            rebuildAgain = true;
            rebuildFull ||= full;
            return;
        }

        building = true;
        try {
            const cart = await build(entry);
            const hot = !full && settings().get("hotSwap", false);
            if (panel) {
                await showCart(cart, hot);
            }
        } catch {
            // the error is in the output
        } finally {
            building = false;
            if (rebuildAgain) {
                const again = { full: rebuildFull };
                rebuildAgain = false;
                rebuildFull = false;
                rebuild(again);
            }
        }
    }

    async function buildHtml() {
        const active = vscode.window.activeTextEditor?.document.uri;
        const uri = entry ?? (active && isLo(active) ? active : undefined);
        if (!uri) {
            return vscode.window.showErrorMessage(
                "WASM-4: open the .lo file of the game first.",
            );
        }

        const title = await vscode.window.showInputBox({
            title: "LO: Build as WASM4 HTML",
            prompt: "Title of the game",
            value: fileName(uri).replace(/\.lo$/, ""),
        });
        if (title === undefined) {
            return;
        }

        try {
            const cart = await build(uri);
            const [css, js, version] = await Promise.all([
                vendorText("slim/wasm4.css"),
                vendorText("slim/wasm4.js"),
                vendorText("version.txt"),
            ]);
            const bytes = new TextEncoder().encode(
                standalonePage({ title, version, css, js, cart }),
            );
            const target = uri.with({
                path: uri.path.replace(/\.lo$/, "") + ".html",
            });
            await vscode.workspace.fs.writeFile(target, bytes);
            await offerDownload(target, bytes);
        } catch {
            vscode.window
                .showErrorMessage("WASM-4: the export failed", "Show output")
                .then((a) => a && output.show());
        }
    }

    function toggleSetting(name: string, defaultValue: boolean) {
        const config = settings();
        return config.update(
            name,
            !config.get(name, defaultValue),
            vscode.ConfigurationTarget.Global,
        );
    }

    async function restorePanel(
        restored: vscode.WebviewPanel,
        state: { source?: string } | undefined,
    ) {
        restored.webview.options = { enableScripts: true };
        adopt(restored);
        if (!state?.source) {
            restored.webview.html =
                "<p>Run a WASM-4 game to fill this tab.</p>";
            return;
        }

        entry = vscode.Uri.parse(state.source);
        restored.title = `WASM-4: ${fileName(entry)}`;
        try {
            await showCart(await build(entry), false);
        } catch {
            restored.webview.html =
                "<p>The build failed, see the WASM-4 output.</p>";
        }
    }

    // Game tab

    /** Creates the panel to the left of the editor that has the source. */
    async function createPanel(uri: vscode.Uri) {
        const column = vscode.window.activeTextEditor?.viewColumn;
        const hasGroupToTheLeft = column !== undefined && column > 1;
        let viewColumn: vscode.ViewColumn = vscode.ViewColumn.Beside;
        if (hasGroupToTheLeft) {
            viewColumn = column - 1;
        } else if (column) {
            await vscode.commands.executeCommand(
                "workbench.action.newGroupLeft",
            );
            viewColumn = vscode.ViewColumn.Active;
        }
        const created = vscode.window.createWebviewPanel(
            "wasm4",
            `WASM-4: ${fileName(uri)}`,
            { viewColumn, preserveFocus: !column },
            { enableScripts: true, retainContextWhenHidden: true },
        );

        // The new group has the focus, give it back to the editor.
        if (column) {
            const focusSource = hasGroupToTheLeft
                ? "workbench.action.focusNextGroup"
                : "workbench.action.focusRightGroup";
            await vscode.commands.executeCommand(focusSource);
        }

        return created;
    }

    function adopt(created: vscode.WebviewPanel) {
        panel = created;
        gameLoaded = false;
        panel.onDidDispose(
            () => (panel = undefined),
            null,
            context.subscriptions,
        );
        panel.webview.onDidReceiveMessage(
            (m) => m?.type === "trace" && log("trace", m.text),
            null,
            context.subscriptions,
        );
    }

    /** Shows a cart in the panel: the first one loads the page, later ones are sent to the running game. */
    async function showCart(cart: Uint8Array, hot: boolean) {
        if (!panel || !entry) {
            return;
        }

        if (!gameLoaded) {
            gameLoaded = true;
            panel.webview.html = await webviewHtml(cart, entry.toString());
        } else {
            panel.webview.postMessage({
                type: "cart",
                cart,
                hot,
                source: entry.toString(),
            });
        }
    }

    async function webviewHtml(cart: Uint8Array, source: string) {
        const [css, js] = await Promise.all([
            vendorText("dev/wasm4.css"),
            vendorText("dev/wasm4.js"),
        ]);
        return `
            <!doctype html>
            <html lang="en">
            <head>
                <meta charset="utf-8">
                <meta name="viewport" content="width=device-width, initial-scale=1, minimum-scale=1, maximum-scale=1, user-scalable=no">
                <style>${escapeCss(css)}
                /* the default webview styles give the body a 20px padding */
                body { padding: 0; }</style>
            </head>
            <body>
                <div id="devtools"></div>
                <script>${escapeJs(devServerShim(toBase64(cart), source))}</script>
                <script>${escapeJs(stripSourceMap(js))}</script>
                <wasm4-app></wasm4-app>
            </body>
            </html>
        `;
    }

    // Build

    async function build(uri: vscode.Uri) {
        const started = Date.now();
        try {
            const cart = await compile(uri);
            log(
                "info",
                `Built ${relative(uri)}: ${cart.length} bytes in ${Date.now() - started} ms`,
            );
            return cart;
        } catch (e) {
            const reason = String((e as Error)?.message ?? e).trim();
            log(
                "error",
                `Build of ${relative(uri)} failed (runtime: wasm4):\n${reason}`,
            );
            throw e;
        }
    }

    /** Compiles an .lo file to a cart with the compiler (`lo.compilerPath`) of the workspace folder of the file. */
    async function compile(uri: vscode.Uri) {
        const folder = vscode.workspace.getWorkspaceFolder(uri)?.uri;
        if (!folder) {
            throw new Error("The file is not in a workspace folder.");
        }

        const compilerPath = vscode.workspace
            .getConfiguration("lo")
            .get<string>("compilerPath", "lo.wasm");
        const compilerModule = await getCompilerModule(
            vscode.Uri.joinPath(folder, compilerPath),
            compilerPath,
        );

        const result = await runWasiProgram({
            processName: "lo",
            cwdUri: folder,
            args: ["compile", relative(uri)],
            module: compilerModule,
        });
        if (result.exitCode !== 0) {
            const stderr = new TextDecoder().decode(result.stderr);
            throw new Error(
                stderr ||
                    `${compilerPath} compile exited with ${result.exitCode}`,
            );
        }
        return result.stdout;
    }

    /** The compiler is compiled again only when its file changes. */
    async function getCompilerModule(loUri: vscode.Uri, compilerPath: string) {
        let stat: vscode.FileStat;
        try {
            stat = await vscode.workspace.fs.stat(loUri);
        } catch {
            throw new Error(
                `${compilerPath} not found in the workspace folder, run "LO: Download compiler (lo.wasm)".`,
            );
        }

        const key = `${loUri}:${stat.mtime}:${stat.size}`;
        if (loModule?.key !== key) {
            const bytes = vscode.workspace.fs.readFile(loUri);
            loModule = {
                key,
                module: Promise.resolve(bytes).then((b) =>
                    WebAssembly.compile(b as never),
                ),
            };
        }
        return loModule.module;
    }

    // Assets and output

    function vendorText(name: string) {
        const cached = vendorCache.get(name);
        if (cached) {
            return cached;
        }

        const uri = vscode.Uri.joinPath(
            context.extensionUri,
            "assets",
            "wasm4",
            name,
        );
        const text = Promise.resolve(vscode.workspace.fs.readFile(uri)).then(
            (bytes) => new TextDecoder().decode(bytes),
        );
        text.catch(() => vendorCache.delete(name));
        vendorCache.set(name, text);
        return text;
    }

    /** Offers to download the page when it can be done (the playground has no way to do it from an extension host). */
    async function offerDownload(target: vscode.Uri, bytes: Uint8Array) {
        const commands = await vscode.commands.getCommands(true);
        const canDownload = commands.includes("playground.download");
        const size = Math.round(bytes.length / 1024);
        const action = await vscode.window.showInformationMessage(
            `Exported ${fileName(target)} (${size} KB)`,
            ...(canDownload ? ["Download"] : []),
        );
        if (action === "Download") {
            await vscode.commands.executeCommand(
                "playground.download",
                fileName(target),
                "text/html",
                toBase64(bytes),
            );
        }
    }

    // Lines look like the ones of a log channel, `time [level] text`. The channel is plain, so that nothing is added to
    // them, and has the `log` language for the colors (the built-in log grammar colors the time and the level).
    function log(level: string, text: string) {
        output.appendLine(`${timestamp()} [${level}] ${text}`);
    }
}

// Pages

/** The standalone page of a game, the same format as `w4 bundle --html`. */
function standalonePage(page: {
    title: string;
    version: string;
    css: string;
    js: string;
    cart: Uint8Array;
}) {
    const cartJson = escapeJs(
        JSON.stringify({
            WASM4_CART: z85(page.cart),
            WASM4_CART_SIZE: page.cart.length,
        }),
    );
    return `
        <!doctype html>
        <html lang="en">
        <head>
            <meta charset="utf-8">
            <meta name="viewport" content="width=device-width, initial-scale=1, minimum-scale=1, maximum-scale=1, user-scalable=no">
            <meta name="generator" content="WASM-4 ${page.version.trim()}">
            <script id="wasm4-disk-prefix" type="text/plain">${escapeJs(page.title)}</script>
            <title>${escapeHtml(page.title)}</title>
            <style>${escapeCss(page.css)}</style>
        </head>
        <body>
            <script id="wasm4-cart-json" type="application/json">${cartJson}</script>
            <script>${escapeJs(page.js)}</script>
            <wasm4-app></wasm4-app>
        </body>
        </html>
    `;
}

/**
 * Stands in for the `w4 watch` server of the developer runtime: it serves the cart, sends the reload messages and passes
 * the `trace` output (which the runtime sends to that server) on to the extension. The source file is kept in the state
 * of the page, VS Code hands it back when it restores the panel after a reload.
 */
function devServerShim(cartBase64: string, source: string) {
    return `
        (() => {
            const api = acquireVsCodeApi();
            api.setState({ source: ${JSON.stringify(source)} });
            let cart = Uint8Array.from(atob("${cartBase64}"), (c) => c.charCodeAt(0));
            let socket;
            const realFetch = window.fetch.bind(window);
            window.fetch = (input, init) =>
                /(^|\\/)cart\\.wasm(\\?|$)/.test(String(input?.url ?? input)) ? Promise.resolve(new Response(cart)) : realFetch(input, init);
            // The runtime opens the dev server connection first (when it is evaluated); later sockets (netplay) stay real.
            const RealWebSocket = window.WebSocket;
            window.WebSocket = function (...args) {
                if (socket) { return new RealWebSocket(...args); }
                socket = Object.assign(new EventTarget(), { readyState: 1, send: (text) => api.postMessage({ type: "trace", text: String(text) }), close() {} });
                return socket;
            };
            window.addEventListener("message", (e) => {
                if (e.data?.type !== "cart") { return; }
                api.setState({ source: e.data.source });
                cart = new Uint8Array(e.data.cart);
                socket?.dispatchEvent(new MessageEvent("message", { data: e.data.hot ? "hotswap" : "reload" }));
            });
        })();
    `;
}

// Encoding and escaping

const Z85 =
    "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ.-:+=^!/*?&<>()[]{}@%$#";

/** z85 encoding of the cart, the way `w4 bundle` embeds it. */
function z85(src: Uint8Array) {
    const padded = src.length + ((4 - (src.length % 4)) % 4);
    let out = "";
    let word = 0;
    for (let i = 0; i < padded; i++) {
        word = word * 256 + (i < src.length ? src[i] : 0);
        if ((i + 1) % 4 === 0) {
            out += z85Word(word);
            word = 0;
        }
    }
    return out;
}

/** 4 bytes (as a number) to 5 z85 digits. */
function z85Word(word: number) {
    let out = "";
    for (let divisor = 85 ** 4; divisor >= 1; divisor /= 85) {
        out += Z85[Math.floor(word / divisor) % 85];
    }
    return out;
}

function toBase64(bytes: Uint8Array) {
    let s = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
        s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(s);
}

function escapeJs(s: string) {
    return s.replace(/<\//g, "<\\u002F").replace(/<!/g, "<\\u0021");
}

function escapeCss(s: string) {
    return s.replace(/<\//g, "<\\002F").replace(/<!/g, "<\\0021");
}

function escapeHtml(s: string) {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function stripSourceMap(s: string) {
    return s.replace(/\/\/# sourceMappingURL=.*$/m, "");
}

// Small helpers

function settings() {
    return vscode.workspace.getConfiguration("lo.wasm4");
}

function isLo(uri: vscode.Uri) {
    return uri.path.endsWith(".lo");
}

function fileName(uri: vscode.Uri) {
    return uri.path.split("/").pop()!;
}

function relative(uri: vscode.Uri) {
    return vscode.workspace.asRelativePath(uri, false);
}

/** Local time like `2026-12-01 13:27:05.123`. */
function timestamp() {
    const d = new Date();
    const pad = (n: number, width = 2) => String(n).padStart(width, "0");
    const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const time = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    return `${date} ${time}.${pad(d.getMilliseconds(), 3)}`;
}
