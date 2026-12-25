// biome-ignore-all lint/suspicious/noConsole: CLI script helper reports to stdout
// Browser journey for the #14 read-only sharing acceptance script.

import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { ROOT, request, withTimeout } from "./harness.mjs";

const DRAWIO_INDEX = path.join(ROOT, "public", "drawio", "index.html");

export async function browserJourney(base, fx, mode, opts) {
  const { check, shotsDir, redactor, lifecycle, ownerEmail, ownerPassword, revokeShare } = opts;
  const { chromium } = await import("playwright");
  const prefix = `[${mode}]`;
  mkdirSync(shotsDir, { recursive: true });
  const screenshot = (page, name) =>
    page.screenshot({ path: path.join(shotsDir, `${mode}-${name}.png`), fullPage: true });

  const browser = await chromium.launch({
    headless: true,
    args: ["--disable-dev-shm-usage"],
  });
  const untrack = lifecycle.register(() => browser.close().catch(() => undefined));
  try {
    // ── Anonymous visitor: new & legacy write links ────────────────
    const anonContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await anonContext.newPage();
    page.setDefaultTimeout(20_000);
    const pageErrors = [];
    page.on("pageerror", (e) => pageErrors.push(redactor.error(e)));
    page.on("console", (m) => {
      if (m.type() === "error" && !/401|404|Failed to load resource/.test(m.text())) {
        pageErrors.push(redactor.text(m.text()).slice(0, 240));
      }
    });
    const mutationRequests = [];
    page.on("request", (req) => {
      const url = new URL(req.url());
      const writeMethod =
        req.method() === "PUT" ||
        req.method() === "POST" ||
        req.method() === "PATCH" ||
        req.method() === "DELETE";
      if (!writeMethod) return;
      if (!url.pathname.startsWith("/api/share/") && !url.pathname.startsWith("/api/files")) {
        return;
      }
      // render-session is a read action that mints a signed preview prefix.
      if (url.pathname.endsWith("/render-session")) return;
      // Never print share tokens in test output.
      const safePath = url.pathname.replace(/^\/api\/share\/[^/]+/, "/api/share/:token");
      mutationRequests.push(`${req.method()} ${safePath}`);
    });

    const openSharedNote = async (token, label) => {
      await page.goto(`${base}/share/${token}`);
      await page.locator(".inkwell-crepe[data-ready='true']").waitFor();
      await page.getByText("Original reader content kept intact.").waitFor();
      const chip = await page.getByTestId("editor-visitor-chip").textContent();
      const readOnly = await page.locator(".inkwell-crepe").first().getAttribute("data-readonly");
      const bodyText = await page.locator("body").innerText();
      const writeCount = await page.getByTestId("markdown-mode-write").count();
      const sourceCount = await page.getByTestId("markdown-mode-source").count();
      const displayCount = await page.getByTestId("markdown-display").count();
      check(
        `${prefix} browser ${label} note renders read-only`,
        chip?.includes("View only") &&
          !bodyText.includes("Can edit") &&
          readOnly === "true" &&
          (await page.getByTestId("editor-save-state").count()) === 0,
        `chip=${chip?.trim()} readonly=${readOnly}`,
      );
      check(
        `${prefix} browser ${label} note hides Write and Source and keeps reader controls`,
        writeCount === 0 && sourceCount === 0 && displayCount === 1 && !bodyText.includes("Write"),
        `write=${writeCount} source=${sourceCount} display=${displayCount}`,
      );
      // The embedded note image resolves through the share-token attachment
      // route and loads successfully.
      await page.locator(".inkwell-crepe img").first().waitFor();
      const imgOk = await page
        .waitForFunction(
          () => {
            const img = document.querySelector(".inkwell-crepe img");
            return !!img && img.complete && img.naturalWidth > 0;
          },
          null,
          { timeout: 20_000 },
        )
        .then(
          () => true,
          () => false,
        );
      check(`${prefix} browser ${label} note attachment renders`, imgOk);
      await screenshot(page, `${label}-note`);
    };

    await openSharedNote(fx.newFileShare.token, "new-link");
    await openSharedNote(fx.legacyFile.token, "legacy-write-link");

    // A previously stored Source preference must never leak into a visitor:
    // the note still opens in rendered reading mode, both mode controls stay
    // hidden, and the stored owner preference is left untouched.
    await page.goto(`${base}/share/${fx.newFileShare.token}`);
    await page.locator(".inkwell-crepe[data-ready='true']").waitFor();
    await page.evaluate(() => localStorage.setItem("inkwell:markdown:mode", "source"));
    await page.reload();
    await page.locator(".inkwell-crepe[data-ready='true']").waitFor();
    await page.getByText("Original reader content kept intact.").waitFor();
    const storedSourceMode = await page.evaluate(() =>
      localStorage.getItem("inkwell:markdown:mode"),
    );
    const renderedMode = await page.locator(".markdown-scroll").getAttribute("data-mode");
    const sourceEditors = await page.locator(".cm-editor").count();
    const storedSourceWrite = await page.getByTestId("markdown-mode-write").count();
    const storedSourceSource = await page.getByTestId("markdown-mode-source").count();
    const storedSourceDisplay = await page.getByTestId("markdown-display").count();
    check(
      `${prefix} browser visitor with stored Source preference renders reading mode and preserves it`,
      renderedMode === "write" &&
        sourceEditors === 0 &&
        storedSourceMode === "source" &&
        storedSourceWrite === 0 &&
        storedSourceSource === 0 &&
        storedSourceDisplay === 1,
      `mode=${renderedMode} stored=${storedSourceMode} sourceEditors=${sourceEditors} write=${storedSourceWrite} source=${storedSourceSource} display=${storedSourceDisplay}`,
    );
    await screenshot(page, "stored-source-preference-note");

    // Download permission gates the keyboard shortcut and export controls.
    let downloads = [];
    page.on("download", (d) => downloads.push(d.suggestedFilename()));

    await page.goto(`${base}/share/${fx.noDownloadShare.token}`);
    await page.locator(".inkwell-crepe[data-ready='true']").waitFor();
    await page.getByText("Original reader content kept intact.").waitFor();
    const deniedButtons = await page.getByRole("button", { name: /^(Export|Download)/ }).count();
    await page.keyboard.press("Control+Shift+S");
    await page.waitForTimeout(500);
    check(
      `${prefix} browser downloads disabled blocks shortcut and export controls`,
      deniedButtons === 0 &&
        (await page.getByTestId("export-dialog").count()) === 0 &&
        downloads.length === 0,
      `buttons=${deniedButtons} dialogs=${await page.getByTestId("export-dialog").count()} downloads=${downloads.length}`,
    );
    await screenshot(page, "no-download-note");

    downloads = [];
    await page.goto(`${base}/share/${fx.newFileShare.token}`);
    await page.locator(".inkwell-crepe[data-ready='true']").waitFor();
    await page.getByText("Original reader content kept intact.").waitFor();
    await page.keyboard.press("Control+Shift+S");
    await page.getByTestId("export-dialog").waitFor();
    const exportOptions = await page
      .getByTestId("export-dialog")
      .locator("[data-testid^='export-']")
      .count();
    await screenshot(page, "allowed-export-dialog");
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.getByTestId("export-md").click(),
    ]);
    check(
      `${prefix} browser downloads allowed opens shortcut dialog and exports`,
      exportOptions >= 1 && download.suggestedFilename().endsWith(".md") && downloads.length === 1,
      `options=${exportOptions} file=${download.suggestedFilename()}`,
    );

    // Folder visit with new and legacy write folder links.
    const openSharedFolder = async (token, label) => {
      await page.goto(`${base}/share/${token}`);
      await page.getByText("Synthetic Share 14").first().waitFor();
      await page.getByText("Shared Note 14").first().waitFor();
      const banner = await page.getByTestId("share-banner").innerText();
      const bodyText = await page.locator("body").innerText();
      check(
        `${prefix} browser ${label} folder renders read-only`,
        banner.includes("View only") &&
          !banner.includes("Can edit") &&
          !bodyText.includes("open a file to edit it"),
        banner.replace(/\s+/g, " ").trim(),
      );
      await screenshot(page, `${label}-folder`);
    };
    await openSharedFolder(fx.newFolderShare.token, "new-link");
    await openSharedFolder(fx.legacyFolder.token, "legacy-write-link");

    // Active static-site share redirects to the isolated signed site.
    await page.goto(`${base}/share/${fx.staticFileShare.token}`);
    await page.getByRole("heading", { name: "Synthetic static site 14" }).waitFor();
    check(
      `${prefix} browser static-site share renders the site directly`,
      page.url().includes("/shared/") &&
        !(await page.locator("body").innerText()).includes("Can edit"),
    );
    await screenshot(page, "static-site-link");

    // Expired and revoked links fail closed in the browser.
    for (const [label, token] of [
      ["expired-link", fx.expiredReadShare.token],
      ["revoked-link", fx.legacyRevoked.token],
    ]) {
      await page.goto(`${base}/share/${token}`);
      await page.getByText("Couldn't open this link").waitFor();
      const bodyText = await page.locator("body").innerText();
      check(
        `${prefix} browser ${label} shows unavailable state`,
        !bodyText.includes("Original reader content kept intact."),
      );
      await screenshot(page, label);
    }

    // Standalone file token on the folder-child route must show unavailable,
    // never a TypeError from casting the file response as a folder payload.
    await page.goto(`${base}/share/${fx.newFileShare.token}/files/${fx.note.id}`);
    const wrongRouteShown = await page
      .getByText(/Couldn't load this file|Couldn't open this link/)
      .first()
      .waitFor({ timeout: 15_000 })
      .then(
        () => true,
        () => false,
      );
    const wrongRouteBody = await page.locator("body").innerText();
    check(
      `${prefix} browser standalone file token on folder file route is unavailable`,
      wrongRouteShown && !wrongRouteBody.includes("Original reader content kept intact."),
    );
    await screenshot(page, "standalone-file-wrong-route");

    // draw.io visitor: locked graph after load/reload, hidden toolbars and
    // sidebars, canvas visible, zoom/pan usable.
    if (existsSync(DRAWIO_INDEX)) {
      const readDrawioState = () =>
        page.evaluate(() => {
          const frame = document.querySelector('iframe[title="draw.io editor"]');
          const win = frame?.contentWindow;
          const ui = win?.editorUi;
          const graph = ui?.editor?.graph;
          const doc = frame?.contentDocument;
          if (!graph?.model || !doc) return null;
          const cells = Object.keys(graph.model.cells).length;
          const selectors = [
            ".geToolbarContainer",
            ".geMenubarContainer",
            ".geSidebarContainer",
            ".geFormatContainer",
            ".geTabContainer",
          ];
          const styles = Object.fromEntries(
            selectors.map((sel) => {
              const el = doc.querySelector(sel);
              return [
                sel,
                el
                  ? {
                      display: win.getComputedStyle(el).display,
                      width: el.offsetWidth,
                      height: el.offsetHeight,
                    }
                  : null,
              ];
            }),
          );
          const diagram = doc.querySelector(".geDiagramContainer");
          return {
            cells,
            enabled: graph.isEnabled?.(),
            scale: graph.view?.scale,
            translate: graph.view?.translate
              ? { x: graph.view.translate.x, y: graph.view.translate.y }
              : null,
            scroll: graph.container
              ? { left: graph.container.scrollLeft, top: graph.container.scrollTop }
              : null,
            styles,
            diagram: diagram
              ? {
                  visibility: win.getComputedStyle(diagram).visibility,
                  width: diagram.offsetWidth,
                  height: diagram.offsetHeight,
                }
              : null,
            headerToggles: document.querySelectorAll('[data-testid^="drawio-toggle"]').length,
            exportButtons: Array.from(document.querySelectorAll("button")).filter(
              (b) => b.getBoundingClientRect().width > 0,
            ).length,
          };
        });

      const waitDrawioLoaded = async () => {
        const handle = await page.waitForFunction(
          () => {
            const frame = document.querySelector('iframe[title="draw.io editor"]');
            const graph = frame?.contentWindow?.editorUi?.editor?.graph;
            if (!graph?.model) return null;
            const cells = Object.values(graph.model.cells);
            if (cells.length < 3) return null;
            if (
              !cells.some(
                (cell) =>
                  typeof cell?.value === "string" && cell.value.includes("Visitor Read Only"),
              )
            ) {
              return null;
            }
            return {
              cells: cells.length,
              enabled: graph.isEnabled?.(),
              scale: graph.view?.scale,
            };
          },
          null,
          { timeout: 45_000 },
        );
        return handle.jsonValue();
      };

      await page.goto(`${base}/share/${fx.drawioFileShare.token}`);
      await page.getByTestId("editor-file-name").filter({ hasText: "Shared Diagram 14" }).waitFor();
      await waitDrawioLoaded();
      await page
        .waitForFunction(
          () => {
            const frame = document.querySelector('iframe[title="draw.io editor"]');
            const graph = frame?.contentWindow?.editorUi?.editor?.graph;
            return !!graph && graph.isEnabled?.() === false;
          },
          null,
          { timeout: 15_000 },
        )
        .catch(() => undefined);
      const drawioState = await readDrawioState();
      const controlsHidden =
        !!drawioState &&
        Object.values(drawioState.styles).every(
          (s) => s === null || s.display === "none" || s.width === 0,
        );
      check(
        `${prefix} browser drawio visitor graph is locked after load`,
        drawioState?.enabled === false && drawioState?.cells > 1,
        `enabled=${drawioState?.enabled} cells=${drawioState?.cells}`,
      );
      check(
        `${prefix} browser drawio visitor hides edit sidebars and toolbars`,
        controlsHidden &&
          drawioState?.headerToggles === 0 &&
          drawioState?.diagram?.visibility === "visible" &&
          (drawioState?.diagram?.width ?? 0) > 0 &&
          (drawioState?.diagram?.height ?? 0) > 0,
        JSON.stringify(drawioState?.styles),
      );
      await screenshot(page, "drawio-visitor");

      const iframeBox = await page.locator('iframe[title="draw.io editor"]').boundingBox();
      if (iframeBox) {
        await page.mouse.move(
          iframeBox.x + iframeBox.width / 2,
          iframeBox.y + iframeBox.height / 2,
        );
        await page.keyboard.down("Control");
        await page.mouse.wheel(0, -300);
        await page.keyboard.up("Control");
        await page.waitForTimeout(700);
      }
      const afterZoom = await readDrawioState();
      check(
        `${prefix} browser drawio visitor can zoom`,
        !!drawioState &&
          !!afterZoom &&
          typeof drawioState.scale === "number" &&
          typeof afterZoom.scale === "number" &&
          afterZoom.scale !== drawioState.scale,
        `before=${drawioState?.scale} after=${afterZoom?.scale}`,
      );

      if (iframeBox) {
        const cx = iframeBox.x + iframeBox.width / 2;
        const cy = iframeBox.y + iframeBox.height / 2;
        await page.mouse.move(cx, cy);
        await page.mouse.down();
        await page.mouse.move(cx + 60, cy + 40, { steps: 4 });
        await page.mouse.up();
        await page.waitForTimeout(500);
      }
      const afterPan = await readDrawioState();
      const panChanged =
        !!afterZoom &&
        !!afterPan &&
        (afterZoom.translate?.x !== afterPan.translate?.x ||
          afterZoom.translate?.y !== afterPan.translate?.y ||
          afterZoom.scroll?.left !== afterPan.scroll?.left ||
          afterZoom.scroll?.top !== afterPan.scroll?.top);
      check(
        `${prefix} browser drawio visitor can pan`,
        panChanged,
        `translate ${JSON.stringify(afterZoom?.translate)}->${JSON.stringify(afterPan?.translate)} scroll ${JSON.stringify(afterZoom?.scroll)}->${JSON.stringify(afterPan?.scroll)}`,
      );

      // Reload re-runs drawio's async setGraphEnabled(true); the host must
      // re-lock it after the new load event too.
      await page.reload();
      await page.getByTestId("editor-file-name").filter({ hasText: "Shared Diagram 14" }).waitFor();
      await waitDrawioLoaded();
      await page
        .waitForFunction(
          () => {
            const frame = document.querySelector('iframe[title="draw.io editor"]');
            const graph = frame?.contentWindow?.editorUi?.editor?.graph;
            return !!graph && graph.isEnabled?.() === false;
          },
          null,
          { timeout: 15_000 },
        )
        .catch(() => undefined);
      const drawioReload = await readDrawioState();
      check(
        `${prefix} browser drawio visitor stays locked after reload`,
        drawioReload?.enabled === false && drawioReload?.cells > 1,
        `enabled=${drawioReload?.enabled} cells=${drawioReload?.cells}`,
      );
      await screenshot(page, "drawio-visitor-reload");
    } else {
      console.log("SKIP browser drawio check: public/drawio/index.html is missing");
    }

    // Excalidraw visitor: view mode, no mutation tools, zoom controls work.
    await page.goto(`${base}/share/${fx.excalidrawFileShare.token}`);
    await page.getByTestId("editor-file-name").filter({ hasText: "Shared Board 14" }).waitFor();
    await page.locator(".excalidraw.excalidraw-container").waitFor();
    await page.locator(".excalidraw canvas").first().waitFor();
    await page.waitForTimeout(1200);
    const readExcalidrawZoom = async () => {
      const text = await page.locator(".App-menu_bottom").innerText();
      return Number(text.match(/(\d+)\s*%/)?.[1]);
    };
    const excalidrawState = await page.evaluate(() => {
      const root = document.querySelector(".excalidraw");
      const editingToolbar = document.querySelectorAll(
        ".excalidraw .App-toolbar, .excalidraw .App-toolbar-container, .excalidraw .shapes-section, .excalidraw [data-testid^='toolbar-']",
      );
      const zoomIn = document.querySelector('button[aria-label="Zoom in"]');
      const zoomOut = document.querySelector('button[aria-label="Zoom out"]');
      return {
        viewMode: !!root?.classList.contains("excalidraw--view-mode"),
        canvasCount: document.querySelectorAll(".excalidraw canvas").length,
        editingToolbar: editingToolbar.length,
        libraryCount: document.querySelectorAll('[data-testid="editor-library"]').length,
        presentCount: document.querySelectorAll('[data-testid="editor-present"]').length,
        hasZoomIn: !!zoomIn,
        hasZoomOut: !!zoomOut,
      };
    });
    check(
      `${prefix} browser excalidraw visitor is in view mode with the editing toolbar absent`,
      excalidrawState.viewMode &&
        excalidrawState.canvasCount > 0 &&
        excalidrawState.editingToolbar === 0 &&
        excalidrawState.libraryCount === 0 &&
        excalidrawState.presentCount === 1,
      JSON.stringify({
        viewMode: excalidrawState.viewMode,
        canvasCount: excalidrawState.canvasCount,
        editingToolbar: excalidrawState.editingToolbar,
        libraryCount: excalidrawState.libraryCount,
        presentCount: excalidrawState.presentCount,
      }),
    );
    const initialZoom = await readExcalidrawZoom();
    check(
      `${prefix} browser excalidraw visitor exposes zoom in and zoom out`,
      excalidrawState.hasZoomIn && excalidrawState.hasZoomOut && Number.isFinite(initialZoom),
    );
    await screenshot(page, "excalidraw-visitor");
    await page.getByRole("button", { name: "Zoom in", exact: true }).click();
    const enlarged = await readExcalidrawZoom();
    check(
      `${prefix} browser excalidraw zoom in`,
      enlarged > initialZoom,
      `${initialZoom} → ${enlarged}`,
    );
    await page.getByRole("button", { name: "Zoom out", exact: true }).click();
    const reduced = await readExcalidrawZoom();
    check(`${prefix} browser excalidraw zoom out`, reduced < enlarged, `${enlarged} → ${reduced}`);

    // Hold the actual authorization response until the old content disappears.
    const { file, folder, child } = fx.refocusShares[mode];
    const scenarios = [
      ["landing-file", file.token, "", "Original reader content kept intact."],
      ["landing-folder", folder.token, "", "Synthetic Share 14"],
      ["direct-folder-file", child.token, `/files/${fx.nestedNote.id}`, "Nested original content."],
    ];
    for (const [label, token, suffix, text] of scenarios) {
      const path = `/share/${token}${suffix}`;
      const visible = page.getByText(text).first();
      await page.goto(base + path);
      await visible.waitFor();
      for (const revoked of [false, true]) {
        if (revoked) await revokeShare(token);
        const match = (url) => url.pathname === `/api${path}`;
        let resolvePending;
        const pending = new Promise((resolve) => {
          resolvePending = resolve;
        });
        await page.route(match, (route) => resolvePending(route), { times: 1 });
        try {
          await page.evaluate(() => {
            // React Query listens for visibilitychange and reads visibilityState.
            for (const state of ["hidden", "visible"]) {
              Object.defineProperty(document, "visibilityState", {
                configurable: true,
                value: state,
              });
              window.dispatchEvent(new Event("visibilitychange"));
            }
            delete document.visibilityState;
          });
          const route = await withTimeout(pending, 10_000, "No refocus request");
          try {
            const hidden = await visible.waitFor({ state: "hidden", timeout: 5000 }).then(
              () => true,
              () => false,
            );
            check(
              `${prefix} ${label} hides ${revoked ? "revoked" : "cached"} content during refocus`,
              hidden,
            );
          } finally {
            await route.continue();
          }
        } finally {
          await page.unroute(match);
        }
        if (revoked) {
          await page
            .getByText(/Couldn't load this file|Couldn't open this link/)
            .first()
            .waitFor();
          check(`${prefix} ${label} stays hidden after revocation`, !(await visible.isVisible()));
        } else {
          await visible.waitFor();
          check(`${prefix} ${label} restores the authorized view`, page.url() === base + path);
        }
      }
    }

    // Warmed revoke + browser Back/Forward must never show stale folder/file data.
    const revokeToken =
      mode === "self-hosted" ? fx.revokeFolderShare.token : fx.revokeHostedFolderShare.token;
    await page.goto(`${base}/share/${revokeToken}?folder=${fx.nestedFolder.id}&view=list`);
    await page.getByRole("heading", { level: 1, name: "Nested Folder", exact: true }).waitFor();
    await page.getByRole("option", { name: "Nested Note 14", exact: true }).dblclick();
    await page.getByTestId("editor-file-name").filter({ hasText: "Nested Note 14" }).waitFor();
    await page.getByText("Nested original content.").waitFor();
    await page.getByRole("button", { name: "Back to shared folder" }).click();
    await page.getByRole("heading", { level: 1, name: "Nested Folder", exact: true }).waitFor();
    await page.getByRole("option", { name: "Nested Note 14", exact: true }).dblclick();
    await page.getByTestId("editor-file-name").filter({ hasText: "Nested Note 14" }).waitFor();
    await page.getByText("Nested original content.").waitFor();

    await revokeShare(revokeToken);

    await page.goBack();
    const staleFolder = await page
      .getByRole("heading", { level: 1, name: "Nested Folder", exact: true })
      .waitFor({ timeout: 1500 })
      .then(
        () => true,
        () => false,
      );
    const backUnavailable = await page
      .getByText("Couldn't open this link")
      .waitFor({ timeout: 15_000 })
      .then(
        () => true,
        () => false,
      );
    const afterBackText = await page.locator("body").innerText();
    check(
      `${prefix} browser warmed revoke + Back hides stale folder`,
      backUnavailable &&
        !staleFolder &&
        !afterBackText.includes("Nested Note 14") &&
        !afterBackText.includes("Nested Folder"),
    );
    await screenshot(page, "warmed-revoke-back-folder");

    await page.goForward();
    const forwardUnavailable = await page
      .getByText(/Couldn't load this file|Couldn't open this link/)
      .first()
      .waitFor({ timeout: 15_000 })
      .then(
        () => true,
        () => false,
      );
    const afterForwardText = await page.locator("body").innerText();
    check(
      `${prefix} browser warmed revoke + Forward hides stale file`,
      forwardUnavailable && !afterForwardText.includes("Nested original content."),
    );
    await screenshot(page, "warmed-revoke-forward-file");

    check(
      `${prefix} browser visitor visits issue no write requests`,
      mutationRequests.length === 0,
      mutationRequests.join(", "),
    );
    check(
      `${prefix} browser visitor has no page errors`,
      pageErrors.length === 0,
      pageErrors.slice(0, 3).join(" | "),
    );
    await anonContext.close();

    // Hosted mode closes local password sessions (#13), so the authenticated
    // workspace journey below runs in self-hosted mode.
    if (mode !== "self-hosted") return;

    // ── Owner workspace: editing, share dialog, original reopen ────
    const ownerContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const ownerPage = await ownerContext.newPage();
    ownerPage.setDefaultTimeout(20_000);
    await ownerPage.goto(`${base}/login`);
    await ownerPage.locator("input[type=email]").waitFor();
    await ownerPage.fill("input[type=email]", ownerEmail);
    await ownerPage.fill("input[type=password]", ownerPassword);
    await ownerPage.locator("input[type=password]").press("Enter");
    const loginOk = await ownerPage
      .waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 20_000 })
      .then(
        () => true,
        () => false,
      );
    check(`${prefix} browser owner can sign in`, loginOk);
    if (loginOk) {
      // Owner draw.io editing remains enabled (visitor locking is readOnly-only).
      if (existsSync(DRAWIO_INDEX)) {
        await ownerPage.goto(`${base}/f/${fx.drawio.id}`);
        await ownerPage
          .getByTestId("editor-file-name")
          .filter({ hasText: "Shared Diagram 14" })
          .waitFor();
        const ownerDrawio = await ownerPage
          .waitForFunction(
            () => {
              const frame = document.querySelector('iframe[title="draw.io editor"]');
              const graph = frame?.contentWindow?.editorUi?.editor?.graph;
              if (!graph?.model) return null;
              const cells = Object.values(graph.model.cells);
              if (cells.length < 3) return null;
              if (
                !cells.some(
                  (cell) =>
                    typeof cell?.value === "string" && cell.value.includes("Visitor Read Only"),
                )
              ) {
                return null;
              }
              if (graph.isEnabled?.() !== true) return null;
              const toolbar = frame?.contentDocument?.querySelector(".geToolbarContainer");
              return {
                enabled: graph.isEnabled?.(),
                toolbarVisible: !!toolbar && toolbar.offsetWidth > 0,
                headerToggles: document.querySelectorAll('[data-testid^="drawio-toggle"]').length,
              };
            },
            null,
            { timeout: 45_000 },
          )
          .then((handle) => handle.jsonValue())
          .catch(() => null);
        check(
          `${prefix} browser owner drawio remains editable`,
          ownerDrawio?.enabled === true && ownerDrawio?.toolbarVisible === true,
          JSON.stringify(ownerDrawio),
        );
        await screenshot(ownerPage, "owner-drawio");
      }
      await ownerPage.goto(`${base}/f/${fx.ownerEditNote.id}`);
      await ownerPage.locator(".inkwell-crepe[data-ready='true']").waitFor();
      check(
        `${prefix} browser owner keeps normal Markdown Write control`,
        (await ownerPage.getByTestId("markdown-mode-write").count()) === 1,
      );
      const editor = ownerPage.locator(".inkwell-crepe .ProseMirror").first();
      await editor.click();
      const saving = ownerPage.waitForResponse(
        (r) =>
          new URL(r.url()).pathname === `/api/files/${fx.ownerEditNote.id}` &&
          r.request().method() === "PUT",
      );
      await ownerPage.keyboard.type(" Owner browser edit works.");
      const savedResp = await saving;
      check(
        `${prefix} browser owner can edit and save a note`,
        savedResp.status() === 200,
        `status ${savedResp.status()}`,
      );
      const afterEdit = await request(base, `/api/files/${fx.ownerEditNote.id}`, {
        cookie: fx.cookie,
      });
      check(
        `${prefix} browser owner edit persisted`,
        (afterEdit.json?.source ?? "").includes("Owner browser edit works."),
      );

      // Share dialog has no permission-to-edit choice.
      const shareButton = ownerPage.getByRole("button", { name: "Share", exact: true });
      await shareButton.click();
      await ownerPage.getByText("Share “Owner Edit Note 14”").waitFor();
      await ownerPage.getByRole("dialog").getByText("Only you can open this item.").waitFor();
      const dialogText = await ownerPage.getByRole("dialog").innerText();
      check(
        `${prefix} browser share dialog has no edit-permission choice`,
        !dialogText.includes("Can edit") &&
          !dialogText.includes("View only") &&
          !dialogText.includes("Access"),
        dialogText.replace(/\s+/g, " ").slice(0, 120),
      );
      await screenshot(ownerPage, "owner-share-dialog");
      await ownerPage.keyboard.press("Escape");

      // Shared links page displays legacy write links as view-only.
      await ownerPage.goto(`${base}/files/shared`);
      await ownerPage.getByText("acceptance-legacy-write-file").waitFor();
      const legacyRow = ownerPage.locator("li", { hasText: "acceptance-legacy-write-file" });
      const legacyRowText = await legacyRow.innerText();
      check(
        `${prefix} browser shared links shows legacy write link as View only`,
        legacyRowText.includes("View only") && !legacyRowText.includes("Edit"),
        legacyRowText.replace(/\s+/g, " ").trim(),
      );
      await screenshot(ownerPage, "owner-shared-links");

      // Reopen the original to prove content + attachment stayed intact.
      await ownerPage.goto(`${base}/f/${fx.note.id}`);
      await ownerPage.locator(".inkwell-crepe[data-ready='true']").waitFor();
      await ownerPage.getByText("Original reader content kept intact.").waitFor();
      await ownerPage.locator(".inkwell-crepe img").first().waitFor();
      const ownerImgOk = await ownerPage
        .waitForFunction(
          () => {
            const img = document.querySelector(".inkwell-crepe img");
            return !!img && img.complete && img.naturalWidth > 0;
          },
          null,
          { timeout: 20_000 },
        )
        .then(
          () => true,
          () => false,
        );
      const ownerBodyText = await ownerPage.locator("body").innerText();
      check(
        `${prefix} browser reopening original shows unchanged content and attachment`,
        ownerBodyText.includes("Original reader content kept intact.") && ownerImgOk,
      );
      await screenshot(ownerPage, "owner-original-reopened");
    }
    await ownerContext.close();
  } finally {
    await browser.close().catch(() => undefined);
    untrack();
  }
}
