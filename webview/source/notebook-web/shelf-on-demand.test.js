import { expect, test } from "bun:test";
import { createNotebookBundledPluginCatalog } from "../bundled-plugin-catalog.js";
import { createRixNotebookEngine, mentionsShelf } from "./rix-engine.js";

const results = (run) => run.outputStatements.map((statement) => statement.content);

test("a document that never names the Shelf leaves the catalog alone", async () => {
    const engine = createRixNotebookEngine({ pluginCatalog: createNotebookBundledPluginCatalog() });
    const run = await engine.executeDocumentAsync("```rix\n1/2 + 1/3;\n```");
    expect(results(run)).toEqual(["5/6"]);
    expect(engine.pluginCatalog.list().some((entry) => entry.id === "ratmath-shelf")).toBe(false);
    expect(mentionsShelf("shelfLife := 2")).toBe(false);
    await engine.dispose();
});

test("a document that names .shelf runs with the Shelf, cell after cell", async () => {
    const engine = createRixNotebookEngine({ pluginCatalog: createNotebookBundledPluginCatalog() });
    const run = await engine.executeDocumentAsync("```rix\nd := .shelf.linalg.Det([[1, 2], [3, 4]]);\nd;\n```\n\nPrime? @{.shelf.numtheory.IsPrime(97)}\n");
    expect(results(run)).toContain("-2");
    expect(run.renderedSource).toContain("Prime? 1");
    expect(engine.pluginCatalog.list().some((entry) => entry.id === "ratmath-shelf")).toBe(true);
    await engine.dispose();
});
