import { test, expect } from "./product-fixture.mjs";

const mod = process.platform === "darwin" ? "Meta" : "Control";

test("typing directly after ## keeps the heading and saves standard Markdown", async ({ product }) => {
  await product.seed("Previous\n\n", 60_000);
  const page = await product.launch("Previous\n\n");
  const content = async () => (await product.snapshot()).activeDocument.content;
  const heading = page.locator(".cm-active-heading-depth-2");
  await product.focus(page);
  await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End");
  await page.keyboard.type("##");
  await expect.poll(content).toBe("Previous\n\n##");
  await expect(heading).toHaveCount(1);
  await page.keyboard.type("Title");
  await expect.poll(content).toBe("Previous\n\n## Title");
  await expect(heading).toHaveText(/Title/);
  await product.manualSave(page);
  await product.expectSaved("Previous\n\n## Title", page);
  await product.normalClose();
});

test("Enter at the visible heading start moves the heading intact and supports undo", async ({ product }) => {
  const source = "## Title";
  await product.seed(source, 60_000);
  const page = await product.launch(source);
  const content = async () => (await product.snapshot()).activeDocument.content;
  await product.focus(page);
  const line = page.locator(".cm-line").filter({ hasText: "Title" });
  const titleStart = await line.evaluate(row => {
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const index = node.textContent.indexOf("Title");
      if (index < 0) continue;
      const firstLetter = document.createRange();
      firstLetter.setStart(node, index);
      firstLetter.setEnd(node, index + 1);
      const rect = firstLetter.getBoundingClientRect();
      return { x: rect.left + rect.width / 5, y: rect.top + rect.height / 2 };
    }
    throw new Error("Visible heading text not found");
  });
  await page.mouse.click(titleStart.x, titleStart.y);
  await page.keyboard.press("Enter");
  await expect.poll(content).toBe("\n## Title");
  await expect(page.locator(".cm-active-heading-depth-2")).toHaveText(/Title/);
  const rows = page.locator(".cm-content .cm-line");
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toHaveText("");
  await expect(rows.last()).toHaveClass(/cm-active-heading-depth-2/);
  await page.keyboard.press(`${mod}+z`);
  await expect.poll(content).toBe(source);
  await product.manualSave(page);
  await product.expectSaved(source, page);
  await product.normalClose();
});
